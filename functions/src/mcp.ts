import type { Request, Response } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { db, DEFAULT_TZ, orgTz } from './config.js';
import { COMMIT } from '#keyper-version';
import { CODES, CARDS, STATUSES, standaloneEntries, type EntryStatus } from './codes.js';
import type { LockState } from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// POST /mcp — a Model Context Protocol server so AI assistants (Claude, etc.)
// can drive Keyper: list locks, unlock a door, list/create/delete access codes.
//
// Stateless MCP over streamable HTTP: each POST carries one JSON-RPC message
// and gets a plain JSON response (no SSE, no sessions — nothing here needs a
// server-initiated stream, and stateless is what Cloud Functions wants).
// Hand-rolled rather than the MCP SDK: the stateless subset is four methods.
//
// Auth: any admin-minted API key (`apiKeys` collection), sent as a Bearer
// token — the same gate as /codes and /cards. Connect an assistant with:
//   URL:    https://<region>-<project>.cloudfunctions.net/api/mcp
//   Header: Authorization: Bearer <key>
// ─────────────────────────────────────────────────────────────────────────────

// Versions we've been tested against; echo the client's if we know it.
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

// ── Venue-local time ─────────────────────────────────────────────────────────

/**
 * Parse a venue-local wall-clock string ("YYYY-MM-DDTHH:mm") into a Timestamp.
 * The admin app does this with the browser's clock (admins are in the venue's
 * zone); server-side we must apply the org's timezone explicitly or the on-lock window
 * would shift by the UTC offset.
 */
export function venueTimestamp(local: string, tz = DEFAULT_TZ): Timestamp {
  // Strict format gate — V8's Date.parse happily reads garbage ("8/1/2026",
  // even "yesterday-ish") as *some* instant, which here would become a silently
  // wrong on-lock validity window.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local)) {
    throw new Error(`invalid datetime "${local}" — use YYYY-MM-DDTHH:mm`);
  }
  const utcGuess = Date.parse(`${local}:00Z`); // the wall clock, pretended UTC
  if (Number.isNaN(utcGuess)) throw new Error(`invalid datetime "${local}" — use YYYY-MM-DDTHH:mm`);
  // What wall clock does that instant show in the venue zone? The gap is the
  // venue's UTC offset. Both sides parse as UTC, so the server's own TZ never
  // enters into it (Cloud Functions run UTC, the emulator runs whatever the
  // dev machine is). Offset sampled at the guess, not the target — identical
  // for fixed-offset zones like Brisbane; DST zones could be a boundary-hour off.
  const shown = new Date(utcGuess)
    .toLocaleString('sv-SE', { timeZone: tz, hour12: false })
    .replace(' ', 'T');
  const offset = Date.parse(`${shown}Z`) - utcGuess;
  return Timestamp.fromMillis(utcGuess - offset);
}

// ── Server-side provisioning (port of the admin app's applyToLocks) ─────────

/**
 * Write one desired credential onto the given locks and bump desired.generation,
 * which fires the reconciler. Same rules as the admin app (provisioning.ts):
 * never conjure a lock doc, and never GRANT to an unadopted lock (revocations
 * still go through). Returns the lock ids actually written.
 */
async function applyCredToLocks(
  lockIds: string[],
  credId: string,
  cred: Record<string, unknown>,
): Promise<string[]> {
  const snap = await db.collection('locks').get();
  // A static lock (coded padlock, `static: true`) takes no intent at all — the code
  // is recorded on the accessCodes doc for broadcast and set on the lock by hand.
  const adoptedById = new Map(
    snap.docs.filter((d) => d.data().static !== true).map((d) => [d.id, d.data().adopted !== false]),
  );
  const grant = cred.present === true;
  const targets = [...new Set(lockIds)].filter(
    (id) => adoptedById.has(id) && (!grant || adoptedById.get(id)),
  );
  const batch = db.batch();
  for (const id of targets) {
    batch.set(
      db.doc(`locks/${id}`),
      { desired: { generation: FieldValue.increment(1), credentials: { [credId]: cred } } },
      { merge: true },
    );
  }
  if (targets.length) await batch.commit();
  return targets;
}

