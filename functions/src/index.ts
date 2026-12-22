import { wakeCandidates, wakeGateway, wakeGateways } from './mqtt.js';
import { setGlobalOptions } from 'firebase-functions/v2/options';
import { onRequest, onCall, type CallableRequest } from 'firebase-functions/v2/https';
import { onDocumentWritten, onDocumentCreated, onDocumentDeleted } from 'firebase-functions/v2/firestore';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { REGION, root, db, withOrg, allOrgIds, callerOrgId, orgLocalHour } from './config.js';
import { queueServerProfile, pruneServerProfiles } from './server-profile.js';
import { app } from './api.js';
import { reconcileLock } from './reconcile.js';
import { pruneUnadoptedLocks, runUnreachableSweep, runReconcileSweep, pruneGatewayLogs } from './sweep.js';
import { handleAdoptRequest } from './adopt.js';
import { handleUnlockRequest } from './unlock.js';
import { handleBatteryRequest, runDailyBatterySweep } from './battery.js';
import { handleListICCardsRequest } from './cards.js';
import { handleReadPassageModeRequest } from './passageread.js';
import { handleListPasscodesRequest } from './passcodes.js';
import { handleClearCredentialsRequest } from './clear.js';
import { handleAccessLogsRequest, runAccessLogsSweep } from './accesslogs.js';
import { handleCancelRequest } from './cancel.js';
import { handleRetryRequest } from './retry.js';
import { handleSettingsRequest } from './settings.js';
import { vendUnlockCredentials } from './credentials.js';
import { runScheduledPost, handleCodesChange, sendTestPost } from './slack.js';
import { vendFactoryImage } from './firmware.js';
import { deleteOwnAccount } from './account.js';
import { runDstWarnings } from './dst.js';

setGlobalOptions({ region: REGION, maxInstances: 10 });

/**
 * Callables run in the org of the signed-in admin. The caller must be a real
 * (non-anonymous) user with an admins/{uid} profile carrying an `orgId` — the
 * same gate firestore.rules applies — so the anonymous transport session the
 * web app keeps alive can never reach tenant data through a callable.
 */
async function withCallerOrg<T, R>(req: CallableRequest<T>, fn: (req: CallableRequest<T>) => Promise<R>): Promise<R> {
  const orgId = await callerOrgId(req.auth, (req.data as { orgId?: unknown } | undefined)?.orgId);
  return withOrg(orgId, () => fn(req));
}

// ─────────────────────────────────────────────────────────────────────────────
// HTTP API — the gateway contract.
//   POST /jobs            heartbeat + candidacy + claim
//   POST /jobs/report     report results
//   POST /jobs/renew      extend a lease mid-session
//   POST /gateway-logs    the gateway's serial log (shown in the portal)
//   GET  /wifi            networks to join + per-network BSSID filters
//   GET  /codes           (key-gated) standalone access codes for external systems
//   GET  /cards           (key-gated) standalone access cards for external systems
//   GET  /dev/state       (key-gated) inspect desired + lockState
//   GET  /healthz
// ─────────────────────────────────────────────────────────────────────────────
// 120s (vs the 60s default) gives an OTA firmware download (GET /firmware/binary
// streams ~1-2MB) room on a weak gateway uplink; every other route returns fast.
export const api = onRequest({ timeoutSeconds: 120 }, app);
export const setGatewayServer = onCall(req => withCallerOrg(req, queueServerProfile));

// ─────────────────────────────────────────────────────────────────────────────
// Callable (Firebase Auth) — vend a lock's unlock credentials to the signed-in
// phone app so it can open a nearby lock directly over BLE when no gateway is in
// range. Returns the AES + unlock key only (not adminPs); see credentials.ts.
// ─────────────────────────────────────────────────────────────────────────────
export const getUnlockCredentials = onCall((req) => withCallerOrg(req, vendUnlockCredentials));

