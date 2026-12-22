import type { Request, Response } from 'express';
import { HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { getStorage } from 'firebase-admin/storage';
import { callerOrgId, db, root } from './config.js';
import { authenticateGateway, HttpError } from './auth.js';

// ─────────────────────────────────────────────────────────────────────────────
// OTA firmware distribution for the ESP32 fleet.
//
// A gateway does NOT auto-upgrade to "the latest": the admin pins each gateway to
// a specific version from the frontend (a dropdown), and the gateway converges to
// whatever it's pinned to — up (upgrade) or down (rollback). Two pieces of state:
//
//   • Catalog — a `firmware` collection, one doc per published image, id
//     `${board}__${version}` (see publish-firmware.sh). The frontend lists it to
//     populate the per-board dropdown; the backend reads it to resolve an image:
//       firmware/esp32-wroom__gw-1.1.0 = { board, version, object, md5, size, createdAt }
//         object  Storage path, e.g. "firmware/esp32-wroom/gw-1.1.0.bin"
//         md5     lowercase-hex MD5 of the .bin (the ESP32 Update lib verifies it)
//         size    byte length (Content-Length + Update.begin())
//
//   • Pin — `gateways/{id}.fwTarget`, the version string the admin selected. Absent
//     means "not pinned" → the gateway is left alone (no OTA pushed).
//
// Images bake in config.h secrets (WiFi creds + the gateway API key), so they are
// NOT public: the gateway downloads through the authenticated function, reusing the
// same headers it sends everywhere else, and Storage stays private (storage.rules).
//
//   GET /firmware?board=<key>&version=<current>   → { update, version, md5, size }
//   GET /firmware/binary?board=<key>&version=<v>  → streams that image (auth required)
//
// A catalog doc may also carry `factoryObject`: the full factory image (bootloader
// + partition table + app, flashed at offset 0) for the Settings page's flash-over-
// USB button. The signed-in admin fetches it via the `firmwareFactoryImage` callable.
//
// For a large fleet, swap the binary stream for a short-lived signed URL here.
// ─────────────────────────────────────────────────────────────────────────────

interface FirmwareImage {
  board: string;
  version: string;
  object: string;
  md5: string;
  size: number;
}

/** A catalog image doc id is derived from its board + version (both safe tokens). */
function imageId(board: string, version: string): string {
  return `${board}__${version}`;
}

/** Look up a published image by board + version; null if absent or malformed. */
async function catalogImage(board: string, version: string): Promise<FirmwareImage | null> {
  if (!board || !version) return null;
  const snap = await root.doc(`firmware/${imageId(board, version)}`).get();
  const d = snap.exists ? (snap.data() as Partial<FirmwareImage>) : undefined;
  if (
    !d ||
    typeof d.object !== 'string' ||
    typeof d.md5 !== 'string' ||
    typeof d.size !== 'number'
  ) {
    return null;
  }
  return { board, version, object: d.object, md5: d.md5, size: d.size };
}

/**
 * GET /firmware — should this gateway be running a different image than it is?
 * Reads the gateway's pinned `fwTarget`; returns { update: false } when it's
 * unpinned, already on target, or the pinned version isn't in the catalog.
 */
export async function handleFirmwareCheck(req: Request, res: Response): Promise<void> {
  const { gatewayId } = authenticateGateway(req);
  const board = String(req.query.board ?? '').trim();
  const current = String(req.query.version ?? '').trim();

  const gwSnap = await db.doc(`gateways/${gatewayId}`).get();
  const target = gwSnap.exists ? String(gwSnap.data()?.fwTarget ?? '').trim() : '';
  if (!target || target === current) {
    res.json({ update: false });
    return;
  }
  const image = await catalogImage(board, target);
  if (!image) {
    // Pinned to something not published for this board — don't flash a phantom.
    console.warn('gateway pinned to an uncatalogued firmware', { gatewayId, board, target });
    res.json({ update: false });
    return;
  }
  res.json({ update: true, version: image.version, md5: image.md5, size: image.size });
}

/**
 * GET /firmware/binary — stream a specific catalog image straight from (private)
 * Cloud Storage. The gateway passes the exact version the check handed it, so the
 * bytes always match the advertised md5 even if the admin re-pins mid-download.
 */
export async function handleFirmwareBinary(req: Request, res: Response): Promise<void> {
  authenticateGateway(req);
  const board = String(req.query.board ?? '').trim();
  const version = String(req.query.version ?? '').trim();
  const image = await catalogImage(board, version);
  if (!image) throw new HttpError(404, `no firmware ${board} ${version} in the catalog`);

  const file = getStorage().bucket().file(image.object);
  const [exists] = await file.exists();
  if (!exists) throw new HttpError(404, `firmware object missing: ${image.object}`);

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(image.size));
  // If the client aborts (e.g. the ESP32 drops mid-flash), tear the read stream down.
  const stream = file.createReadStream();
  res.on('close', () => stream.destroy());
  stream.on('error', (err) => {
    console.error('firmware stream error', image.object, err);
    if (!res.headersSent) res.status(500).json({ error: 'firmware read failed' });
    else res.destroy();
  });
  stream.pipe(res);
}

/**
 * Callable `firmwareFactoryImage` — hand a signed-in admin the factory image so the
 * Settings page can flash a gateway over USB (Web Serial). Base64 inside the
 * callable payload: images are ~1.5MB, well under the callable limit, and it keeps
 * Storage private (no signed URLs, no bucket CORS). The catalog is platform-wide,
 * so any org's admin may pull any image.
 */
export async function vendFactoryImage(
  req: CallableRequest<{ board?: unknown; version?: unknown }>,
): Promise<{ base64: string }> {
  await callerOrgId(req.auth);
  const board = String(req.data?.board ?? '').trim();
  const version = String(req.data?.version ?? '').trim();
  const object = board && version
    ? (await root.doc(`firmware/${imageId(board, version)}`).get()).data()?.factoryObject
    : undefined;
  if (typeof object !== 'string') {
    throw new HttpsError('not-found', `no USB image published for ${board} ${version}`);
  }
  const [buf] = await getStorage().bucket().file(object).download();
  return { base64: buf.toString('base64') };
}
