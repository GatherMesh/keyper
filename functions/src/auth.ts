import type { Request, Response, NextFunction } from 'express';
import { Timestamp } from 'firebase-admin/firestore';
import { allowRelay } from './mesh.js';
import { root, db, CONFIG, withOrg } from './config.js';

/** A small typed HTTP error the express layer translates into a status code. */
export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function presentedKey(req: Request): string {
  const auth = req.header('authorization') ?? '';
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7) : '';
  // /mcp/<key>: the key rides in the URL for clients that can't set headers
  // (claude.ai custom connectors without OAuth).
  const inPath = /^\/mcp\/([^/]+)$/.exec(req.path)?.[1] ?? '';
  return (req.header('x-gateway-key') ?? (bearer || decodeURIComponent(inPath))).trim();
}

// Minted keys verified against Firestore, cached per warm instance so the
// steady-state gateway poll doesn't pay one apiKeys read per request. Positive
// results only — an unknown key always re-queries, so there's no lockout from a
// stale miss. Revoking a key takes up to AUTH_CACHE_TTL to bite (per instance).
interface VerifiedKey {
  orgId: string;
  keyId: string;
}
const verifiedKeys = new Map<string, VerifiedKey & { until: number }>();

/**
 * Verify the presented key and resolve the tenant it belongs to. A key is a doc
 * in some org's `apiKeys` subcollection (orgs/{orgId}/apiKeys/*) whose `key`
 * field matches — the org is read straight off the doc's path, which is what
 * binds every gateway / MCP / dev caller to exactly one tenant.
 */
export async function requireKey(req: Request, fresh = false): Promise<VerifiedKey> {
  const key = presentedKey(req);
  if (!key) throw new HttpError(401, 'invalid or missing gateway key');
  const nowMs = Date.now();
  const hit = verifiedKeys.get(key);
  if (!fresh && hit && hit.until > nowMs) return { orgId: hit.orgId, keyId: hit.keyId };
  const snap = await root.collectionGroup('apiKeys').where('key', '==', key).limit(1).get();
  const orgId = snap.docs[0]?.ref.parent.parent?.id;
  if (!orgId) {
    verifiedKeys.delete(key);
    throw new HttpError(401, 'invalid or missing gateway key');
  }
  const keyId = snap.docs[0]!.id;
  if (CONFIG.AUTH_CACHE_TTL > 0) verifiedKeys.set(key, { orgId, keyId, until: nowMs + CONFIG.AUTH_CACHE_TTL * 1000 });
  return { orgId, keyId };
}

/**
 * Express middleware: authenticate the key and run the rest of the request
 * inside that tenant's org context (see config.ts `withOrg`). Unauthenticated
 * routes (healthz, the MCP discovery GET) are listed explicitly.
 */
export function orgContext(req: Request, res: Response, next: NextFunction): void {
  if (req.path === '/healthz' || (req.path.startsWith('/mcp') && req.method === 'GET')) {
    next();
    return;
  }
  requireKey(req).then(
    key => {
      res.locals.verifiedKey = key;
      return withOrg(key.orgId, async () => {
        const via = req.header('x-mesh-relay');
        if (via) {
          const { gatewayId } = authenticateGateway(req);
          if (!(await allowRelay(gatewayId, via, req.path))) throw new HttpError(403, 'mesh link inactive');
          res.locals.meshVia = via;
        }
        if (req.header('x-keyper-probe') !== '1') await markGatewayAlive(req);
        next();
      }).catch(next);
    },
    next,
  );
}

// Any authenticated call proves a gateway is alive — not just /jobs. A gateway
// whose poll is failing (or skipped) still uploads logs and refreshes its config,
// and the fleet view must not show it offline while it does. /jobs keeps stamping
// its own liveness (with telemetry) every poll; this is debounced per instance so
// it adds at most one write a minute per gateway, and never fails the request.
const lastAlive = new Map<string, number>();
function markGatewayAlive(req: Request): Promise<void> {
  const gatewayId = (req.header('x-gateway-id') ?? '').trim();
  const nowMs = Date.now();
  if (!gatewayId || nowMs - (lastAlive.get(gatewayId) ?? 0) < 60_000) return Promise.resolve();
  lastAlive.set(gatewayId, nowMs);
  return db
    .doc(`gateways/${gatewayId}`)
    .set({ lastSeen: Timestamp.now() }, { merge: true })
    .then(
      () => undefined,
      (e) => console.warn('gateway liveness touch failed', gatewayId, e),
    );
}

/**
 * Identify the calling gateway (the key was already verified by `orgContext`).
 */
export function authenticateGateway(req: Request): { gatewayId: string } {
  const gatewayId = (req.header('x-gateway-id') ?? '').trim();
  if (!gatewayId) throw new HttpError(401, 'missing x-gateway-id header');
  return { gatewayId };
}
