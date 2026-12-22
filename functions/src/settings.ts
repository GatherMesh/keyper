import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import type { DocumentReference } from 'firebase-admin/firestore';
import { db } from './config.js';
import {
  type LockState,
  type Op,
  type OpAction,
  SETTINGS_CRED_ID,
  isSetting,
} from './types.js';

// ─────────────────────────────────────────────────────────────────────────────
// Lock settings.
//
// The admin UI changes a lock behaviour toggle (auto-lock, passage mode, sound,
// privacy lock, reset button) by dropping a request doc at
// locks/{mac}/settingsRequests/{reqId} — the same can't-write-lockState pattern as
// opCancels. Each request names a `set_*` action and the desired `value`; this
// trigger turns it into a one-shot op on lockState/{mac} carrying that value. A
// nearby gateway claims it, runs the matching TTLock command, and reports the
// outcome — at which point /jobs/report mirrors the applied value onto
// locks/{mac}.settings (see api.ts).
//
// Same coexistence model as unlock/battery: the op is APPENDED to whatever job is
// already on lockState (the reconciler preserves a pending one-shot op across
// re-diffs). The opId is the action itself, so a fresh request for the same
// setting REPLACES an unclaimed pending one — the latest value wins. lockId == MAC
// throughout.
// ─────────────────────────────────────────────────────────────────────────────

interface SettingsRequest {
  action?: string;
  value?: string;
  requestedBy?: string | null;
}

/**
 * The op id a setting occupies. One op per setting, so a new request supersedes
 * the pending one. `set_param` is the exception: it's a bus, not a single knob,
 * so it scopes by param id — otherwise setting the advertising interval would
 * silently drop a still-pending write to a different parameter.
 */
function settingOpId(action: OpAction, value: string): string {
  if (action !== 'set_param') return action;
  const colon = value.indexOf(':');
  return colon > 0 ? `${action}:${value.slice(0, colon)}` : action;
}

function settingOp(mac: string, action: OpAction, value: string): Op {
  return {
    opId: settingOpId(action, value),
    credId: SETTINGS_CRED_ID,
    action,
    payload: { value },
    ttlockId: mac,
    state: 'pending',
    attempts: 0,
    lastError: null,
    result: null,
  };
}

/** Queue (or supersede) a one-shot setting op on lockState/{mac}. */
async function queueSettingOp(mac: string, action: OpAction, value: string): Promise<void> {
  const stateRef = db.doc(`lockState/${mac}`);
  await db.runTransaction(async (t) => {
    const snap = await t.get(stateRef);
    const state = snap.data() as LockState | undefined;
    const existing = state?.ops ?? [];

    // Carry other still-pending ops (a credential job, an unlock) so we don't drop
    // them; drop any pending op for THIS same setting (its value is now stale) and
    // any settled op.
    const opId = settingOpId(action, value);
    const ops: Op[] = [
      ...existing.filter((o) => o.state !== 'done' && o.opId !== opId),
      settingOp(mac, action, value),
    ];

    // Ride along on a mid-flight job (keep its lease) or open a fresh claimable one.
    const touched = (state?.attempt ?? 0) > 0 || state?.lockedBy != null;
    const inFlight = state?.status === 'pending' && touched;

    if (inFlight) {
      t.set(stateRef, { lockId: mac, ops, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    } else {
      t.set(
        stateRef,
        {
          lockId: mac,
          status: 'pending',
          availableAt: Timestamp.now(), // claimable immediately
          attempt: 0,
          lockedBy: null,
          ops,
          alertState: state?.alertState ?? 'ok',
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
    }
  });
}

/** Settings requests also carry read_features; its value identifies the refresh attempt. */
export async function handleSettingsRequest(
  mac: string,
  reqRef: DocumentReference,
  req: SettingsRequest | undefined,
): Promise<void> {
  const action = req?.action;
  const value = req?.value;
  if (
    !action ||
    (!isSetting(action as OpAction) && action !== 'read_features') ||
    typeof value !== 'string'
  ) {
    await reqRef.set(
      { processedAt: FieldValue.serverTimestamp(), error: 'invalid action/value' },
      { merge: true },
    );
    return;
  }

  // Only an adopted lock holds the admin creds needed to drive a setting change.
  const lockSnap = await db.doc(`locks/${mac}`).get();
  if (!lockSnap.exists || lockSnap.get('adopted') === false || lockSnap.get('static') === true) {
    await reqRef.set(
      { processedAt: FieldValue.serverTimestamp(), error: 'lock not adopted' },
      { merge: true },
    );
    return;
  }

  await queueSettingOp(mac, action as OpAction, value);
  await reqRef.set(
    { processedAt: FieldValue.serverTimestamp(), resolved: true },
    { merge: true },
  );
  console.info(`[settings] queued ${action}=${value} for ${mac}`);
}