// ─────────────────────────────────────────────────────────────────────────────
// Reconciler — the only thing that reads both desired and actual. Fires on any
// change to a lock's intent and materialises the diff onto lockState (one job
// per lock; skips locks with a job already in flight).
// ─────────────────────────────────────────────────────────────────────────────
export const reconcileOnLockWrite = onDocumentWritten('orgs/{orgId}/locks/{lockId}', (event) =>
  withOrg(event.params.orgId, async () => {
  const after = event.data?.after?.data()?.desired;
  if (!after) return; // lock deleted, or no intent on this lock — nothing to reconcile
  const before = event.data?.before?.data()?.desired;
  if (before && JSON.stringify(before) === JSON.stringify(after)) return; // desired unchanged
  const r = await reconcileLock(event.params.lockId);
  console.info(`[reconcile] ${event.params.lockId}`, r);
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Adoption — turns an `adoptRequested` marker on an unadopted lock into a
// claimable `adopt` job on lockState (see adopt.ts). The gateway runs the
// become-admin flow; /jobs/report stores the credentials and flips `adopted`.
// ─────────────────────────────────────────────────────────────────────────────
export const adoptOnLockWrite = onDocumentWritten('orgs/{orgId}/locks/{lockId}', (event) =>
  withOrg(event.params.orgId, async () => {
  await handleAdoptRequest(
    event.params.lockId,
    event.data?.before?.data(),
    event.data?.after?.data(),
  );
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Hard delete — the client deletes locks/{id} (see hardDeleteLock); everything it
// can't reach goes here: request subcollections, lockState (+attempts, i.e. all
// ops), the admin secrets and the lock's access logs. A lock still in BLE range
// is simply re-discovered as a fresh unadopted lock on the next sighting.
// ─────────────────────────────────────────────────────────────────────────────
export const purgeOnLockDelete = onDocumentDeleted('orgs/{orgId}/locks/{lockId}', (event) =>
  withOrg(event.params.orgId, async () => {
  const id = event.params.lockId;
  await root.recursiveDelete(db.doc(`locks/${id}`));
  await root.recursiveDelete(db.doc(`lockState/${id}`));
  await db.doc(`lockSecrets/${id}`).delete();
  const logs = await db.collection('logs').where('lockId', '==', id).get();
  const writer = root.bulkWriter();
  logs.forEach((l) => void writer.delete(l.ref));
  await writer.close();
  console.info(`[purge] ${id}: ${logs.size} logs`);
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Remote unlock — turns an `unlockRequested` marker on an adopted lock into a
// claimable one-shot `unlock` op on lockState (see unlock.ts). The gateway runs
// the TTLock unlock op and /jobs/report marks it done (no credential state).
// ─────────────────────────────────────────────────────────────────────────────
export const unlockOnLockWrite = onDocumentWritten('orgs/{orgId}/locks/{lockId}', (event) =>
  withOrg(event.params.orgId, async () => {
  await handleUnlockRequest(
    event.params.lockId,
    event.data?.before?.data(),
    event.data?.after?.data(),
  );
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Battery read — turns a `batteryRequested` marker on an adopted lock into a
// claimable one-shot `read_battery` op on lockState (see battery.ts). The gateway
// samples the battery and /jobs/report writes it onto locks/{mac}.battery.
// ─────────────────────────────────────────────────────────────────────────────
export const batteryOnLockWrite = onDocumentWritten('orgs/{orgId}/locks/{lockId}', (event) =>
  withOrg(event.params.orgId, async () => {
  await handleBatteryRequest(
    event.params.lockId,
    event.data?.before?.data(),
    event.data?.after?.data(),
  );
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// List IC cards — turns a `listCardsRequested` marker on an adopted lock into a
// claimable one-shot `list_ic_cards` op on lockState (see cards.ts). The gateway
// paginates the lock's card list and /jobs/report writes it onto
// locks/{mac}.icCards.
// ─────────────────────────────────────────────────────────────────────────────
export const listICCardsOnLockWrite = onDocumentWritten('orgs/{orgId}/locks/{lockId}', (event) =>
  withOrg(event.params.orgId, async () => {
  await handleListICCardsRequest(
    event.params.lockId,
    event.data?.before?.data(),
    event.data?.after?.data(),
  );
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Read passage mode — turns a `passageReadRequested` marker on an adopted lock
// into a claimable one-shot `read_passage_mode` op on lockState (see
// passageread.ts). The gateway asks the lock what windows it holds and
// /jobs/report writes them onto locks/{mac}.passageActual.
// ─────────────────────────────────────────────────────────────────────────────
export const readPassageModeOnLockWrite = onDocumentWritten(
  'orgs/{orgId}/locks/{lockId}',
  (event) =>
    withOrg(event.params.orgId, async () => {
      await handleReadPassageModeRequest(
        event.params.lockId,
        event.data?.before?.data(),
        event.data?.after?.data(),
      );
    }),
);

// ─────────────────────────────────────────────────────────────────────────────
// List passcodes — turns a `listPasscodesRequested` marker on an adopted lock
// into a claimable one-shot `list_passcodes` op on lockState (see passcodes.ts).
// The gateway paginates the lock's valid-passcode list and /jobs/report writes
// it onto locks/{mac}.pinCodes.
// ─────────────────────────────────────────────────────────────────────────────
export const listPasscodesOnLockWrite = onDocumentWritten('orgs/{orgId}/locks/{lockId}', (event) =>
  withOrg(event.params.orgId, async () => {
  await handleListPasscodesRequest(
    event.params.lockId,
    event.data?.before?.data(),
    event.data?.after?.data(),
  );
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Access logs — turns an `accessLogsRequested` marker on an adopted lock into a
// claimable one-shot `read_access_logs` op (see accesslogs.ts). The gateway pulls
// the lock's unread operation records and /jobs/report writes them into logs/.
// ─────────────────────────────────────────────────────────────────────────────
export const accessLogsOnLockWrite = onDocumentWritten('orgs/{orgId}/locks/{lockId}', (event) =>
  withOrg(event.params.orgId, async () => {
    await handleAccessLogsRequest(
      event.params.lockId,
      event.data?.before?.data(),
      event.data?.after?.data(),
    );
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Clear credentials — turns a `clearCredentialsRequested` marker on an adopted
// lock into a claimable one-shot `clear_credentials` op on lockState (see
// clear.ts). The gateway wipes every passcode + IC card off the lock;
// /jobs/report empties actual.credentials and the post-report reconcile
// re-provisions everything still desired.
// ─────────────────────────────────────────────────────────────────────────────
export const clearCredentialsOnLockWrite = onDocumentWritten('orgs/{orgId}/locks/{lockId}', (event) =>
  withOrg(event.params.orgId, async () => {
  await handleClearCredentialsRequest(
    event.params.lockId,
    event.data?.before?.data(),
    event.data?.after?.data(),
  );
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Manual op cancellation — the admin UI drops a request at
// locks/{mac}/opCancels/{reqId} (it can't write lockState). This trigger forces
// the op to a terminal `cancelled` park, revokes the credential intent that
// spawned it, and reports the failure to the originating user/admin + booking
// (see cancel.ts).
// ─────────────────────────────────────────────────────────────────────────────
export const cancelOpOnRequest = onDocumentCreated(
  'orgs/{orgId}/locks/{lockId}/opCancels/{reqId}',
  (event) => withOrg(event.params.orgId, async () => {
    if (!event.data) return;
    await handleCancelRequest(event.params.lockId, event.data.ref, event.data.data());
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Manual op retry — the undo of the above (and the escape hatch from a parked
// op's cooldown). The admin UI drops a request at locks/{mac}/opRetries/{reqId};
// this trigger resurrects the op (pending, fresh attempt budget), re-asserting
// the intent a cancellation revoked (see retry.ts).
// ─────────────────────────────────────────────────────────────────────────────
export const retryOpOnRequest = onDocumentCreated(
  'orgs/{orgId}/locks/{lockId}/opRetries/{reqId}',
  (event) => withOrg(event.params.orgId, async () => {
    if (!event.data) return;
    await handleRetryRequest(event.params.lockId, event.data.ref, event.data.data());
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Lock settings — the admin UI drops a request at locks/{mac}/settingsRequests/
// {reqId} (it can't write lockState). This trigger turns it into a one-shot
// `set_*` op on lockState carrying the desired value; /jobs/report mirrors the
// applied value onto locks/{mac}.settings (see settings.ts).
// ─────────────────────────────────────────────────────────────────────────────
export const settingsOnRequest = onDocumentCreated(
  'orgs/{orgId}/locks/{lockId}/settingsRequests/{reqId}',
  (event) => withOrg(event.params.orgId, async () => {
    if (!event.data) return;
    await handleSettingsRequest(event.params.lockId, event.data.ref, event.data.data());
  }),
);

// ─────────────────────────────────────────────────────────────────────────────
// Scheduled sweeps — each runs once per tenant, sequentially, in its org context.
// ─────────────────────────────────────────────────────────────────────────────
async function forEachOrg(tag: string, run: () => Promise<unknown>, atLocalHour?: number): Promise<void> {
  // ponytail: sequential over orgs; parallelise if tenant count × sweep time outgrows the schedule.
  for (const orgId of await allOrgIds()) {
    try {
      // Tenants keep their own timezone, so "daily at 08:00 local" is an hourly
      // tick that acts only for orgs whose clock currently reads 08:xx.
      if (atLocalHour !== undefined && (await withOrg(orgId, orgLocalHour)) !== atLocalHour) continue;
      console.info(`[${tag}] ${orgId}`, await withOrg(orgId, run));
    } catch (e) {
      console.error(`[${tag}] ${orgId} failed`, e);
    }
  }
}

// Unreachable-lock sweep — alert on locks not seen within REACH_WINDOW.
// 15 min is plenty of resolution against the 1 h alert threshold, at a third of
// the full-collection scans.
export const unreachableSweep = onSchedule('every 15 minutes', () =>
  forEachOrg('unreachable-sweep', runUnreachableSweep),
);

// Unadopted-lock prune — drop discovered locks not sighted for 5 min so the
// adopt list only shows what's actually in range.
export const unadoptedLockPrune = onSchedule('every 5 minutes', () =>
  forEachOrg('unadopted-prune', pruneUnadoptedLocks),
);

// Periodic reconcile — self-healing re-diff for lost results / crashed sessions.
// This is the safety net, not the primary path (the Firestore-trigger reconciler
// reacts immediately), so a 15 min cadence only delays *recovery from loss*.
export const reconcileSweep = onSchedule('every 15 minutes', () =>
  forEachOrg('reconcile-sweep', runReconcileSweep),
);

// Gateway log retention — drop uploaded log batches past LOG_RETENTION. Hourly (not
// daily): each gateway appends ~2,880 batches a day, so a once-a-day pass with a
// bounded page size would never catch up on a busy fleet.
export const gatewayLogPrune = onSchedule('every 60 minutes', () =>
  forEachOrg('gateway-log-prune', async () => {
    await pruneServerProfiles();
    await pruneGatewayLogs();
  }),
);

// Slack codes post — active access codes to the nominated channel, configured
// at config/slack via Settings → Slack (see slack.ts). The 08:00 (org-local)
// run posts unconditionally in daily mode; in onchange mode it's a changed-only
// catch-up for windows that opened/closed purely with the clock.
export const dailyCodesSlackPost = onSchedule('0 * * * *', () =>
  forEachOrg('codes-slack', runScheduledPost, 8),
);

// In onchange mode, any accessCodes write (create/edit/delete) re-renders the
// active list and posts it if it differs from the last post.
export const codesSlackOnChange = onDocumentWritten('orgs/{orgId}/accessCodes/{codeId}', (event) =>
  withOrg(event.params.orgId, handleCodesChange),
);

// "Send test message" button on the Settings page.
export const slackTestPost = onCall((req) => withCallerOrg(req, sendTestPost));

// "Connect & flash" on the Settings page — the factory image for flashing a gateway
// over USB from the browser. Platform-wide catalog, so no org scoping.
export const firmwareFactoryImage = onCall(vendFactoryImage);

// "Delete my account" on the Settings page. Not org-wrapped: it may remove the
// caller's whole org, and must also work for an account with no org yet.
export const deleteMyAccount = onCall(deleteOwnAccount);

// Daily battery sweep — queue a battery read for every adopted lock at 03:00
// local (off-peak), so fleet battery levels stay current without manual syncs.
export const dailyBatterySweep = onSchedule('0 * * * *', () =>
  forEachOrg('battery-sweep', runDailyBatterySweep),
);

export const daylightSavingWarnings = onSchedule({ schedule: '0 * * * *', timeoutSeconds: 540 }, () =>
  forEachOrg('dst-warning', runDstWarnings),
);

// Access-log sweep — hourly tick; each org pulls every adopted lock's unread
// records once per `config/accessLogs.intervalHours` (0/unset = manual only).
export const accessLogsSweep = onSchedule('0 * * * *', () =>
  forEachOrg('accesslogs-sweep', runAccessLogsSweep),
);

// Only signal committed work. All firmware versions still claim via POST /jobs.
export const mqttWakeOnLockState = onDocumentWritten('orgs/{orgId}/lockState/{lockId}', async event => {
  // The request handler already wakes eligible gateways immediately after
  // commit. Later lease releases and retries still need the regular trigger.
  const request = event.data?.after.get('lastUnlockRequest');
  if (request && !request.isEqual(event.data?.before.get('lastUnlockRequest'))) return;
  const ids = wakeCandidates(event.data?.before.data(), event.data?.after.data(), Date.now());
  await wakeGateways(event.params.orgId, ids);
});

export const mqttWakeOnGateway = onDocumentWritten('orgs/{orgId}/gateways/{gatewayId}', async event => {
  const ops = event.data?.after.get('pendingOps');
  if (Array.isArray(ops) && ops.length &&
      JSON.stringify(ops) !== JSON.stringify(event.data?.before.get('pendingOps'))) {
    if (event.data?.after.get('meshMode') === 'mesh_only') {
      await wakeGateways(event.params.orgId, [event.params.gatewayId]);
    } else if (event.data?.after.get('mqttConnected') === true && event.data.after.get('mqttApiKeyId')) {
      await wakeGateway(event.params.orgId, event.params.gatewayId);
    }
  }
});
