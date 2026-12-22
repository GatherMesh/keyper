import { createHash } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { FieldValue } from 'firebase-admin/firestore';
import { currentOrg, db, root, orgTz } from './config.js';
import { clockChangeInThreeDays, localDate, type ClockChange } from './timezone.js';

export function buildDstWarning(site: string, timezone: string, change: ClockChange) {
  const date = localDate(timezone, change.at);
  const direction = change.after > change.before ? 'forward' : 'back';
  const minutes = Math.abs(change.after - change.before);
  return {
    subject: `${site}: daylight saving changes in 3 days (${date})`,
    text:
      `${site}'s clocks move ${direction} ${minutes} minutes on ${date} (${timezone}).\n\n` +
      'Keyper will update lock clocks during the daily sync from 03:00 site time, once a gateway reaches each lock. ' +
      'Passage-mode schedules stay at their configured local hours after the clock is updated.\n\n' +
      'Please check that your gateways are powered, online and within Bluetooth range of the locks. ' +
      'If a gateway is down and no other gateway can reach its locks, those locks will NOT receive the new daylight-saving clock time. ' +
      'Their passage-mode and timed-access windows can be off until a gateway or phone successfully synchronises them. ' +
      'Even online locks keep the old time between the transition and their daily sync.\n\n' +
      'Check the Gateways page in Keyper before the change and confirm the daily sync afterwards.',
  };
}

/** Hourly tick: warn once per admin/transition, from 08:00 three site-local days before. */
export async function runDstWarnings(
  now = new Date(),
): Promise<{ sent: number; skipped?: string }> {
  const timezone = await orgTz();
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(now),
  );
  if (hour < 8) return { sent: 0 };
  const change = clockChangeInThreeDays(timezone, now);
  if (!change) return { sent: 0 };

  const config = (await db.doc('config/resend').get()).data();
  const apiKey = typeof config?.apiKey === 'string' ? config.apiKey.trim() : '';
  const from = typeof config?.fromAddress === 'string' ? config.fromAddress.trim() : '';
  if (!apiKey || !from) {
    console.warn(`[dst] ${currentOrg()}: warning not sent; configure Resend in Settings`);
    return { sent: 0, skipped: 'Resend is not configured' };
  }
  const orgId = currentOrg();
  const [org, admins] = await Promise.all([
    root.doc(`orgs/${orgId}`).get(),
    root.collection('admins').where('orgId', '==', orgId).get(),
  ]);
  const recipients = new Set<string>();
  for (const doc of admins.docs) {
    const a = doc.data();
    const isAdmin =
      a.admin === true ||
      a.superadmin === true ||
      ['Owner', 'Administrator', 'Operator'].includes(a.role);
    if (
      isAdmin &&
      typeof a.email === 'string' &&
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(a.email.trim())
    ) {
      recipients.add(a.email.trim().toLowerCase());
    }
  }
  if (!recipients.size) throw new Error('DST warning has no administrator email recipients');
  const message = buildDstWarning(org.get('name') || 'Your site', timezone, change);
  let sent = 0;
  const failures: string[] = [];
  for (const to of recipients) {
    const key = createHash('sha256')
      .update(`${orgId}:${timezone}:${change.at.toISOString()}:${to}`)
      .digest('hex');
    const receipt = db.doc(`dstWarnings/${key}`);
    try {
      if ((await receipt.get()).get('sentAt')) continue;
      // Persist the request before sending, so retries keep Resend's idempotency payload identical.
      const body = await db.runTransaction(async (tx) => {
        const saved = await tx.get(receipt);
        if (saved.get('body')) return saved.get('body') as Record<string, unknown>;
        const body = { from, to: [to], ...message };
        tx.set(receipt, { body, transitionAt: change.at, createdAt: FieldValue.serverTimestamp() });
        return body;
      });
      await setTimeout(600); // Stay below Resend's default two requests/second per site key.
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': `dst-${key}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`Resend HTTP ${response.status}`);
      const result = (await response.json()) as { id?: string };
      if (!result.id) throw new Error('Resend returned no email ID');
      await receipt.update({ sentAt: FieldValue.serverTimestamp(), emailId: result.id });
      sent++;
    } catch (error) {
      failures.push(String(error));
    }
  }
  if (failures.length)
    throw new Error(
      `DST warning: ${failures.length} recipient(s) failed; will retry next hour: ${failures.join('; ')}`,
    );
  return { sent };
}
