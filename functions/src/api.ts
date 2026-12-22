import express, { type NextFunction, type Request, type Response } from 'express';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { db, CONFIG, GATEWAY_CONFIG_DEFAULTS, currentOrg, orgTz, root } from './config.js';
import { timezoneOffsetMinutes } from './timezone.js';
import { COMMIT } from '#keyper-version';
import { safeGatewayLogLine } from './gateway-logs.js';
import { profileResult, takeServerProfile, validServerBase } from './server-profile.js';
import { meshConfig } from './mesh.js';
import { mqttConfig } from './mqtt.js';
import { authenticateGateway, orgContext, HttpError, requireKey } from './auth.js';
import { sightingUpdate, jitteredBackoff, inSeconds, leaseExpiry } from './backoff.js';
import { tryClaim, type ClaimResult } from './claim.js';
import { reconcileLock } from './reconcile.js';
import {
  type LockState,
  type Op,
  type OpResultIn,
  type SightingIn,
  type GatewayTelemetryIn,
  type GatewaySettings,
  type ActualCredential,
  type LockSecret,
  type AdoptResultIn,
  type BatteryReading,
  type LockSettings,
  type PassageActual,
  featureValueFrom,
  credTypeFromAction,
  isRemove,
  isAdopt,
  isUnlock,
  isReadBattery,
  isListICCards,
  isListPasscodes,
  isReadPassageMode,
  isClearCredentials,
  isReadAccessLogs,
  isSetting,
  type SettingAction,
  GATEWAY_OP_ACTIONS,
  type GatewayOpAction,
} from './types.js';
import { appendReading } from './battery.js';
import { writeAccessRecords, queueAccessLogsOp, type AccessRecordIn } from './accesslogs.js';
import { listCodes, listCards } from './codes.js';
import { handleFirmwareCheck, handleFirmwareBinary } from './firmware.js';
import { handleMcp, handleMcpGet } from './mcp.js';

export const app = express();
app.use(express.json());

// Last time each gateway got a "backstop" poll (full lock-doc scan + unconditional
// claim query — see CONFIG.BACKSTOP_INTERVAL). Per warm instance: a cold start
// forgets and simply runs one extra backstop, which is safe in every direction.
const lastBackstopAt = new Map<string, number>();

// Fleet-wide claim knobs on config/gateway (admin-editable beside the loop-timing
// knobs): opsPerJob caps the ops handed out per lock per claim; claimRssiFloor is
// the sighting strength (dBm) at which a gateway becomes a candidate for a lock.
// Cached per org for a minute so polls don't buy an extra config read each time.
type ClaimConfig = { opsPerJob: number; claimRssiFloor: number; at: number };
const claimConfigCache = new Map<string, ClaimConfig>();
async function claimConfig(): Promise<ClaimConfig> {
  const org = currentOrg();
  const hit = claimConfigCache.get(org);
  if (hit && Date.now() - hit.at < 60_000) return hit;
  const d = (await db.doc('config/gateway').get()).data() ?? {};
  const ops = Math.floor(Number(d.opsPerJob));
  const floor = Number(d.claimRssiFloor);
  const cfg: ClaimConfig = {
    opsPerJob: ops >= 1 ? ops : GATEWAY_CONFIG_DEFAULTS.OPS_PER_JOB,
    // A real RSSI is negative; anything else is a typo, so keep the default.
    claimRssiFloor:
      Number.isFinite(floor) && floor < 0 ? floor : GATEWAY_CONFIG_DEFAULTS.CLAIM_RSSI_FLOOR,
    at: Date.now(),
  };
  claimConfigCache.set(org, cfg);
  return cfg;
}

/** Wrap an async handler so thrown HttpErrors become clean JSON responses. */
const h =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

// AWS authorizer refreshes are not device heartbeats. Read the current key
// binding before the liveness middleware, including on a warm instance.
app.post('/mqtt/authorize', h(async (req, res) => {
  const { gatewayId } = authenticateGateway(req);
  const key = await requireKey(req, true);
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(gatewayId)) throw new HttpError(403, 'invalid MQTT gateway');
  const gateway = await root.doc(`orgs/${key.orgId}/gateways/${gatewayId}`).get();
  const config = mqttConfig(key, gatewayId, gateway.get('mqttApiKeyId'));
  if (!config) throw new HttpError(403, 'MQTT disabled for this gateway');
  res.json({ clientId: config.clientId });
}));
app.use(orgContext);

app.post('/server-profile', h(async (req, res) => {
  const key = await requireKey(req, true);
  if (key.orgId !== currentOrg() || res.locals.meshVia) throw new HttpError(403, 'direct gateway required');
  res.set('Cache-Control', 'no-store');
  const { gatewayId } = authenticateGateway(req);
  if (req.body?.id !== undefined) {
    await profileResult(gatewayId, key.keyId, req.body.id, req.body.ok);
    res.json({ ok: true });
  } else {
    res.json(await takeServerProfile(gatewayId, key.keyId));
  }
}));
/**
 * Canonicalise a BLE MAC to the stored form `AA:BB:CC:DD:EE:FF` (uppercase,
 * colon-separated). Gateways may send mixed case or without separators; locks
 * are seeded canonically, so we normalise the incoming value to match.
 */
function normalizeMac(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const hex = raw.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (hex.length < 2) return null;
  return hex.match(/.{1,2}/g)!.join(':');
}

/**
 * Shape a stored lock secret into the per-job `creds` block the gateway replays to
 * drive the lock. Returns null when we hold no secret (an unadopted lock — the
 * gateway uses the default AES key during the adopt/init flow instead).
 */
function credsForGateway(secret: LockSecret | undefined): Record<string, unknown> | null {
  if (!secret || typeof secret.aesKeyHex !== 'string') return null;
  return {
    aesKeyHex: secret.aesKeyHex,
    adminPs: secret.adminPs,
    unlockKey: secret.unlockKey,
    protocolType: secret.protocolType,
    subVersion: secret.subVersion,
    scene: secret.scene,
    groupId: secret.groupId,
    orgId: secret.orgId,
  };
}

/**
 * Translate a confirmed `set_*` op (action + the value it carried) into the
 * locks/{mac}.settings fields to mirror. `set_switch` carries both switches in a
 * 2-char value ([privacyLock][resetButton]). Returns a partial so several ops in
 * one report can be merged before the single lock-doc write.
 */
