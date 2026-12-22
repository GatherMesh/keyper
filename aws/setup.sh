#!/usr/bin/env bash
# Run from a shell authenticated to the intended AWS account. Prints the two
# non-secret settings for Firebase. Does not deploy Firebase or change firmware.
set -euo pipefail
cd "$(dirname "$0")"
project="${FIREBASE_PROJECT:?Set FIREBASE_PROJECT to your Firebase project ID}"
region=ap-southeast-2
stack=keyper-iot
identity="${GOOGLE_SERVICE_ACCOUNT_ID:-}"
if [[ -z "$identity" ]]; then
  email=$(gcloud functions describe api --project="$project" --gen2 \
    --region=australia-southeast1 --format='value(serviceConfig.serviceAccountEmail)')
  identity=$(gcloud iam service-accounts describe "$email" --project="$project" --format='value(uniqueId)')
  echo "Google runtime identity: $email ($identity)"
fi
[[ "$identity" =~ ^[0-9]{10,30}$ ]] || { echo 'Expected a numeric service account uniqueId' >&2; exit 1; }
aws sts get-caller-identity --region "$region" --query Account --output text
aws cloudformation deploy --region "$region" --stack-name "$stack" \
  --template-file keyper-iot.yaml --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides "GoogleServiceAccountId=$identity" \
    "FirebaseApi=https://australia-southeast1-$project.cloudfunctions.net/api" \
  --no-fail-on-empty-changeset
endpoint=$(aws iot describe-endpoint --region "$region" --endpoint-type iot:Data-ATS \
  --query endpointAddress --output text)
role=$(aws cloudformation describe-stacks --region "$region" --stack-name "$stack" \
  --query 'Stacks[0].Outputs[?OutputKey==`PublisherRoleArn`].OutputValue | [0]' --output text)
printf '\nAdd or update these values in functions/.env\nKEYPER_IOT_ENDPOINT=%s\nKEYPER_IOT_ROLE_ARN=%s\n' "$endpoint" "$role"
