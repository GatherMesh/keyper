# Keyper MQTT rollout

MQTT is opt-in per gateway. A gateway receives a four-byte `wake` notification over
TLS and calls the same authenticated `POST /jobs` as a polling gateway. Firestore
still owns eligibility, leases and reports. Old firmware can serve the same locks in
the same organisation throughout rollout. MQTT carries no lock credentials or commands.

## 1. Deploy the AWS resources in Sydney

Use a shell with AWS CLI v2 and gcloud. Replace `your-project-id` with your Firebase project ID.
The script uses Functions in `australia-southeast1`, and AWS in `ap-southeast-2`.
Check the AWS account and Google project first. The configured API URL receives
gateway API keys over HTTPS, so it must point to your trusted Keyper deployment.

```sh
gcloud auth login
aws sts get-caller-identity
FIREBASE_PROJECT=your-project-id ./aws/setup.sh
```

The script reads the existing second-generation `api` function's runtime service
account. The three publishing triggers use the same default identity in this repo.
If your deployment assigns them another account, pass its numeric unique ID in
`GOOGLE_SERVICE_ACCOUNT_ID` instead. The ID is neither an email address nor a project
number. All three triggers must run as the identity trusted by the publisher role.

The AWS deployer needs CloudFormation, IAM role creation and pass-role, Lambda,
IoT authorizer and DescribeEndpoint permissions. Review [the template](keyper-iot.yaml)
before deployment. It creates one stack called `keyper-iot`, including the following.

- An active `KeyperGateway` IoT authorizer and permission for that authorizer to invoke its Lambda.
- A Lambda function and execution role with log access. The function calls
  `POST /mqtt/authorize` with a 3.5-second timeout. It checks the returned client ID
  and grants only connect, subscribe and receive for that exact client and wake topic.
- A publish-only role for `keyper/v1/*/wake`. The Functions runtime uses a Google
  identity token and AWS STS to obtain temporary credentials. No IAM access keys,
  device certificates, individual Things, IoT rules, or API keys in CloudFormation are required.

**Console alternative.** Get the service account unique ID with the following commands.

```sh
email=$(gcloud functions describe api --gen2 --project=your-project-id \
  --region=australia-southeast1 --format='value(serviceConfig.serviceAccountEmail)')
gcloud iam service-accounts describe "$email" --project=your-project-id --format='value(uniqueId)'
```

In AWS CloudFormation in Sydney, create a stack named `keyper-iot` by uploading
`aws/keyper-iot.yaml`. Supply the numeric ID for `GoogleServiceAccountId`, verify
`FirebaseApi`, and acknowledge named IAM roles. After creation, take
`PublisherRoleArn` from Outputs. Obtain the account's ATS endpoint from AWS CloudShell
with `aws iot describe-endpoint --region ap-southeast-2 --endpoint-type iot:Data-ATS --query endpointAddress --output text`.

## 2. Deploy Keyper

Add or replace the two lines printed by the script in the existing ignored
`functions/.env`. Preserve all other settings. Use the bare hostname without a scheme or port.

```dotenv
KEYPER_IOT_ENDPOINT=example-ats.iot.ap-southeast-2.amazonaws.com
KEYPER_IOT_ROLE_ARN=arn:aws:iam::123456789012:role/keyper-iot-publisher
```

Run from the repo root using Node 22 and an authenticated Firebase CLI.

```sh
npm --prefix functions ci
firebase deploy --project your-project-id --only functions:api,functions:mqttWakeOnLockState,functions:mqttWakeOnGateway,functions:unlockOnLockWrite
npm run build
firebase deploy --project your-project-id --only hosting
```

Confirm the three deployed trigger identities match the trusted Google service
account. The triggers also run on heartbeat and sighting writes. They filter out
unrelated updates before publishing, but Functions invocations still count toward usage.
Publishing and timeouts cannot roll back a job or prevent polling. A missed notification
can take until the next full poll to recover.

## 3. Roll out one gateway

1. Review the firmware changes in your working tree. Use the existing
   [firmware publishing process](../gateway/README.md) to publish a **new** version
   with `./gateway/deploy.sh`. Pin only the test gateway to it. Keep a polling
   gateway in range if possible.