function settingsPatchFrom(action: SettingAction, value: string | number | undefined): Partial<LockSettings> {
  const v = String(value ?? '');
  switch (action) {
    case 'set_auto_lock':
      return { autoLockSeconds: Number(v) || 0 };
    case 'set_passage_mode':
      // The value carries the whole window set; mirror it verbatim so the UI can
      // tell "what the lock holds" from "what the schedules now say it should".
      return { passageMode: v !== '0' && v !== '', passageWindows: v };
    case 'set_sound':
      return { soundVolume: Number(v) || 0 };
    case 'set_switch':
      // One char per switch; the third is optional, so mirror it only when the op
      // actually carried it (an older client sends two).
      return {
        privacyLock: v[0] === '1',
        resetButton: v[1] === '1',
        ...(v.length > 2 ? { passageAutoUnlock: v[2] === '1' } : {}),
      };
    case 'set_lamp':
      return { lampSeconds: Number(v) || 0 };
    case 'set_sensitivity':
      return { sensitivity: Number(v) || 0 };
    case 'set_param': {
      // "id:b0[,b1…]" — mirror under the param id so one parameter's confirmed
      // value never overwrites another's.
      const colon = v.indexOf(':');
      if (colon <= 0) return {};
      return { params: { [v.slice(0, colon)]: v.slice(colon + 1) } };
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /jobs — heartbeat + candidacy + claim (single round trip)
//   Body: { sightings: [ { mac, rssi, seenAt? }, ... ],
//           gateway?: { rssi?, ssid?, mac?, ip?, fw?, uptime? } }
//     sightings.mac is resolved to lockId; gateway.* is the gateway's own WiFi
//     telemetry, merged onto gateways/{id} (optional, partial allowed).
//   Auth: x-gateway-id + gateway key
// ─────────────────────────────────────────────────────────────────────────────
app.post(
  '/jobs',
  h(async (req, res) => {
    const { gatewayId } = authenticateGateway(req);
    if (req.body?.profileProbe === true) {
      // Validate the jobs route without claiming a lease or consuming a gateway op.
      await requireKey(req, true);
      res.json({ profileProbe: true, gatewayId, jobs: [] });
      return;
    }
    const sightings: SightingIn[] = Array.isArray(req.body?.sightings) ? req.body.sightings : [];
    const now = Timestamp.now();
    const { claimRssiFloor, opsPerJob } = await claimConfig();
    const timezone = await orgTz();
    const utcOffsetMinutes = timezoneOffsetMinutes(timezone, now.toDate());

    // ── 1. A lock's doc id IS its (normalised) MAC, so a sighting resolves to a
    //        lockId with no lookup. We no longer drop unknown MACs: every TTLock a
    //        gateway sees is surfaced as a discovered (unadopted) lock below. ──
    const scanned = sightings
      .map((s) => ({
        mac: normalizeMac(s?.mac),
        rssi: Number(s?.rssi),
        name: typeof s?.name === 'string' ? s.name.trim() : '',
        settingMode: typeof s?.settingMode === 'boolean' ? s.settingMode : undefined,
      }))
      .filter((s): s is { mac: string; rssi: number; name: string; settingMode: boolean | undefined } => !!s.mac);
    const seen = scanned.map((s) => ({ lockId: s.mac, rssi: s.rssi }));
    // The advertised BLE name is the only handle an iOS phone shares with the
    // gateway (iOS never exposes a peer's MAC), so remember it per MAC to persist
    // onto the lock doc below. Last writer wins if a name somehow differs.
    const nameByMac = new Map<string, string>();
    for (const s of scanned) if (s.name) nameByMac.set(s.mac, s.name);
    // Setting-mode flag from the advert: false = the lock already has an admin
    // (paired elsewhere), so the UI hides it from the adopt list.
    const settingModeByMac = new Map<string, boolean>();
    for (const s of scanned) if (s.settingMode !== undefined) settingModeByMac.set(s.mac, s.settingMode);

    // Every BACKSTOP_INTERVAL a poll runs the claim query even when no sighted
    // lockState looks claimable. A gateway with no map entry (first poll, or
    // cold start) always gets a backstop poll.
    const backstopDue =
      now.toMillis() - (lastBackstopAt.get(gatewayId) ?? 0) >= CONFIG.BACKSTOP_INTERVAL * 1000;

    // ── 2. Ingest sightings (heartbeat). Read-then-debounce to avoid rewriting
    //        every nearby doc on idle cycles. ──
    const refs = seen.map((s) => db.doc(`lockState/${s.lockId}`));
    const uniqueMacs = [...new Set(seen.map((s) => s.lockId))];
    const gwRef = db.doc(`gateways/${gatewayId}`);
    const snaps = refs.length ? await db.getAll(...refs) : [];

    // Every sighted lock's own doc is read EVERY poll: the advert's setting-mode
    // flag must land within one poll (a lock reset elsewhere becomes adoptable
    // now, not at the next backstop), and it doubles as bleName refresh /
    // re-discovery if the doc was deleted. One read per sighted MAC per poll.
    // The gateway doc is read every poll too: it carries pendingOps (admin-queued
    // gateway ops like reboot), which must reach the device within one poll.
    const lockDocMacs = uniqueMacs;
    const extraSnaps = await db.getAll(gwRef, ...lockDocMacs.map((m) => db.doc(`locks/${m}`)));
    const gwSnap = extraSnaps[0]!;
    const lockSnaps = extraSnaps.slice(1);
    const batch = db.batch();

    // Discovery: surface every MAC we don't yet have a lock doc for as an
    // unadopted lock. Create-if-absent (we know existence from the snapshot), so
    // `discoveredAt` is stamped once and neighbour churn doesn't rewrite it.
    lockSnaps.forEach((snap, i) => {
      const mac = lockDocMacs[i];
      if (!mac) return;
      const bleName = nameByMac.get(mac);
      const settingMode = settingModeByMac.get(mac);
      if (!snap.exists) {
        batch.set(
          db.doc(`locks/${mac}`),
          {
            id: mac,
            name: mac,
            mac,
            ...(bleName ? { bleName } : {}),
            ...(settingMode !== undefined ? { settingMode } : {}),
            adopted: false,
            discoveredAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
        return;
      }
      // Existing lock: backfill / refresh the advertised name only when it actually
      // changed, so steady-state polls don't rewrite the doc every minute.
      const patch: Record<string, unknown> = {};
      if (bleName && snap.get('bleName') !== bleName) patch.bleName = bleName;
      if (settingMode !== undefined && snap.get('adopted') === false && snap.get('settingMode') !== settingMode)
        patch.settingMode = settingMode;
      if (Object.keys(patch).length) batch.set(db.doc(`locks/${mac}`), patch, { merge: true });
    });

    // Whether any sighted lock has due pending work claimable by this gateway —
    // decided from the snapshots we already hold, so an idle poll can skip the
    // claim query entirely (it bills one read even when it matches nothing).
    // A wake can arrive between scans. Query the existing candidate index
    // without re-stamping old sightings or bypassing the freshness/lease checks.
    const wake = req.body?.wake === true && sightings.length === 0;
    let claimWorthy = wake;

    seen.forEach((s, i) => {
      const ref = refs[i]!;
      const cur = snaps[i]?.data() as LockState | undefined;
      const { candidate, update } = sightingUpdate(cur, gatewayId, s.rssi, claimRssiFloor, now);

      if (candidate && cur?.status === 'pending') {
        const availMs =
          cur.availableAt instanceof Timestamp ? cur.availableAt.toMillis() : Infinity;
        if (availMs <= now.toMillis()) claimWorthy = true;
      }

      if (update) batch.set(ref, { lockId: s.lockId, ...update }, { merge: true });
    });

    // ── 3. Persist gateway liveness (fleet heartbeat). ──
    const tele = req.body?.gateway as GatewayTelemetryIn | undefined;
    const liveness: Record<string, unknown> = {
      id: gatewayId,
      lastSeen: now,
      lastSeenAt: FieldValue.serverTimestamp(),
      ...(!wake ? { seenCount: seen.length } : {}),
      mqttConnected: tele?.mqttConnected === true,
      serverProfile: tele?.serverProfile === 'firebase' || tele?.serverProfile === 'standalone'
        ? tele.serverProfile : FieldValue.delete(),
      profileKeyId: tele?.serverProfile && !res.locals.meshVia ? res.locals.verifiedKey.keyId : FieldValue.delete(),
      standaloneBase: validServerBase(tele?.standaloneBase) ? tele.standaloneBase : FieldValue.delete(),
    };
    // Merge the gateway's self-reported WiFi status — it's the WiFi client, so only
    // it can measure these. Whitelisted fields only; a partial report updates just
    // what it carries and never clobbers the rest (e.g. `up` survives an rssi-only
    // poll). The MAC here is the gateway's own uplink, not a BLE peer's.
    if (tele && typeof tele === 'object') {
      if (tele.meshMode === 'wifi' || tele.meshMode === 'mesh_wifi' || tele.meshMode === 'mesh_only') {
        liveness.meshMode = res.locals.meshVia ? 'mesh_only' : tele.meshMode === 'mesh_wifi' ? 'mesh_wifi' : 'wifi';
        liveness.meshVia = res.locals.meshVia || FieldValue.delete();
        liveness.meshFailover = tele.meshFailover === true;
        // A handshake can change relay after the satellite serialized its
        // heartbeat. Attribute the path to the verified forwarder only.
        if (res.locals.meshVia && Array.isArray(tele.meshPaths)) {
          const paired = gwSnap.get('meshLinkParents') ?? [gwSnap.get('meshLinkParent')];
          const seen = new Set<string>();
          const paths = tele.meshPaths.slice(0, 3).flatMap((p) => {
            if (!p || typeof p.id !== 'string' || seen.has(p.id) || !Array.isArray(paired) || !paired.includes(p.id) ||
                !Number.isInteger(p.channel) || p.channel < 1 || p.channel > 13) return [];
            seen.add(p.id);
            return [{ id: p.id, channel: p.channel,
              ...(p.id === res.locals.meshVia ? { reachable: true } :
                typeof p.reachable === 'boolean' ? { reachable: p.reachable } : {}),
              ...(typeof p.rssi === 'number' && p.rssi >= -127 && p.rssi < 0 ? { rssi: p.rssi } : {}) }];
          });
          liveness.meshPaths = paths;
          const active = paths.find((p) => p.id === res.locals.meshVia);
          if (active) {
            tele.meshChannel = active.channel;
            tele.rssi = active.rssi ?? 0;
          }
        } else liveness.meshPaths = FieldValue.delete();
        if (typeof tele.meshChannel === 'number' && Number.isInteger(tele.meshChannel) &&
            tele.meshChannel >= 1 && tele.meshChannel <= 13) liveness.meshChannel = tele.meshChannel;
      }
      if (typeof tele.rssi === 'number') liveness.rssi = tele.rssi;
      if (typeof tele.ssid === 'string') liveness.ssid = tele.ssid;
      // A legacy WiFi report may carry an SSID without identifying its current AP.
      // Clear a previous BSSID in that case, or whenever the gateway is relayed.
      if (res.locals.meshVia || typeof tele.ssid === 'string' || typeof tele.bssid === 'string') {
        const bssid = normalizeMac(tele.bssid);
        liveness.bssid =
          !res.locals.meshVia && bssid?.length === 17 && bssid !== '00:00:00:00:00:00'
            ? bssid
            : FieldValue.delete();
      }
      if (typeof tele.ip === 'string') liveness.ip = tele.ip;
      if (typeof tele.fw === 'string') liveness.fw = tele.fw;
      if (typeof tele.board === 'string') liveness.board = tele.board;
      if (typeof tele.uptime === 'string') liveness.up = tele.uptime;
      for (const key of ['heap', 'heapBlock', 'heapMin', 'resetReason'] as const) {
        const value = tele[key];
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
          liveness[key] = value;
        }
      }
      // '' = DHCP; otherwise the address the gateway pinned itself to (admin-set or
      // learned from its first DHCP lease under staticAfterFirstIp).
      if (typeof tele.staticIp === 'string') liveness.staticIp = tele.staticIp;
      const mac = normalizeMac(tele.mac);
      if (mac) liveness.mac = mac;
      // The gateway flashed `otaFailed`, it never confirmed (crash/hang/no uplink)
      // and the bootloader rolled back. Record it for the UI and drop the pin if it
      // still points there — otherwise the next OTA check re-serves the same image.
      if (typeof tele.otaFailed === 'string' && tele.otaFailed) {
        liveness.fwFailed = { version: tele.otaFailed, at: now };
        const pinned = gwSnap.get('fwTarget');
        if (pinned === tele.otaFailed) liveness.fwTarget = FieldValue.delete();
        console.warn('gateway rolled back a firmware', { gatewayId, version: tele.otaFailed, pinned });
      }
    }
    // Name a freshly-registered gateway after its id so it isn't blank in the UI.
    // Only on first sight / when unnamed — never clobber an admin-set name.
    // A portal-set name (telemetry `name`) wins over the id, but still never clobbers
    // a name an admin set in the UI.
    if (!gwSnap.exists || !gwSnap.get('name')) {
      liveness.name = typeof tele?.name === 'string' && tele.name.trim() ? tele.name.trim() : gatewayId;
    }
    // Admin-queued ops for the GATEWAY itself (reboot, check_config) — handed out
    // in this poll's response and cleared on delivery (arrayRemove, so an op the
    // admin queues between our read and this write survives for the next poll).
    // At-most-once on purpose: a reboot lost to a crash is just re-clicked.
    if (gwSnap.get('profileRequest.status') === 'switching' && tele?.serverProfile === 'firebase')
      liveness.profileRequest = FieldValue.delete();
    const rawPending = gwSnap.get('pendingOps');
    const gatewayOps = (Array.isArray(rawPending) ? rawPending : []).filter(
      (a): a is GatewayOpAction => (GATEWAY_OP_ACTIONS as readonly string[]).includes(a),
    );
    if (Array.isArray(rawPending) && rawPending.length) {
      liveness.pendingOps = FieldValue.arrayRemove(...rawPending);
    }
    batch.set(gwRef, liveness, { merge: true });
    await batch.commit();

    // ── 4. Claim query (single composite index), most-overdue first. Skipped on
    //        idle polls: the sighted lockState snaps already told us nothing here
    //        is claimable, and an empty query still bills a read. Backstop polls
    //        run it unconditionally to catch a candidate lock that has due work
    //        but dropped out of this poll's sightings. ──
    const leased: ClaimResult[] = [];
    if (claimWorthy || backstopDue) {
      const claimNow = Timestamp.now();
      const qs = await db
        .collection('lockState')
        .where('candidates', 'array-contains', gatewayId)
        .where('status', '==', 'pending')
        .where('availableAt', '<=', claimNow)
        .orderBy('availableAt', 'asc')
        .limit(CONFIG.CLAIM_LIMIT)
        .get();

      // ── 5. Lease each claimed job individually via optimistic concurrency. ──
      // `candidates` is only pruned for THIS gateway when it re-sights the lock
      // below the claim floor (sightingUpdate's arrayRemove branch). A lock that
      // drops out of range entirely — no sighting at all, ever again — never runs
      // that branch, so a gateway can stay listed as a candidate indefinitely and
      // keep re-claiming (and re-failing) a job for a lock it can no longer reach.
      // Guard here: only claim a candidate whose sighting FROM THIS GATEWAY is
      // still fresh (within CANDIDATE_STALE); otherwise drop the candidacy instead
      // of claiming. The sighting itself stays — it records when this gateway
      // last heard the lock, which the UI shows for an hour.
      const staleCutoffMs = claimNow.toMillis() - CONFIG.CANDIDATE_STALE * 1000;
      const staleBatch = db.batch();
      let staleFound = false;
      for (const snap of qs.docs) {
        const seenAt = (snap.data() as LockState).sightings?.[gatewayId]?.at;
        const seenAtMs = seenAt instanceof Timestamp ? seenAt.toMillis() : 0;
        if (seenAtMs < staleCutoffMs) {
          staleBatch.set(snap.ref, { candidates: FieldValue.arrayRemove(gatewayId) }, { merge: true });
          staleFound = true;
          continue;
        }
        const claim = await tryClaim(snap, gatewayId, opsPerJob);
        if (claim) leased.push(claim);
      }
      if (staleFound) await staleBatch.commit();
    }
    // Stamp only after the backstop work actually ran, so a failed poll retries it.
    if (backstopDue) lastBackstopAt.set(gatewayId, now.toMillis());

    // ── 6. Attach each lock's admin credentials so the gateway can drive it without
    //        baking secrets into firmware. The lockId IS the MAC, so no MAC lookup is
    //        needed; we read lockSecrets/{mac} instead. An unadopted lock has no
    //        secret — its (adopt) job carries `creds: null` and the gateway uses the
    //        default AES key to run the initialise/become-admin flow. ──
    const secretSnaps = leased.length
      ? await db.getAll(...leased.map((c) => db.doc(`lockSecrets/${c.lockId}`)))
      : [];
    const secretByMac = new Map<string, LockSecret | undefined>();
    secretSnaps.forEach((snap) =>
      secretByMac.set(snap.id, snap.exists ? (snap.data() as LockSecret) : undefined),
    );

    res.json({
      gatewayId,
      leaseTtlSeconds: CONFIG.LEASE_TTL,
      claimed: leased.length,
      utcOffsetMinutes,
      // Ops for the gateway itself (reboot / check_config), already cleared from
      // the doc above. Absent when none queued; old firmware ignores the field.
      ...(gatewayOps.length ? { gatewayOps } : {}),
      jobs: leased.map((c) => ({
        lockId: c.lockId,
        mac: c.lockId, // a lock's id is its MAC
        attempt: c.attempt,
        utcOffsetMinutes,
        leaseExpiresAt: c.leaseExpiresAt.toDate().toISOString(),
        creds: credsForGateway(secretByMac.get(c.lockId)),
        // Already pending-only, deletes-first, and capped at opsPerJob (tryClaim).
        ops: c.ops.map((op) => ({
          ...op,
          // Future validity endpoints may be on the other side of a DST change.
          ...(op.payload ? { payload: {
            ...op.payload,
            ...(op.payload.validFrom instanceof Timestamp
              ? { validFromOffsetMinutes: timezoneOffsetMinutes(timezone, op.payload.validFrom.toDate()) } : {}),
            ...(op.payload.validTo instanceof Timestamp
              ? { validToOffsetMinutes: timezoneOffsetMinutes(timezone, op.payload.validTo.toDate()) } : {}),
          } } : {}),
        })),
      })),
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /jobs/report — report results after a BLE session
//   Body: { lockId, results: [ { opId, ok, result?, error? }, ... ] }
// ─────────────────────────────────────────────────────────────────────────────
app.post(
  '/jobs/report',
  h(async (req, res) => {
    const { gatewayId } = authenticateGateway(req);
    const lockId: string = req.body?.lockId;
    const results: OpResultIn[] = Array.isArray(req.body?.results) ? req.body.results : [];
    if (!lockId) throw new HttpError(400, 'missing lockId');
    // The gateway never established a BLE link, so NONE of these ops was actually
    // attempted — the failure describes the transport, not the op. Record the error
    // and let the job back off, but don't spend the ops' attempt budget: a lock that
    // is out of range or asleep during OP_MAX_ATTEMPTS claim windows used to have
    // every one of its ops parked permanently, which is a stuck revocation on a door.
    const unreachable = req.body?.unreachable === true;

    const stateRef = db.doc(`lockState/${lockId}`);
    const attemptLogRef = stateRef.collection('attempts').doc();

    const outcome = await db.runTransaction(async (t) => {
      const snap = await t.get(stateRef);
      if (!snap.exists) throw new HttpError(404, `no lockState for ${lockId}`);
      const state = snap.data() as LockState;
      // Only the gateway currently holding the lease may report results for this
      // lock. Without this, any key holder could POST a report for any lockId and
      // forge an outcome — e.g. an `adopt` success that writes attacker-controlled
      // secrets into lockSecrets/{mac}, or bogus credential confirmations. The
      // first (legitimate) report always passes: tryClaim set lockedBy to this
      // gateway, and the lease is only released as part of a successful report.
      // A duplicate/stale report (lease already released or stolen) is rejected.
      if (state.lockedBy !== gatewayId) {
        throw new HttpError(409, 'not the lease holder');
      }
      const now = Timestamp.now();

      const ops: Op[] = (state.ops ?? []).map((o) => ({ ...o }));
      const byId = new Map(ops.map((o) => [o.opId, o] as const));
      const actualUpdates: Record<string, unknown> = {};
      const logged: Array<Record<string, unknown>> = [];
      // Set when an adopt op succeeds with a valid credential block; applied to
      // lockSecrets/{mac} + locks/{mac} after the loop (writes follow the read).
      let adoptSecret: LockSecret | null = null;
      // Set when a read_battery op succeeds; written onto locks/{mac}.battery below.
      let batteryLevel: number | null = null;
      let refreshedFeatures: string | null = null;
      // Set when a list_ic_cards op succeeds; written onto locks/{mac}.icCards below.
      let icCards: string[] | null = null;
      // Set when a read_passage_mode op succeeds; written onto locks/{mac}.passageActual below.
      let passageActual: Omit<PassageActual, 'at'> | null = null;
      // Set when a list_passcodes op succeeds; written onto locks/{mac}.pinCodes below.
      let pinCodes: Array<{ code: string; type: number }> | null = null;
      // Set when a read_access_logs op succeeds (possibly []); written into logs/ below.
      let accessRecords: AccessRecordIn[] | null = null;
      // The gateway hit its page cap with unread records still on the lock.
      let moreAccessLogs = false;
      // Accumulated as set_* ops succeed; mirrored onto locks/{mac}.settings below.
      let settingsPatch: Partial<LockSettings> | null = null;
      // Set when a clear_credentials op succeeds: the lock is now empty. Gateways
      // execute and report ops in array order, so per-credential updates from ops
      // that ran AFTER the wipe collect here and the whole map replaces
      // actual.credentials in one write — Firestore rejects an update that sets
      // both `actual.credentials` and `actual.credentials.x`, so the dotted
      // per-cred style can't be mixed with the wipe.
      let clearedCreds: Record<string, ActualCredential> | null = null;
      const setCred = (credId: string, entry: ActualCredential) => {
        if (clearedCreds) clearedCreds[credId] = entry;
        else actualUpdates[`actual.credentials.${credId}`] = entry;
      };

      // opIds that failed on THIS attempt but remain pending — moved to the back
      // of the queue below so a single flaky op can't wedge the ops behind it.
      const failedThisReport = new Set<string>();

      const failOp = (op: Op, error: string, code?: number) => {
        op.lastError = error;
        failedThisReport.add(op.opId);
        if (unreachable) return; // transport failure — not this op's fault, no budget spent
        op.attempts = (op.attempts ?? 0) + 1;
        if (code === 0) {
          // The lock itself replied FAILED (status 0) — a definitive rejection of
          // the command, not a flaky transport. Replaying the identical frame right
          // away can't succeed, so park now instead of burning the remaining
          // attempts. parkedAt makes the park a cooldown: the reconciler retries
          // it once it's older than CONFIG.PARK_RETRY (see reconcile.ts).
          op.state = 'parked';
          op.parkedAt = now;
          console.error('op rejected by lock (status 0) — parked for cooldown', {
            lockId,
            opId: op.opId,
            action: op.action,
            error,
          });
        } else if (op.attempts >= CONFIG.OP_MAX_ATTEMPTS) {
          op.state = 'parked'; // poison op — same cooldown as a status-0 park
          op.parkedAt = now;
        }
      };

      for (const r of results) {
        const op = r?.opId ? byId.get(r.opId) : undefined;
        if (!op) continue; // unknown/stale op — ignore (at-least-once safety)

        if (r.ok && isAdopt(op.action)) {
          // Adoption: the gateway became admin and returned the lock's credentials.
          // Store them server-side; never touch actual.credentials.
          const cr = (r.result ?? {}) as AdoptResultIn;
          if (
            typeof cr.aesKeyHex === 'string' &&
            typeof cr.adminPs === 'number' &&
            typeof cr.unlockKey === 'number'
          ) {
            adoptSecret = {
              aesKeyHex: cr.aesKeyHex,
              adminPs: cr.adminPs,
              unlockKey: cr.unlockKey,
              protocolType: cr.protocolType ?? 5,
              subVersion: cr.subVersion ?? 3,
              scene: cr.scene ?? 1,
              groupId: cr.groupId ?? 1,
              orgId: cr.orgId ?? 1,
              ...(typeof cr.features === 'string' ? { features: cr.features } : {}),
              adoptedBy: gatewayId,
              adoptedAt: now,
            };
            op.state = 'done';
            op.result = r.result ?? null;
            op.lastError = null;
          } else {
            // Gateway reported success but withheld credentials — treat as a failure
            // so the adopt job retries instead of silently "adopting" with nothing.
            failOp(op, 'adopt ok but no credentials returned');
          }
        } else if (r.ok && isUnlock(op.action)) {
          // One-shot remote unlock: the door opened. Nothing to record in actual —
          // an unlock changes neither desired nor actual credential state.
          op.state = 'done';
          op.result = r.result ?? null;
          op.lastError = null;
        } else if (r.ok && op.action === 'read_features') {
          const features = r.result?.features;
          if (typeof features === 'string' && featureValueFrom(features)) {
            refreshedFeatures = features;
            op.state = 'done';
            op.result = r.result ?? null;
            op.lastError = null;
          } else {
            failOp(op, 'capability read returned invalid feature bytes');
          }
        } else if (r.ok && isReadBattery(op.action)) {
          // One-shot battery read: capture the reported percentage; written onto
          // locks/{mac}.battery after the loop. No credential state involved.
          op.state = 'done';
          op.result = r.result ?? null;
          op.lastError = null;
          const b = (r.result as { battery?: unknown } | undefined)?.battery;
          if (typeof b === 'number' && b >= 0 && b <= 100) batteryLevel = Math.round(b);
        } else if (r.ok && isListICCards(op.action)) {
          // One-shot IC-card list read: capture the reported card numbers; written
          // onto locks/{mac}.icCards after the loop. No credential state involved.
          op.state = 'done';
          op.result = r.result ?? null;
          op.lastError = null;
          const cards = (r.result as { cards?: unknown } | undefined)?.cards;
          if (Array.isArray(cards)) icCards = cards.filter((c): c is string => typeof c === 'string');
        } else if (r.ok && isReadPassageMode(op.action)) {
          // Diagnostic read: capture what the lock says it holds, written onto
          // locks/{mac}.passageActual after the loop. No credential state involved.
          op.state = 'done';
          op.result = r.result ?? null;
          op.lastError = null;
          const res = r.result as { passageRaw?: unknown; passage?: unknown } | undefined;
          // `raw` is the point of this op — keep it even when the decode yields
          // nothing, since an empty decode over non-empty bytes is the interesting case.
          passageActual = {
            raw: typeof res?.passageRaw === 'string' ? res.passageRaw : '',
            windows: Array.isArray(res?.passage)
              ? (res.passage as PassageActual['windows'])
              : [],
          };
        } else if (r.ok && isListPasscodes(op.action)) {
          // One-shot passcode list read: capture the reported codes; written onto
          // locks/{mac}.pinCodes after the loop. No credential state involved.
          op.state = 'done';
          op.result = r.result ?? null;
          op.lastError = null;
          // The gateway omits `passcodes` when the lock holds none — a successful
          // read with no key still means "zero codes", so default to [].
          const codes = (r.result as { passcodes?: unknown } | undefined)?.passcodes;
          pinCodes = (Array.isArray(codes) ? codes : []).flatMap((p) => {
            const code = (p as { code?: unknown } | undefined)?.code;
            const type = (p as { type?: unknown } | undefined)?.type;
            if (typeof code !== 'string') return [];
            return [{ code, type: typeof type === 'number' ? type : 0 }];
          });
        } else if (r.ok && isReadAccessLogs(op.action)) {
          // One-shot access-log pull: the lock handed over its unread records.
          // Written into logs/ after the loop. No credential state involved.
          // `more`: the gateway's per-session page cap stopped the walk with unread
          // records still on the lock. This op is done (its records are written
          // below); a FRESH op is queued after the report settles so the walk
          // continues in the next job, until the lock says it's empty.
          const res = r.result as { records?: unknown; more?: unknown } | undefined;
          if (res?.more === true) moreAccessLogs = true;
          op.state = 'done';
          op.lastError = null;
          const recs = res?.records;
          accessRecords = Array.isArray(recs) ? (recs as AccessRecordIn[]) : [];
          op.result = { count: accessRecords.length, ...(moreAccessLogs ? { more: true } : {}) };
        } else if (r.ok && isClearCredentials(op.action)) {
          // One-shot wipe succeeded: every passcode and IC card is off the lock.
          // Supersede per-credential updates from ops that ran before the wipe and
          // start an empty post-wipe map; the post-report reconcile re-emits
          // ensure ops for everything still desired.
          op.state = 'done';
          op.result = r.result ?? null;
          op.lastError = null;
          for (const k of Object.keys(actualUpdates)) {
            if (k.startsWith('actual.credentials.')) delete actualUpdates[k];
          }
          clearedCreds = {};
        } else if (r.ok && isSetting(op.action)) {
          // One-shot lock-setting write succeeded: mirror the applied value onto
          // locks/{mac}.settings (folded in below). No credential state involved.
          op.state = 'done';
          op.result = r.result ?? null;
          op.lastError = null;
          const prev: Partial<LockSettings> = settingsPatch ?? {};
          const patch = settingsPatchFrom(op.action, op.payload?.value);
          // `params` is a map keyed by param id — merge it rather than replacing,
          // so two set_param ops settling in the same report both survive.
          settingsPatch = {
            ...prev,
            ...patch,
            ...(patch.params ? { params: { ...prev.params, ...patch.params } } : {}),
          };
        } else if (r.ok) {
          op.state = 'done';
          op.result = r.result ?? null;
          op.lastError = null;
          const type = credTypeFromAction(op.action);
          if (isRemove(op.action)) {
            setCred(op.credId, {
              status: 'absent',
              type,
              ttlockId: null,
              confirmedBy: gatewayId,
              confirmedAt: now,
            } satisfies ActualCredential);
          } else {
            // Creates MUST remember the value into actual — TTLock deletes by value, so a
            // later remove (incl. orphan cleanup) can only find the credential by it.
            // For passcodes the validity window is remembered too: it's what the lock
            // now enforces (a later desired edit doesn't move it), and it lets the
            // reconciler forget lapsed passcodes instead of emitting removes (see
            // computeOps). Cards are excluded — the gateway writes them with a
            // permanent on-lock window whatever the desired window says.
            // ttlockId carries the lock's MAC (which physical lock confirmed it).
            const ttlockId = r.result?.ttlockId ?? op.ttlockId ?? null;
            setCred(op.credId, {
              status: 'active',
              type,
              ...(op.payload?.value !== undefined ? { value: op.payload.value } : {}),
              ...(type === 'passcode'
                ? { validFrom: op.payload?.validFrom ?? null, validTo: op.payload?.validTo ?? null }
                : {}),
              ttlockId,
              confirmedBy: gatewayId,
              confirmedAt: now,
            } satisfies ActualCredential);
          }
        } else {
          failOp(op, r.error ?? 'unknown error', r.code);
        }
        logged.push({
          opId: op.opId,
          ok: !!r.ok,
          state: op.state,
          attempts: op.attempts,
          error: r.error ?? null,
          code: r.code ?? null,
        });
      }

      // Move ops that failed on this attempt (and are still pending) to the back
      // of the queue. Gateways execute ops in array order, so a flaky op left at
      // the front would be retried first every claim and block the ops behind it
      // (the head-of-line wedge reconcile.ts warns about). Parked and done ops
      // keep their slots — they're filtered out of the pending slice on the next
      // claim anyway — and relative order within each partition is preserved.
      if (failedThisReport.size > 0) {
        const shouldDefer = (o: Op) => o.state === 'pending' && failedThisReport.has(o.opId);
        const tail = ops.filter(shouldDefer);
        if (tail.length > 0 && tail.length < ops.length) {
          const head = ops.filter((o) => !shouldDefer(o));
          ops.splice(0, ops.length, ...head, ...tail);
        }
      }

      // A battery read landed: fold the new level into the lock's discharge
      // history. Read the lock doc now (before any write below — transactions
      // require all reads first) so we can append-and-cap from its current value.
      let batteryHistory: BatteryReading[] | null = null;
      if (batteryLevel != null) {
        const lockSnap = await t.get(db.doc(`locks/${lockId}`));
        const prev = lockSnap.data()?.batteryHistory as BatteryReading[] | undefined;
        batteryHistory = appendReading(prev, batteryLevel, now);
      }

      // An access-log pull landed: fan the records out into logs/ (reads inside
      // happen here, before the job-level writes below) and stamp the lock.
      if (accessRecords != null) {
        const lockSnap = await t.get(db.doc(`locks/${lockId}`));
        const n = await writeAccessRecords(t, lockId, lockSnap.data(), accessRecords);
        t.set(db.doc(`locks/${lockId}`), { accessLogsAt: now, accessLogsLastCount: n }, { merge: true });
      }

      // ── Job-level resolution. ──
      const anyPending = ops.some((o) => o.state === 'pending');
      const anyParked = ops.some((o) => o.state === 'parked');
      const updates: Record<string, unknown> = {
        ops,
        lockedBy: null, // release the lease
        updatedAt: FieldValue.serverTimestamp(),
        ...actualUpdates,
        // A wipe replaces the whole credentials map (with anything re-added after it).
        ...(clearedCreds ? { 'actual.credentials': clearedCreds } : {}),
        // Adoption only succeeds on a factory-reset lock, so nothing we believed was
        // on it survives (matters when a soft-deleted lock is adopted again).
        ...(adoptSecret ? { 'actual.credentials': {} } : {}),
      };

      if (anyPending) {
        // Backoff is computed HERE, at report time — only a known failure extends
        // availableAt. attempt was already bumped at claim.
        updates.status = 'pending';
        // A clean partial batch — the ops-per-job cap sliced this session and
        // every reported op succeeded — is claimable again immediately, with the
        // attempt counter reset: backoff exists for failures, not for a long
        // queue being worked through in capped batches.
        const cleanPartial = results.length > 0 && !unreachable && failedThisReport.size === 0;
        // An op-specific failure must not delay the OTHER pending ops behind it
        // (they were just reordered ahead of the failed ones): while the lock is
        // reachable and untried pending ops remain, the job stays claimable
        // immediately. Backoff only kicks in once every remaining pending op is
        // one that just failed — re-claiming then would only replay the same
        // failures, which is the hot loop backoff exists for.
        const untriedPending =
          !unreachable && ops.some((o) => o.state === 'pending' && !failedThisReport.has(o.opId));
        if (cleanPartial || untriedPending) {
          updates.availableAt = now;
          updates.attempt = 0;
        } else {
          updates.availableAt = inSeconds(jitteredBackoff(state.attempt ?? 1), now);
        }
      } else if (anyParked) {
        // Only parked (poison) ops remain — don't hold the job open.
        updates.status = 'parked';
      } else {
        // All ops done (or nothing to do, e.g. a re-delivered report) → converged.
        updates.status = 'done';
      }

      t.update(stateRef, updates);
      t.set(attemptLogRef, {
        at: FieldValue.serverTimestamp(),
        gatewayId,
        attempt: state.attempt ?? null,
        jobStatusAfter: updates.status,
        ops: logged,
      });

      // Adoption succeeded: persist the lock's admin credentials server-side (the
      // ONLY place they live) and flip the lock to adopted, clearing the request
      // marker so the adopt trigger doesn't re-fire. lockId is the MAC.
      if (adoptSecret) {
        t.set(db.doc(`lockSecrets/${lockId}`), adoptSecret);
        t.set(
          db.doc(`locks/${lockId}`),
          {
            adopted: true,
            adoptedAt: now,
            adoptRequested: FieldValue.delete(),
            deletedAt: FieldValue.delete(), // re-adopting a soft-deleted lock restores it
            featureValue: featureValueFrom(adoptSecret.features),
            ...(featureValueFrom(adoptSecret.features) ? { featuresAt: now } : {}),
          },
          { merge: true },
        );
      }

      if (refreshedFeatures !== null) {
        t.set(
          db.doc(`locks/${lockId}`),
          { featureValue: featureValueFrom(refreshedFeatures), featuresAt: now },
          { merge: true },
        );
        t.set(db.doc(`lockSecrets/${lockId}`), { features: refreshedFeatures }, { merge: true });
      }

      // A battery read succeeded: surface the level on the lock doc so the UI shows
      // it live, and persist the recomputed (append-and-capped) discharge history
      // for the estimated-life prediction. Merge so other lock fields are untouched.
      if (batteryLevel != null) {
        t.set(
          db.doc(`locks/${lockId}`),
          { battery: batteryLevel, batteryAt: now, batteryHistory },
          { merge: true },
        );
      }

      // A card-list read succeeded: surface the card numbers on the lock doc so
      // the UI shows them live. Merge so other lock fields are untouched.
      if (passageActual != null) {
        t.set(
          db.doc(`locks/${lockId}`),
          { passageActual: { ...passageActual, at: now } },
          { merge: true },
        );
      }
      if (icCards != null) {
        t.set(db.doc(`locks/${lockId}`), { icCards, icCardsAt: now }, { merge: true });
      }

      // A passcode-list read succeeded: surface the codes on the lock doc so the
      // UI shows them live. Merge so other lock fields are untouched.
      if (pinCodes != null) {
        t.set(db.doc(`locks/${lockId}`), { pinCodes, pinCodesAt: now }, { merge: true });
      }

      // One or more lock settings were applied: mirror the confirmed values onto
      // locks/{mac}.settings so the UI reflects the lock's real state. Merge so
      // settings not touched this report (and other lock fields) are preserved.
      if (settingsPatch) {
        t.set(db.doc(`locks/${lockId}`), { settings: { ...settingsPatch, updatedAt: now } }, { merge: true });
      }

      return {
        status: updates.status as string,
        ops: ops.map((o) => ({ opId: o.opId, state: o.state, attempts: o.attempts })),
        moreAccessLogs,
      };
    });

    // Self-heal: once the job is settled, recompute the diff to catch any desired
    // changes that arrived mid-session (coalesced) or results that were lost.
    if (outcome.status !== 'pending') {
      await reconcileLock(lockId).catch((e) =>
        console.error('post-report reconcile failed', lockId, e),
      );
    }

    // The lock still holds unread access records: queue the next pull. Coalesces
    // with any pending read_access_logs op, so this can't pile up.
    if (outcome.moreAccessLogs) {
      await queueAccessLogsOp(lockId).catch((e) =>
        console.error('queue follow-up read_access_logs failed', lockId, e),
      );
    }

    res.json({ lockId, ...outcome });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /jobs/renew — extend the lease mid-session (long BLE batches)
//   Body: { lockId }
// ─────────────────────────────────────────────────────────────────────────────
app.post(
  '/jobs/renew',
  h(async (req, res) => {
    const { gatewayId } = authenticateGateway(req);
    const lockId: string = req.body?.lockId;
    if (!lockId) throw new HttpError(400, 'missing lockId');
    const stateRef = db.doc(`lockState/${lockId}`);
    const until = await db.runTransaction(async (t) => {
      const snap = await t.get(stateRef);
      if (!snap.exists) throw new HttpError(404, `no lockState for ${lockId}`);
      const state = snap.data() as LockState;
      if (state.lockedBy !== gatewayId) throw new HttpError(409, 'not the lease holder');
      const expiry = leaseExpiry();
      t.update(stateRef, { availableAt: expiry, updatedAt: FieldValue.serverTimestamp() });
      return expiry;
    });
    res.json({ lockId, leaseExpiresAt: until.toDate().toISOString() });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /gateway-logs — the gateway's serial log, uploaded every ~30s.
//   Body: { lines: ["10:31:07 [scan] 2 TTLock(s) in range", ...] }  (oldest first)
//   Each upload is ONE doc under gateways/{id}/logs, which keeps the write a single
//   append (no read-modify-write of a growing array) and lets the portal stream just
//   the most recent batches. Old batches are pruned by the daily sweep.
//   Auth: x-gateway-id + gateway key (same as /jobs).
// ─────────────────────────────────────────────────────────────────────────────
app.post(
  '/gateway-logs',
  h(async (req, res) => {
    const { gatewayId } = authenticateGateway(req);
    const raw = Array.isArray(req.body?.lines) ? (req.body.lines as unknown[]) : [];
    // Bound what one upload can write: a gateway that has been offline for a while
    // ships its whole backlog, and the doc has a 1MB ceiling.
    const lines = raw
      .filter((l): l is string => typeof l === 'string')
      .slice(-CONFIG.LOG_LINES_PER_BATCH)
      .filter(safeGatewayLogLine)
      .map((l) => l.slice(0, 300));
    if (lines.length === 0) {
      res.json({ gatewayId, stored: 0 });
      return;
    }
    await db.collection(`gateways/${gatewayId}/logs`).add({
      at: FieldValue.serverTimestamp(),
      lines,
    });
    res.json({ gatewayId, stored: lines.length });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /wifi — the WiFi config a gateway uses to choose an uplink.
//   Returns the networks it may join. BSSID filtering is per-network: each entry
//   carries an `ssidMode` and `bssids` list so two networks can share an SSID
//   but use different passwords on different APs. `mode` is:
//     'all'   — join any AP advertising this SSID (bssids empty)
//     'allow' — only join APs whose BSSID is listed (whitelist)
//     'block' — join any AP except those listed (blacklist)
//   Auth: x-gateway-id + gateway key (same as /jobs).
// ─────────────────────────────────────────────────────────────────────────────
app.get(
  '/wifi',
  h(async (req, res) => {
    authenticateGateway(req);
    const netSnap = await db.collection('wifiNetworks').get();

    // Drop incomplete network rows — a gateway can't join an SSID-less entry.
    const networks = netSnap.docs
      .map((d) => {
        const raw = d.get('bssidMode');
        const mode: 'all' | 'allow' | 'block' =
          raw === 'allow' || raw === 'block' ? raw : 'all';
        // Normalise each BSSID to the canonical MAC form so the gateway's
        // scanned-BSSID compare is exact regardless of how it was entered.
        const list = Array.isArray(d.get('bssids')) ? (d.get('bssids') as unknown[]) : [];
        const bssids = [
          ...new Set(
            list
              .map((b) => normalizeMac((b as { mac?: unknown })?.mac))
              .filter((m): m is string => !!m),
          ),
        ];
        return {
          ssid: d.get('ssid'),
          password: d.get('password') ?? '',
          mode,
          bssids: mode === 'all' ? [] : bssids,
        };
      })
      .filter(
        (n): n is { ssid: string; password: string; mode: 'all' | 'allow' | 'block'; bssids: string[] } =>
          typeof n.ssid === 'string' && n.ssid.length > 0,
      );

    res.json({ networks });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /gateway-config — loop-timing knobs (poll + BLE-scan cadence), editable
//   from the admin UI (config/gateway doc) so a fleet-wide cadence change
//   doesn't need a re-flash. Falls back to GATEWAY_CONFIG_DEFAULTS for any
//   field the doc doesn't carry (or if the doc doesn't exist yet).
//   Auth: x-gateway-id + gateway key (same as /wifi).
// ─────────────────────────────────────────────────────────────────────────────
app.get(
  '/gateway-config',
  h(async (req, res) => {
    const { gatewayId } = authenticateGateway(req);
    const [snap, gwSnap] = await db.getAll(db.doc('config/gateway'), db.doc(`gateways/${gatewayId}`));
    const data = snap?.exists ? snap.data() : undefined;
    // Per-device settings (gateways/{id}.settings, edited in the portal). Only the
    // keys the admin actually set are sent — the firmware keeps its flashed
    // config.h default for anything absent.
    const settings = (gwSnap?.get('settings') ?? {}) as Partial<GatewaySettings>;
    // The OTA pin rides along so a gateway sees a new pin within one config refresh
    // (~5 min) instead of its ~6 h OTA window.
    const fwTarget = gwSnap?.get('fwTarget');
    const pollIntervalMs = Number(data?.pollIntervalMs) || GATEWAY_CONFIG_DEFAULTS.POLL_INTERVAL_MS;
    // Per-gateway override beats the fleet-wide config/gateway value.
    const bleTxLog =
      typeof settings.bleTxLog === 'boolean'
        ? settings.bleTxLog
        : typeof data?.bleTxLog === 'boolean'
          ? data.bleTxLog
          : GATEWAY_CONFIG_DEFAULTS.BLE_TX_LOG;
    res.json({
      pollIntervalMs,
      serverProfiles: 1,
      mesh: gwSnap && ['1', '2'].includes(req.header('x-keyper-mesh') ?? '')
        ? await meshConfig(gwSnap, res.locals.verifiedKey.keyId, res.locals.meshVia,
            req.header('x-keyper-mesh') === '2') : undefined,
      mqtt: res.locals.meshVia ? undefined : mqttConfig(res.locals.verifiedKey, gatewayId, gwSnap?.get('mqttApiKeyId')),
      bleTxLog,
      ...(typeof fwTarget === 'string' && fwTarget ? { fwTarget } : {}),
      ...(typeof settings.staticIp === 'string' ? { staticIp: settings.staticIp.trim() } : {}),
      ...(typeof settings.staticAfterFirstIp === 'boolean'
        ? { staticAfterFirstIp: settings.staticAfterFirstIp }
        : {}),
      ...(settings.antenna === 'internal' || settings.antenna === 'external'
        ? { antenna: settings.antenna }
        : {}),
    });
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// GET /firmware — OTA check: is a newer image published for this gateway's board?
//   ?board=<key>&version=<current> → { update, version, md5, size }. The admin
//   publishes images to Cloud Storage + config/firmware (see firmware.ts).
// GET /firmware/binary — stream the published image (auth required; Storage is
//   private). The gateway feeds the body to the ESP32 Update writer and reboots.
//   Auth: x-gateway-id + gateway key (same as /wifi).
// ─────────────────────────────────────────────────────────────────────────────
app.get('/firmware', h(handleFirmwareCheck));
app.get('/firmware/binary', h(handleFirmwareBinary));

// ─────────────────────────────────────────────────────────────────────────────
// GET /codes, GET /cards — the standalone access codes (pins) and cards (MIFARE
//   UIDs) on lock groups, for external systems to fetch and hand out. Filters:
//   ?status=active|upcoming|expired, ?lockId=<id>. Auth: any admin-minted API
//   key (see codes.ts).
// ─────────────────────────────────────────────────────────────────────────────
app.get('/codes', h(listCodes));
app.get('/cards', h(listCards));

// ─────────────────────────────────────────────────────────────────────────────
// POST /mcp — Model Context Protocol server for AI assistants (list locks,
//   unlock, list/create/delete access codes). Stateless streamable HTTP; auth
//   is any admin-minted API key as a Bearer token, or embedded in the URL as
//   /mcp/<key> for clients that can't send headers (claude.ai connectors).
// ─────────────────────────────────────────────────────────────────────────────
app.post(['/mcp', '/mcp/:key'], h(handleMcp));
app.get(['/mcp', '/mcp/:key'], handleMcpGet);

// ─────────────────────────────────────────────────────────────────────────────
// DEV ENDPOINTS (key-gated) — for Postman end-to-end testing without the UI.
// ─────────────────────────────────────────────────────────────────────────────

// GET /dev/state?lockId=... — inspect desired + lockState together.
app.get(
  '/dev/state',
  h(async (req, res) => {
    const lockId = String(req.query.lockId ?? '');
    if (!lockId) throw new HttpError(400, 'missing lockId query param');
    const [lockSnap, stateSnap] = await Promise.all([
      db.doc(`locks/${lockId}`).get(),
      db.doc(`lockState/${lockId}`).get(),
    ]);
    res.json({
      lockId,
      desired: lockSnap.exists ? (lockSnap.data()?.desired ?? null) : null,
      lockState: stateSnap.exists ? stateSnap.data() : null,
    });
  }),
);

// Health check (no auth).
app.get('/healthz', (_req, res) => {
  res.json({ ok: true, service: 'keyper-gateway-api', commit: COMMIT });
});

// Error translator.
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error('unhandled error', err);
  res.status(500).json({ error: 'internal error' });
});
