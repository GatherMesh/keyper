import type { IoTDataPlaneClient } from '@aws-sdk/client-iot-data-plane';
import { clientIdFor } from './mqtt.js';

const endpoint = process.env.KEYPER_IOT_ENDPOINT ?? '';
const roleArn = process.env.KEYPER_IOT_ROLE_ARN ?? '';
const region = endpoint.match(/^[a-z0-9]+-ats\.iot\.([a-z0-9-]+)\.amazonaws\.com$/)?.[1] ?? '';
export const enabled = !!region && !!roleArn && !process.env.FUNCTIONS_EMULATOR;

export function brokerConfig(clientId: string, _gatewayId: string) {
  return { endpoint, clientId };
}

// Exchange the Firebase runtime service account's Google identity token for
// short-lived publish-only credentials. The SDK caches them until near expiry.
async function credentials() {
  const { STSClient, AssumeRoleWithWebIdentityCommand } = await import('@aws-sdk/client-sts');
  const url = new URL(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity',
  );
  url.searchParams.set('audience', roleArn);
  const token = await fetch(url, {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(2500),
  });
  if (!token.ok) throw new Error('Unable to obtain runtime identity');
  const { Credentials: c } = await new STSClient({ region }).send(
    new AssumeRoleWithWebIdentityCommand({
      RoleArn: roleArn,
      RoleSessionName: 'keyper-wake',
      WebIdentityToken: await token.text(),
    }),
  );
  if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken || !c.Expiration)
    throw new Error('Missing AWS credentials');
  return {
    accessKeyId: c.AccessKeyId,
    secretAccessKey: c.SecretAccessKey,
    sessionToken: c.SessionToken,
    expiration: c.Expiration,
  };
}

let client: IoTDataPlaneClient | undefined;
async function publish(org: string, gateway: string, satellite?: string) {
  const { IoTDataPlaneClient, PublishCommand } = await import('@aws-sdk/client-iot-data-plane');
  client ??= new IoTDataPlaneClient({ endpoint: 'https://' + endpoint, region, credentials });
  await client.send(
    new PublishCommand({
      topic: 'keyper/v1/' + clientIdFor(org, gateway) + '/wake',
      payload: Buffer.from(satellite ? 'mesh:' + satellite : 'wake'),
      qos: 1,
      retain: false,
    }),
  );
}

export async function wakeGateway(org: string, id: string, satellite?: string) {
  if (!enabled) return;
  try {
    await publish(org, id, satellite);
  } catch (err) {
    console.error('[mqtt] wake failed', org, id, err instanceof Error ? err.name : 'unknown');
  }
}