2. Provide working DNS, SNTP and outbound TLS on port 443. The firmware verifies
   server certificates for HTTPS, OTA and MQTT. Raw MQTT on 443 uses SNI and ALPN
   `mqtt`. Networks that allow only HTTPS on that port may block MQTT.
3. In the gateway detail page under **Job delivery**, select the API key already
   provisioned on that device. This stores only its Firestore document ID as
   `orgs/{orgId}/gateways/{gatewayId}.mqttApiKeyId` and queues a config check.
   The ID must match the key actually installed. For separate revocation, use a
   distinct existing key for each gateway. Anyone holding a shared key can claim
   the identities bound to that key. The existing HTTP API remains scoped to the organisation.
4. After check-in, look for **MQTT + polling** and `[api] wake /jobs (mqtt=1)`.
   The last check-in reports subscription state, not a live connection guarantee.
   An absent binding, missing settings, old firmware, or a failed subscription leaves polling active.
5. Try a battery read first. Verify a single lease and report. On a controlled test
   lock, time an unlock from dashboard click to gateway receipt while idle and
   during a BLE scan. Also test AP loss, a broker-only outage, a simultaneous
   legacy poll, reconnect, and a 24-hour session rollover. Monitor heap and
   largest free block on both ESP32 targets. BLE jobs already in progress can delay claims.

On this ESP-IDF build the client uses MQTT 3.1.1 with QoS 1 and a clean session.
Direct wakes use `wake`. For a mesh-only candidate, the backend sends
`mesh:<satellite-id>` on the topic of the paired relay that forwarded
the satellite's last job poll. Enable MQTT on every configured relay. After a
switch, the satellite checks for pending jobs immediately and reports the new
route. The relay checks its peer list and sends an encrypted unicast wake. The satellite claims work through
the regular API. The unlock trigger publishes immediately after committing
the job and records the request timestamp so the lock-state trigger skips
that write. No retained messages are published. A new
subscription triggers a check for missed work. Between scans, the gateway uses
fresh server-side eligibility without renewing old sightings. A confirmed
subscription selects a 60-second discovery interval plus scan time. On loss it
returns to the existing configured interval with jittered MQTT reconnects.
Time-based job retries are picked up by polling. The existing Firestore unlock
retry and expiry semantics are unchanged. MQTT supplies no deadline for pending unlocks.

## Rollback and diagnosis

Select **Polling only** and wait for a config check, or pin the previous firmware.
To disable the integration fleet-wide, remove both settings and redeploy the four
Functions. Let gateways refresh config before deleting the stack. Revocation is
checked on connection and at policy refresh (configured for 15 minutes). Already
open sessions may continue briefly. The Lambda denies failed checks. AWS forces a
reconnect within 24 hours. Keep the HTTP fallback available during that transition.

Check Lambda errors, AWS IoT authentication failures, and Functions logs for
`[mqtt] wake failed`. A failed role assumption usually means a mismatch between
the runtime service account, its numeric ID and the role ARN. Never log MQTT CONNECT
packets or Lambda request events because they include the API key.

## Local checks

```sh
uvx cfn-lint --template aws/keyper-iot.yaml --regions ap-southeast-2
npm --prefix functions run build
firebase emulators:exec --project demo-keyper --only firestore 'node functions/mqtt-check.mjs'
pio run -d gateway
python3 gateway/tests/mqtt_wake_check.py
python3 gateway/tests/poll_memory_check.py
```

The emulator check runs the template's inline Lambda against the local Express API
and mocks the AWS publish operation. Live IAM, network and physical lock tests still
require the deployed stack and a test device.

See [AWS IoT custom authentication](https://docs.aws.amazon.com/iot/latest/developerguide/custom-auth.html),
[authorizer policy lifetime](https://docs.aws.amazon.com/iot/latest/developerguide/custom-auth-lambda.html)
and [Google workload identity federation with AWS](https://aws.amazon.com/blogs/security/access-aws-using-a-google-cloud-platform-native-workload-identity/).
