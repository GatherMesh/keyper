import { connect, type MqttClient } from 'mqtt';
import { clientIdFor } from '../../functions/src/mqtt.js';
import { withOrg } from '../../functions/src/config.js';
import { handleCodesChange } from '../../functions/src/slack.js';
import { enqueue, secret, sql } from './database.js';

const url = secret('MQTT_URL');
export const endpoint = process.env.MQTT_PUBLIC_HOST ?? '';
export const enabled = !!url && !!endpoint;
// Use a distinct response field so legacy gateways stay on HTTPS polling.
// An older gateway would otherwise present its Keyper API key to the broker.
const credentials: Record<string, string> = JSON.parse(secret('MQTT_GATEWAYS') || '{}');
const port = Number(process.env.MQTT_PUBLIC_PORT ?? 8883);
export function brokerConfig(clientId: string, gatewayId: string) {
  const password = credentials[gatewayId];
  if (
    typeof password !== 'string' ||
    !password ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    return;
  return { host: endpoint, port, clientId, password };
}
let client: MqttClient | undefined;

export async function wakeGateway(org: string, gateway: string, satellite?: string) {
  if (!enabled) return;
  const topic = 'keyper/v1/' + clientIdFor(org, gateway) + '/wake';
  await enqueue(topic, satellite ? 'mesh:' + satellite : 'wake');
}
export function startPublisher() {
  if (!enabled) return;
  if (!url.startsWith('mqtts://') && process.env.MQTT_PRIVATE_NETWORK !== '1')
    throw Error('MQTT requires TLS');
  client = connect(url, { ca: secret('MQTT_CA') || undefined, reconnectPeriod: 5000 });
  client.on('error', (err) => console.warn('MQTT unavailable', err.name));
}
export function stopPublisher() {
  client?.end(true);
}

// Claim by advancing the retry time atomically. A crash after publish may
// duplicate a notification. Only a successful HTTPS lease can dispatch a job.
export async function dispatch() {
  const conn = sql();
  await conn.query('DELETE FROM outbox WHERE expires<now()');
  const { rows } = await conn.query(
    `UPDATE outbox SET due=now()+interval '30 seconds'
    WHERE id IN (SELECT id FROM outbox WHERE due<=now() AND (topic='slack' OR $1)
    ORDER BY (topic='slack'),id LIMIT 32 FOR UPDATE SKIP LOCKED) RETURNING id,topic,payload`,
    [!!client?.connected],
  );
  for (const row of rows.sort(
    (a, b) => Number(a.topic === 'slack') - Number(b.topic === 'slack'),
  )) {
    try {
      if (row.topic === 'slack') await withOrg(row.payload, handleCodesChange);
      else if (client?.connected)
        await client.publishAsync(row.topic, row.payload, { qos: 1, retain: false });
      else continue;
      await conn.query('DELETE FROM outbox WHERE id=$1', [row.id]);
    } catch (error) {
      console.warn('Outbox delivery failed', row.id, (error as Error).name);
    }
  }
  return rows.length === 32;
}