// ── Card UIDs (mirror of the admin app's access-cards.ts) ────────────────────

const UID_MAX = 0xffffffff;

/** Parse a MIFARE UID in hex ("04:A3:9F:2C", "0x04a39f2c") or decimal form; null when unusable. */
function parseCardUid(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n >= 1 && n <= UID_MAX ? n : null;
  }
  const body = s.replace(/^0x/i, '');
  if (!/^[0-9a-fA-F:\s.-]+$/.test(body)) return null;
  const hex = body.replace(/[^0-9a-fA-F]/g, '');
  if (!hex || hex.length > 8) return null;
  const n = parseInt(hex, 16);
  return Number.isFinite(n) && n >= 1 ? n : null;
}

function uidToHex(uid: number): string {
  return uid.toString(16).toUpperCase().padStart(8, '0').match(/.{2}/g)!.join(':');
}

// ── Tools ────────────────────────────────────────────────────────────────────

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

const TOOLS: Tool[] = [
  {
    name: 'list_locks',
    description:
      'List every lock in the fleet: id (the BLE MAC, used as lockId everywhere), name, whether it has been adopted (only adopted locks accept credentials and unlocks), whether it is static (a coded padlock with no electronics — codes on it are recorded and broadcast, not pushed), battery %, last time a gateway saw it, and pending-work status.',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      const [locksSnap, stateSnap] = await Promise.all([
        db.collection('locks').get(),
        db.collection('lockState').get(),
      ]);
      const stateById = new Map(stateSnap.docs.map((d) => [d.id, d.data() as LockState]));
      return {
        locks: locksSnap.docs.map((d) => {
          const state = stateById.get(d.id);
          const lastSeen = state?.lastSeen instanceof Timestamp ? state.lastSeen.toDate().toISOString() : null;
          return {
            id: d.id,
            name: d.get('name') ?? d.id,
            adopted: d.get('adopted') === true,
            static: d.get('static') === true,
            battery: d.get('battery') ?? null,
            lastSeen,
            jobStatus: state?.status ?? null,
            pendingOps: (state?.ops ?? []).filter((o) => o.state === 'pending').length,
          };
        }),
      };
    },
  },
  {
    name: 'get_lock',
    description:
      'Full detail for one lock: doc fields (name, battery, settings, on-lock passcodes/cards as last read) plus its operational state — desired vs confirmed credentials and any pending ops.',
    inputSchema: {
      type: 'object',
      properties: { lockId: { type: 'string', description: 'Lock id (BLE MAC) from list_locks' } },
      required: ['lockId'],
    },
    handler: async (args) => {
      const lockId = str(args.lockId);
      if (!lockId) throw new Error('lockId is required');
      const [lockSnap, stateSnap] = await Promise.all([
        db.doc(`locks/${lockId}`).get(),
        db.doc(`lockState/${lockId}`).get(),
      ]);
      if (!lockSnap.exists) throw new Error(`no lock ${lockId}`);
      const lock = lockSnap.data()!;
      const state = stateSnap.data() as LockState | undefined;
      const actual = (state?.actual?.credentials ?? {}) as Record<string, { status?: string }>;
      return {
        id: lockId,
        name: lock.name ?? lockId,
        adopted: lock.adopted === true,
        battery: lock.battery ?? null,
        settings: lock.settings ?? null,
        pinCodes: lock.pinCodes ?? null,
        icCards: lock.icCards ?? null,
        lastSeen:
          state?.lastSeen instanceof Timestamp ? state.lastSeen.toDate().toISOString() : null,
        jobStatus: state?.status ?? null,
        desiredCredentials: Object.keys(lock.desired?.credentials ?? {}),
        confirmedCredentials: Object.entries(actual)
          .filter(([, c]) => c.status === 'active')
          .map(([credId]) => credId),
        pendingOps: (state?.ops ?? [])
          .filter((o) => o.state === 'pending')
          .map((o) => ({ action: o.action, credId: o.credId, attempts: o.attempts })),
      };
    },
  },
  {
    name: 'unlock_lock',
    description:
      'Remotely unlock a door. Queues the unlock; the nearest gateway executes it over BLE within its poll interval (~30s). Only works on adopted locks currently in gateway range.',
    inputSchema: {
      type: 'object',
      properties: { lockId: { type: 'string', description: 'Lock id (BLE MAC) from list_locks' } },
      required: ['lockId'],
    },
    handler: async (args) => {
      const lockId = str(args.lockId);
      if (!lockId) throw new Error('lockId is required');
      const snap = await db.doc(`locks/${lockId}`).get();
      if (!snap.exists) throw new Error(`no lock ${lockId}`);
      if (snap.get('adopted') !== true) throw new Error(`lock ${lockId} is not adopted`);
      await snap.ref.update({ unlockRequested: FieldValue.serverTimestamp() });
      return {
        queued: true,
        lockId,
        note: 'Unlock queued. A gateway in BLE range will execute it on its next poll (typically under a minute). Check get_lock jobStatus/pendingOps to confirm.',
      };
    },
  },
  {
    name: 'list_access_codes',
    description:
      'List standalone door PIN codes (4–9 digits, entered on the lock keypad). Each entry shows its validity window, status (active/upcoming/expired) and, per lock, whether the physical lock has confirmed it.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: [...STATUSES], description: 'Only entries in this state' },
        lockId: { type: 'string', description: 'Only entries applied to this lock' },
      },
    },
    handler: async (args) => {
      const status = str(args.status);
      if (status && !STATUSES.includes(status as EntryStatus))
        throw new Error(`status must be one of ${STATUSES.join(', ')}`);
      return standaloneEntries(CODES, (status || null) as EntryStatus | null, str(args.lockId) || null);
    },
  },
  {
    name: 'list_access_cards',
    description:
      'List standalone RFID access cards (MIFARE UIDs). Same shape and filters as list_access_codes. Enrol cards with create_access_cards.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: [...STATUSES], description: 'Only entries in this state' },
        lockId: { type: 'string', description: 'Only entries applied to this lock' },
      },
    },
    handler: async (args) => {
      const status = str(args.status);
      if (status && !STATUSES.includes(status as EntryStatus))
        throw new Error(`status must be one of ${STATUSES.join(', ')}`);
      return standaloneEntries(CARDS, (status || null) as EntryStatus | null, str(args.lockId) || null);
    },
  },
  {
    name: 'create_access_code',
    description:
      'Create a door PIN code on a set of locks. The code is provisioned onto each adopted lock by the nearest gateway (usually within a minute or two). Times are venue-local wall clock (the organisation\'s timezone), format YYYY-MM-DDTHH:mm; omit both for a permanent code.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Label shown in the admin portal, e.g. "Cleaner — August"' },
        code: { type: 'string', description: 'The PIN: 4–9 digits' },
        start: { type: 'string', description: 'Valid from (YYYY-MM-DDTHH:mm, venue-local). Optional.' },
        end: { type: 'string', description: 'Valid until (YYYY-MM-DDTHH:mm, venue-local). Optional.' },
        lockIds: { type: 'array', items: { type: 'string' }, description: 'Lock ids from list_locks' },
      },
      required: ['name', 'code', 'lockIds'],
    },
    handler: async (args) => {
      const name = str(args.name);
      const code = str(args.code);
      const start = str(args.start) || null;
      const end = str(args.end) || null;
      const lockIds = Array.isArray(args.lockIds) ? args.lockIds.filter((l): l is string => typeof l === 'string') : [];
      if (!name) throw new Error('name is required');
      if (!/^\d{4,9}$/.test(code)) throw new Error('code must be 4–9 digits');
      if (!lockIds.length) throw new Error('lockIds must name at least one lock');
      if (start && end && end <= start) throw new Error('end must be after start');

      const tz = await orgTz();
      const ref = db.collection('accessCodes').doc();
      await ref.set({
        id: ref.id,
        name,
        code,
        start,
        end,
        lockIds: [...new Set(lockIds)],
        rev: 0,
        createdAt: Timestamp.now(),
      });
      const applied = await applyCredToLocks(lockIds, CODES.credIdOf(ref.id, 0), {
        type: 'passcode',
        value: code,
        present: true,
        validFrom: start ? venueTimestamp(start, tz) : null,
        validTo: end ? venueTimestamp(end, tz) : null,
      });
      const skipped = [...new Set(lockIds)].filter((id) => !applied.includes(id));
      return {
        id: ref.id,
        name,
        code,
        start,
        end,
        provisioningTo: applied,
        ...(skipped.length
          ? {
              skipped,
              note: 'Skipped locks are unknown, not adopted, or static (a static lock still lists and broadcasts the code — it is set on the padlock by hand).',
            }
          : {}),
      };
    },
  },
  {
    name: 'create_access_cards',
    description:
      'Bulk-enrol RFID access cards (MIFARE UIDs) onto a set of locks. Each card becomes its own entry; all share the validity window and lock set. UIDs may be hex ("04:A3:9F:2C", "04A39F2C") or decimal. UIDs already enrolled are skipped (a lock rejects duplicate card adds). Times are venue-local YYYY-MM-DDTHH:mm; omit both for permanent cards.',
    inputSchema: {
      type: 'object',
      properties: {
        cards: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              uid: { type: 'string', description: 'Card UID, hex or decimal' },
              name: { type: 'string', description: 'Label, e.g. "Cleaner — Sam". Defaults to the hex UID.' },
            },
            required: ['uid'],
          },
        },
        start: { type: 'string', description: 'Valid from (YYYY-MM-DDTHH:mm, venue-local). Optional.' },
        end: { type: 'string', description: 'Valid until (YYYY-MM-DDTHH:mm, venue-local). Optional.' },
        lockIds: { type: 'array', items: { type: 'string' }, description: 'Lock ids from list_locks' },
      },
      required: ['cards', 'lockIds'],
    },
    handler: async (args) => {
      const cards = Array.isArray(args.cards) ? (args.cards as Record<string, unknown>[]) : [];
      const start = str(args.start) || null;
      const end = str(args.end) || null;
      const lockIds = Array.isArray(args.lockIds) ? [...new Set(args.lockIds.filter((l): l is string => typeof l === 'string'))] : [];
      if (!cards.length) throw new Error('cards must name at least one card');
      if (!lockIds.length) throw new Error('lockIds must name at least one lock');
      if (start && end && end <= start) throw new Error('end must be after start');

      const tz = await orgTz();
      const validFrom = start ? venueTimestamp(start, tz) : null;
      const validTo = end ? venueTimestamp(end, tz) : null;
      const existing = new Set(
        (await db.collection('accessCards').get()).docs.map((d) => d.get('uid') as number),
      );

      const created: { id: string; name: string; uid: number; uidHex: string }[] = [];
      const skipped: { uid: unknown; reason: string }[] = [];
      let applied: string[] = [];
      for (const c of cards) {
        const raw = typeof c.uid === 'number' ? String(c.uid) : str(c.uid);
        const uid = parseCardUid(raw);
        if (uid === null) { skipped.push({ uid: c.uid, reason: 'unparseable UID' }); continue; }
        if (existing.has(uid)) { skipped.push({ uid: raw, reason: 'already enrolled' }); continue; }
        existing.add(uid);
        const name = str(c.name) || uidToHex(uid);
        const ref = db.collection('accessCards').doc();
        await ref.set({ id: ref.id, name, uid, start, end, lockIds, rev: 0, createdAt: Timestamp.now() });
        applied = await applyCredToLocks(lockIds, CARDS.credIdOf(ref.id, 0), {
          type: 'ic_card',
          value: uid,
          present: true,
          validFrom,
          validTo,
        });
        created.push({ id: ref.id, name, uid, uidHex: uidToHex(uid) });
      }
      const skippedLocks = lockIds.filter((id) => !applied.includes(id));
      return {
        created,
        skipped,
        start,
        end,
        provisioningTo: created.length ? applied : [],
        ...(created.length && skippedLocks.length
          ? { skippedLocks, note: 'Skipped locks are unknown, not adopted, or static (no card reader).' }
          : {}),
      };
    },
  },
  {
    name: 'delete_access_code',
    description:
      'Delete an access code: revokes the PIN from every lock it was on (gateways remove it on their next pass) and removes the entry.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Access-code id from list_access_codes' } },
      required: ['id'],
    },
    handler: async (args) => {
      const id = str(args.id);
      if (!id) throw new Error('id is required');
      const snap = await db.doc(`accessCodes/${id}`).get();
      if (!snap.exists) throw new Error(`no access code ${id}`);
      const doc = snap.data() as { code?: string; rev?: number; lockIds?: string[]; name?: string };
      const revoking = await applyCredToLocks(doc.lockIds ?? [], CODES.credIdOf(id, doc.rev ?? 0), {
        type: 'passcode',
        value: doc.code ?? '0',
        present: false,
        validFrom: null,
        validTo: null,
      });
      await snap.ref.delete();
      return { deleted: true, id, name: doc.name ?? '', revokingFrom: revoking };
    },
  },
  // ── Ops / diagnostics (read-only) ──────────────────────────────────────────
  {
    name: 'list_gateways',
    description:
      'List every gateway (ESP32 BLE bridge): id, name, online (heartbeat within 2.5 min), last heartbeat, WiFi signal/SSID/IP, firmware, uptime, and how many locks it saw on its last poll.',
    inputSchema: { type: 'object', properties: {} },
    handler: async () => {
      const snap = await db.collection('gateways').get();
      const now = Date.now();
      return {
        gateways: snap.docs.map((d) => {
          const g = d.data();
          const lastSeen = g.lastSeen instanceof Timestamp ? g.lastSeen : null;
          return {
            id: d.id,
            name: g.name ?? d.id,
            online: !!lastSeen && now - lastSeen.toMillis() <= 150_000,
            lastSeen: lastSeen?.toDate().toISOString() ?? null,
            rssi: g.rssi ?? null,
            ssid: g.ssid ?? null,
            ip: g.ip ?? null,
            fw: g.fw ?? null,
            board: g.board ?? null,
            uptime: g.up ?? null,
            locksSeen: g.seenCount ?? null,
            otaFailed: g.otaFailed ?? null,
          };
        }),
      };
    },
  },
  {
    name: 'get_gateway_logs',
    description:
      'Recent serial log lines from a gateway (it uploads its buffer every ~30s; each line is prefixed HH:MM:SS by the firmware). Oldest first. Use to debug BLE/WiFi/op failures.',
    inputSchema: {
      type: 'object',
      properties: {
        gatewayId: { type: 'string', description: 'Gateway id from list_gateways' },
        batches: { type: 'number', description: 'Upload batches to return (~30 lines each). Default 20, max 200.' },
      },
      required: ['gatewayId'],
    },
    handler: async (args) => {
      const gatewayId = str(args.gatewayId);
      if (!gatewayId) throw new Error('gatewayId is required');
      const batches = Math.min(200, Math.max(1, Number(args.batches) || 20));
      const snap = await db
        .collection(`gateways/${gatewayId}/logs`)
        .orderBy('at', 'desc')
        .limit(batches)
        .get();
      const lines: string[] = [];
      let lastUploadAt: Timestamp | null = null;
      for (const d of [...snap.docs].reverse()) {
        const at = d.get('at');
        if (at instanceof Timestamp) lastUploadAt = at;
        for (const l of d.get('lines') ?? []) if (typeof l === 'string') lines.push(l);
      }
      return { gatewayId, lastUploadAt: lastUploadAt?.toDate().toISOString() ?? null, lines };
    },
  },
  {
    name: 'get_lock_ops',
    description:
      'The op queue for one lock — every queued device action (ensure/remove credential, unlock, read_battery, list_passcodes, set_* …) with state (pending/done/parked), attempts, last error and result. Plus job status, which gateway holds the job, and which gateways can currently hear the lock (with RSSI).',
    inputSchema: {
      type: 'object',
      properties: { lockId: { type: 'string', description: 'Lock id (BLE MAC) from list_locks' } },
      required: ['lockId'],
    },
    handler: async (args) => {
      const lockId = str(args.lockId);
      if (!lockId) throw new Error('lockId is required');
      const snap = await db.doc(`lockState/${lockId}`).get();
      if (!snap.exists) throw new Error(`no lockState for ${lockId}`);
      const s = snap.data() as LockState;
      const iso = (t: unknown) => (t instanceof Timestamp ? t.toDate().toISOString() : null);
      return {
        lockId,
        jobStatus: s.status ?? null,
        lockedBy: s.lockedBy ?? null,
        attempt: s.attempt ?? 0,
        availableAt: iso(s.availableAt),
        alertState: s.alertState ?? 'ok',
        lastSeen: iso(s.lastSeen),
        candidates: s.candidates ?? [],
        sightings: Object.fromEntries(
          Object.entries(s.sightings ?? {}).map(([gw, v]) => [gw, { rssi: v.rssi, at: iso(v.at) }]),
        ),
        ops: (s.ops ?? []).map((o) => ({
          opId: o.opId,
          action: o.action,
          credId: o.credId,
          state: o.state,
          attempts: o.attempts,
          lastError: o.lastError,
          result: o.result,
          cancelled: o.cancelled ?? false,
          parkedAt: iso(o.parkedAt),
          payload: o.payload
            ? { value: o.payload.value ?? null, validFrom: iso(o.payload.validFrom), validTo: iso(o.payload.validTo) }
            : null,
        })),
      };
    },
  },
  {
    name: 'get_lock_inventory',
    description:
      'What is on the physical lock, per confirmed op reports: each credential with status (active/absent), type, value, the validity window baked into the lock, and which gateway confirmed it when. Also the raw passcode/card lists from the last list_passcodes / list_ic_cards read. Compare with desiredCredentials from get_lock to spot drift.',
    inputSchema: {
      type: 'object',
      properties: { lockId: { type: 'string', description: 'Lock id (BLE MAC) from list_locks' } },
      required: ['lockId'],
    },
    handler: async (args) => {
      const lockId = str(args.lockId);
      if (!lockId) throw new Error('lockId is required');
      const [lockSnap, stateSnap] = await Promise.all([
        db.doc(`locks/${lockId}`).get(),
        db.doc(`lockState/${lockId}`).get(),
      ]);
      if (!lockSnap.exists) throw new Error(`no lock ${lockId}`);
      const iso = (t: unknown) => (t instanceof Timestamp ? t.toDate().toISOString() : null);
      const actual = (stateSnap.data() as LockState | undefined)?.actual?.credentials ?? {};
      return {
        lockId,
        confirmed: Object.entries(actual).map(([credId, c]) => ({
          credId,
          status: c.status,
          type: c.type ?? null,
          value: c.value ?? null,
          validFrom: iso(c.validFrom),
          validTo: iso(c.validTo),
          confirmedBy: c.confirmedBy,
          confirmedAt: iso(c.confirmedAt),
        })),
        pinCodes: lockSnap.get('pinCodes') ?? null,
        icCards: lockSnap.get('icCards') ?? null,
      };
    },
  },
  {
    name: 'list_access_logs',
    description:
      'Access/audit records pulled from the locks (who unlocked with what, denied attempts, lock events). Newest first. Records arrive when a read_access_logs op runs — on demand via the admin UI or the configured hourly sweep — so they lag real time.',
    inputSchema: {
      type: 'object',
      properties: {
        lockId: { type: 'string', description: 'Only records from this lock' },
        since: { type: 'string', description: 'ISO 8601 instant; only records at or after this time' },
        limit: { type: 'number', description: 'Max records. Default 100, max 500.' },
      },
    },
    handler: async (args) => {
      const lockId = str(args.lockId);
      const since = str(args.since);
      const limit = Math.min(500, Math.max(1, Number(args.limit) || 100));
      let q = db.collection('logs').orderBy('at', 'desc').limit(limit);
      if (lockId) q = q.where('lockId', '==', lockId);
      if (since) {
        const ms = Date.parse(since);
        if (Number.isNaN(ms)) throw new Error(`invalid since "${since}" — use ISO 8601`);
        q = q.where('at', '>=', Timestamp.fromMillis(ms));
      }
      const snap = await q.get();
      return {
        records: snap.docs.map((d) => {
          const r = d.data();
          return {
            at: r.at instanceof Timestamp ? r.at.toDate().toISOString() : null,
            lockId: r.lockId,
            lock: r.lock,
            zone: r.zone,
            user: r.user,
            credential: r.credential,
            action: r.action,
            method: r.method,
            result: r.result,
            recordType: r.recordType,
            ...(r.battery != null ? { battery: r.battery } : {}),
          };
        }),
      };
    },
  },
];

