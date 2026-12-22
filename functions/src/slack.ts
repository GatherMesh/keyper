import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { standaloneEntries, CODES } from './codes.js';
import { db, orgTz } from './config.js';

// ─────────────────────────────────────────────────────────────────────────────
// Slack codes post — posts the currently-active standalone access codes (the
// same data GET /codes?status=active serves) to a nominated channel. Modelled
// on mtcc-slack-chatbot, but reads Firestore directly via standaloneEntries().
//
// Configured from the admin UI (Settings → Slack), stored in `config/slack`:
//   { botToken: 'xoxb-…', channel: 'C0123456789', enabled: true,
//     mode: 'daily' | 'onchange' }
// Two modes:
//   daily    — post every morning at 8:00 venue time (see index.ts schedule).
//   onchange — post whenever an accessCodes write changes the rendered list
//              (trigger in index.ts). Windows also open/close purely with the
//              clock, so the 8:00 run still fires as a changed-only catch-up.
// `lastPosted` (the last message body, written back here) is the change
// detector — the body excludes the date line so a new day alone isn't a change.
//
// The Slack app needs the `chat:write` scope and the bot must be invited to
// the channel (/invite @BotName). Missing/disabled config → jobs log a skip.
// ─────────────────────────────────────────────────────────────────────────────

interface SlackConfig {
  token: string;
  channel: string;
  enabled: boolean;
  mode: 'daily' | 'onchange';
  lastPosted: string;
}

/** null = token/channel not configured. `enabled` is left to the caller — the
 *  test post deliberately works while the daily post is switched off. */
async function loadConfig(): Promise<SlackConfig | null> {
  const cfg = (await db.doc('config/slack').get()).data() ?? {};
  const token = typeof cfg.botToken === 'string' ? cfg.botToken.trim() : '';
  const channel = typeof cfg.channel === 'string' ? cfg.channel.trim() : '';
  if (!token || !channel) return null;
  return {
    token,
    channel,
    enabled: cfg.enabled !== false,
    mode: cfg.mode === 'onchange' ? 'onchange' : 'daily',
    lastPosted: typeof cfg.lastPosted === 'string' ? cfg.lastPosted : '',
  };
}

/** The slice of a standaloneEntries() code entry the message needs. */
export interface CodeLine {
  name: string;
  code?: string;
  end: string | null;
  locks: { name: string; applied: boolean }[];
}

/** Pure body builder (everything below the date line; exported for the self-check). */
export function buildCodesBody(codes: CodeLine[]): string {
  if (codes.length === 0) return '_No active codes._';
  return codes
    .flatMap((c) => {
      const doors = c.locks.length ? c.locks : [{ name: c.name || 'Unnamed', applied: true }];
      return doors.map((door) => {
        let line = `${door.name}: \`${c.code}\``;
        if (c.end) line += ` (until ${c.end.replace('T', ' ')})`;
        if (!door.applied) line += ` :hourglass: _not yet on ${door.name}_`;
        return line;
      });
    })
    .join('\n');
}

/** Full message: header + body (exported for the self-check). */
export function buildCodesMessage(codes: CodeLine[], dateLine: string): string {
  return `:key: *Codes Today* — ${dateLine}\n\n${buildCodesBody(codes)}`;
}

async function dateLine(): Promise<string> {
  return new Intl.DateTimeFormat('en-AU', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    timeZone: await orgTz(),
  }).format(new Date());
}

/** Minimal Slack Web API client — chat.postMessage, nothing else. */
export async function postMessage(botToken: string, channel: string, text: string): Promise<void> {
  const response = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Authorization: `Bearer ${botToken}`,
    },
    body: JSON.stringify({ channel, text, unfurl_links: false }),
  });
  if (!response.ok) throw new Error(`Slack API request failed with HTTP ${response.status}`);
  const data = (await response.json()) as { ok: boolean; error?: string };
  if (!data.ok) {
    throw new Error(
      `Slack chat.postMessage to "${channel}" failed: ${data.error}` +
        (data.error === 'not_in_channel' || data.error === 'channel_not_found'
          ? ' — invite the bot to the channel (/invite @BotName).'
          : ''),
    );
  }
}

async function currentCodes(): Promise<{ body: string; count: number }> {
  const payload = await standaloneEntries(CODES, 'active', null);
  const codes = payload.codes as CodeLine[];
  return { body: buildCodesBody(codes), count: codes.length };
}

async function deliver(cfg: SlackConfig, body: string, headerSuffix = ''): Promise<void> {
  await postMessage(
    cfg.token,
    cfg.channel,
    `:key: *Codes Today* — ${await dateLine()}${headerSuffix}\n\n${body}`,
  );
  await db.doc('config/slack').set({ lastPosted: body }, { merge: true });
}

/** The 8:00 scheduled run (see index.ts). Daily mode always posts; onchange
 *  mode posts only if the list differs from what was last posted (catching
 *  windows that opened/closed with the clock, without a write). */
export async function runScheduledPost(): Promise<{ posted: boolean; codes: number }> {
  const cfg = await loadConfig();
  if (!cfg || !cfg.enabled) {
    console.warn('[codes-slack] config/slack disabled or incomplete — skipping post');
    return { posted: false, codes: 0 };
  }
  const { body, count } = await currentCodes();
  if (cfg.mode === 'onchange' && body === cfg.lastPosted) return { posted: false, codes: count };
  await deliver(cfg, body);
  return { posted: true, codes: count };
}

/** accessCodes write trigger body (see index.ts). Only acts in onchange mode,
 *  and only when the rendered list actually changed. */
// ponytail: no debounce — a burst of rapid distinct edits posts once each;
// add a short delay-and-coalesce if that ever gets noisy.
export async function handleCodesChange(): Promise<void> {
  const cfg = await loadConfig();
  if (!cfg || !cfg.enabled || cfg.mode !== 'onchange') return;
  const { body, count } = await currentCodes();
  if (body === cfg.lastPosted) return;
  await deliver(cfg, body);
  console.info('[codes-slack] change post', { codes: count });
}

/** Callable behind the Settings page's "Send test message" button. Works even
 *  while `enabled` is off — that's the point of testing before switching on. */
export async function sendTestPost(request: CallableRequest): Promise<{ codes: number }> {
  if (!request.auth) throw new HttpsError('unauthenticated', 'sign-in required');
  const cfg = await loadConfig();
  if (!cfg) {
    throw new HttpsError('failed-precondition', 'Slack bot token and channel are not configured');
  }
  const { body, count } = await currentCodes();
  try {
    await deliver(cfg, body, ' (test)');
  } catch (e) {
    // Surface the Slack error verbatim (bad token, bot not in channel, …)
    // instead of a generic "internal" on the client.
    throw new HttpsError('failed-precondition', e instanceof Error ? e.message : String(e));
  }
  return { codes: count };
}
