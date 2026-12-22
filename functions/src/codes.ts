import type { Request, Response } from 'express';
import { db, orgTz } from './config.js';
import { HttpError } from './auth.js';

// ─────────────────────────────────────────────────────────────────────────────
// GET /codes and GET /cards — list the standalone access credentials (pins and
// RFID cards created on lock groups in the admin UI, independent of bookings)
// for external systems: a booking site that emails guests this month's door
// code, a PMS display, an ops script.
//
// Read-only. Auth is any admin-minted API key (`apiKeys` collection, Bearer or
// x-gateway-key header) — same gate as /dev/state. Each entry carries its locks
// with a per-lock `applied` flag read from the operational state, so a caller
// can tell "should be on this lock" apart from "the lock has confirmed it"
// (gateways push credentials on their next pass, so a fresh one is briefly
// pending everywhere).
//
// Windows are stored — and returned — as venue-local wall-clock strings
// ("YYYY-MM-DDTHH:mm", no zone suffix; null = open-ended). `status` is derived
// against the venue clock (the org's timezone): upcoming → active → expired.
//
// Query params (both endpoints):
//   status=active|upcoming|expired   only entries in that state
//   lockId=<id>                      only entries applied to that lock
// ─────────────────────────────────────────────────────────────────────────────

/** The accessCodes/{id} / accessCards/{id} doc shape (written by the admin app). */
export interface StandaloneDoc {
  name?: string;
  code?: string; // accessCodes only
  uid?: number; // accessCards only
  start?: string | null;
  end?: string | null;
  lockIds?: string[];
  rev?: number;
}

export type EntryStatus = 'active' | 'upcoming' | 'expired';
export const STATUSES: readonly EntryStatus[] = ['active', 'upcoming', 'expired'];

/**
 * Now as a venue-local wall-clock string, comparable lexicographically with the
 * stored window bounds. (sv-SE is the locale that formats as ISO "YYYY-MM-DD HH:mm".)
 */
function venueNow(tz: string): string {
  return new Date()
    .toLocaleString('sv-SE', { timeZone: tz, hour12: false })
    .slice(0, 16)
    .replace(' ', 'T');
}

function statusOf(doc: StandaloneDoc, now: string): EntryStatus {
  if (doc.start && now < doc.start) return 'upcoming';
  if (doc.end && doc.end <= now) return 'expired';
  return 'active';
}

/** Canonical display form of a MIFARE UID: 4 hex bytes, "04:A3:9F:2C". */
function uidToHex(uid: number): string {
  return uid
    .toString(16)
    .toUpperCase()
    .padStart(8, '0')
    .match(/.{2}/g)!
    .join(':');
}

/** What distinguishes the two collections: where docs live, how the credId is
 *  built (to check on-lock confirmation), and which value fields to expose. */
export interface EndpointShape {
  collection: 'accessCodes' | 'accessCards';
  hasValue: (doc: StandaloneDoc) => boolean;
  credIdOf: (id: string, rev: number) => string;
  valueFields: (doc: StandaloneDoc) => Record<string, unknown>;
}

export const CODES: EndpointShape = {
  collection: 'accessCodes',
  hasValue: (d) => typeof d.code === 'string' && d.code.length > 0,
  credIdOf: (id, rev) => `code${id}:r${rev}:pin`,
  valueFields: (d) => ({ code: d.code }),
};

export const CARDS: EndpointShape = {
  collection: 'accessCards',
  hasValue: (d) => typeof d.uid === 'number' && d.uid > 0,
  credIdOf: (id, rev) => `card${id}:r${rev}:ic`,
  valueFields: (d) => ({ uid: d.uid, uidHex: uidToHex(d.uid!) }),
};

/**
 * The listing itself, shared by the REST endpoints below and the MCP tools
 * (see mcp.ts). Returns the response payload; auth is the caller's job.
 */
export async function standaloneEntries(
  shape: EndpointShape,
  statusFilter: EntryStatus | null,
  lockFilter: string | null,
): Promise<Record<string, unknown>> {
  const tz = await orgTz();
  const now = venueNow(tz);
  const snap = await db.collection(shape.collection).get();
  const rows = snap.docs
    .map((d) => ({ id: d.id, doc: d.data() as StandaloneDoc }))
    .filter(({ doc }) => shape.hasValue(doc))
    .filter(({ doc }) => !statusFilter || statusOf(doc, now) === statusFilter)
    .filter(({ doc }) => !lockFilter || (doc.lockIds ?? []).includes(lockFilter));

  // One read per referenced lock (name) + lockState (confirmation), deduped
  // across entries — a batch shares its lock set, so this stays small.
  const lockIds = [...new Set(rows.flatMap(({ doc }) => doc.lockIds ?? []))];
  const refs = lockIds.flatMap((id) => [db.doc(`locks/${id}`), db.doc(`lockState/${id}`)]);
  const snaps = refs.length ? await db.getAll(...refs) : [];
  const nameByLock = new Map<string, string>();
  const staticLocks = new Set<string>();
  const actualByLock = new Map<string, Record<string, { status?: string }>>();
  lockIds.forEach((id, i) => {
    const lockSnap = snaps[i * 2];
    const stateSnap = snaps[i * 2 + 1];
    nameByLock.set(id, (lockSnap?.get('name') as string | undefined) ?? id);
    if (lockSnap?.get('static') === true) staticLocks.add(id);
    actualByLock.set(
      id,
      (stateSnap?.get('actual')?.credentials as Record<string, { status?: string }>) ?? {},
    );
  });

  const entries = rows
    .map(({ id, doc }) => {
      const credId = shape.credIdOf(id, doc.rev ?? 0);
      const locks = (doc.lockIds ?? []).map((lockId) => ({
        id: lockId,
        name: nameByLock.get(lockId) ?? lockId,
        // Confirmed on the physical lock (vs still queued for a gateway pass). A
        // static lock (coded padlock) has nothing to confirm — the code is set on
        // it by hand, so it counts as applied the moment it's recorded.
        applied:
          staticLocks.has(lockId) || actualByLock.get(lockId)?.[credId]?.status === 'active',
      }));
      return {
        id,
        name: doc.name ?? '',
        ...shape.valueFields(doc),
        start: doc.start ?? null,
        end: doc.end ?? null,
        status: statusOf(doc, now),
        locks,
        appliedLocks: locks.filter((l) => l.applied).length,
      };
    })
    // Chronological by window start (open-ended last), matching the admin UI.
    .sort((a, b) => {
      if (a.start && b.start) return a.start.localeCompare(b.start);
      return a.start ? -1 : b.start ? 1 : a.name.localeCompare(b.name);
    });

  return {
    now,
    timezone: tz,
    ...(shape.collection === 'accessCodes' ? { codes: entries } : { cards: entries }),
  };
}

async function listStandalone(req: Request, res: Response, shape: EndpointShape): Promise<void> {
  const statusFilter = req.query.status ? String(req.query.status) : null;
  if (statusFilter && !STATUSES.includes(statusFilter as EntryStatus)) {
    throw new HttpError(400, `status must be one of ${STATUSES.join(', ')}`);
  }
  const lockFilter = req.query.lockId ? String(req.query.lockId) : null;
  res.json(await standaloneEntries(shape, statusFilter as EntryStatus | null, lockFilter));
}

export async function listCodes(req: Request, res: Response): Promise<void> {
  await listStandalone(req, res, CODES);
}

export async function listCards(req: Request, res: Response): Promise<void> {
  await listStandalone(req, res, CARDS);
}