// ── JSON-RPC / MCP plumbing ──────────────────────────────────────────────────

class RpcError extends Error {
  constructor(
    public code: number,
    message: string,
  ) {
    super(message);
  }
}

async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case 'initialize': {
      const asked = str(params.protocolVersion);
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'keyper', title: 'Keyper lock control', version: COMMIT },
      };
    }
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) };
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) throw new RpcError(-32602, `unknown tool ${String(params.name)}`);
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      // Tool-execution failures are results with isError (the model reads them),
      // not protocol errors — per the MCP spec.
      try {
        const result = await tool.handler(args);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (e) {
        return { content: [{ type: 'text', text: (e as Error).message }], isError: true };
      }
    }
    default:
      throw new RpcError(-32601, `method not found: ${method}`);
  }
}

/** POST /mcp — one JSON-RPC message per request (stateless streamable HTTP). */
export async function handleMcp(req: Request, res: Response): Promise<void> {
  const msg = req.body as { jsonrpc?: string; id?: unknown; method?: unknown; params?: unknown } | undefined;
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.method !== 'string') {
    res.status(400).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'expected a single JSON-RPC request' },
    });
    return;
  }
  // Notifications (no id — e.g. notifications/initialized) just get accepted.
  if (msg.id === undefined || msg.id === null) {
    res.status(202).end();
    return;
  }
  try {
    const result = await dispatch(msg.method, (msg.params ?? {}) as Record<string, unknown>);
    res.json({ jsonrpc: '2.0', id: msg.id, result });
  } catch (e) {
    const rpc = e instanceof RpcError ? e : new RpcError(-32603, (e as Error).message ?? 'internal error');
    res.json({ jsonrpc: '2.0', id: msg.id, error: { code: rpc.code, message: rpc.message } });
  }
}

/** GET /mcp — this server never opens a server-initiated stream. */
export function handleMcpGet(_req: Request, res: Response): void {
  res.status(405).json({ error: 'method not allowed — POST JSON-RPC messages to this endpoint' });
}
