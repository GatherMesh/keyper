# Keyper — control-plane backend

A desired-state reconciliation system for TTLock BLE smart locks, in the style of a
Kubernetes controller. **Firebase is the control plane** (holds all state, computes diffs,
emits work). **ESP32 gateways are stateless executors**: they fetch a batch of operations,
apply them to locks over BLE, and report results. This package is the Firebase side.

## Mental model

- **desired** (what credentials a lock should have, set by admins) and **actual** (what a
  gateway has confirmed is physically on the lock) are the two durable states.
- The **delta is never stored** — it is recomputed every reconcile (this is what gives
  coalescing for free).
- A **job** is the materialised diff for a single lock. One job per lock at a time. The job
  owns the retry/backoff schedule and is the unit gateways claim.
- The scarce resource is the **BLE link** (one connection per lock). So all thinking happens
  in Firebase; each BLE session drains every pending op for that lock in one connection.
- The fetch→execute→report loop is **at-least-once**. Every op is idempotent and the system
  self-heals via the next reconcile when a result is lost.

## Data model

### `locks/{lockId}` — control-plane owned (intent only, the audit anchor)

```
meta:    { name, model, installedAt }
desired: {
  generation: number,
  credentials: {
    {credId}: { type, value, validFrom, validTo, present }
  }
}
```

> The existing app's lock fields (name, zone, gateway, battery, `mac`, …) live on the same
> document; `desired` is layered on top. Only the control plane writes this document.
> `mac` is the lookup key gateways resolve against — they report MACs, never lockIds.
> A **static** lock (coded padlock, no electronics) is `{ static: true, mac: '' }` with an auto
> id: every provisioning path skips it, so it never carries `desired` or a `lockState`. Codes
> assigned to it live only on the access-code doc; `/codes` and the Slack post report them as
> applied (the combination is set by hand).

### `lockState/{lockId}` — operational (hot; written by gateways via Functions + reconciler)

```
lockId
lastSeen, candidates: [gatewayId], sightings: { gatewayId: { rssi, at } }
actual:  { credentials: { {credId}: { status, type, ttlockId, confirmedBy, confirmedAt } } }
status:  "pending" | "done" | "parked"
availableAt   // unifies lease-expiry AND backoff: claimable when <= now
lockedBy      // observability only; the lease is enforced by optimistic concurrency
attempt
ops: [ { opId, credId, action, payload, ttlockId, state, attempts, lastError, result } ]
alertState:   "ok" | "unreachable"
```

### `lockState/{lockId}/attempts/{attemptId}` — append-only audit log

Every session attempt + per-op outcome (gateway, results, errors, timestamps).

### `gateways/{gatewayId}` — fleet liveness

Stamped on every poll: `{ lastSeen, lastSeenAt, seenCount }`.

## Endpoints (the gateway contract)

Base URL (prod): `https://australia-southeast1-your-project-id.cloudfunctions.net/api`
Auth: `Authorization: Bearer <api-key>` + `X-Gateway-Id: <id>`. Mint a separate API key for each gateway in the admin UI. Store it on the device during setup.

| Method | Path             | Purpose                                                                                                                                                                                                                                                                                                                                                 |
| ------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/jobs`          | Heartbeat + candidacy + claim (single round trip). Body `{ sightings: [{mac, rssi, seenAt?}] }`. Gateways report the **MAC** each lock advertises (the only id they know); the backend resolves `mac → lockId` via `locks.mac` (unknown MACs are dropped). Claimed jobs are returned with their `mac` so the gateway knows which lock to open over BLE. |
| POST   | `/jobs/report`   | Report results. Body `{ lockId, results: [{opId, ok, result?, error?}] }`.                                                                                                                                                                                                                                                                              |
| POST   | `/jobs/renew`    | Extend the lease mid-session. Body `{ lockId }`.                                                                                                                                                                                                                                                                                                        |
| GET    | `/healthz`       | Health check (no auth).                                                                                                                                                                                                                                                                                                                                 |
| POST   | `/dev/seed-demo` | **Key-gated test helper** — create a lock with desired creds + reconcile.                                                                                                                                                                                                                                                                               |
| GET    | `/dev/state`     | **Key-gated test helper** — inspect desired + lockState. `?lockId=`.                                                                                                                                                                                                                                                                                    |

### Background functions

- `reconcileOnLockWrite` — Firestore trigger on `locks/{lockId}`; materialises the diff.
- `reconcileSweep` — scheduled (every 5 min); periodic self-healing re-diff.
- `unreachableSweep` — scheduled (every 5 min); alerts on locks unseen for `REACH_WINDOW`,
  debounced via `alertState`, severity boosted when sitting on pending ops.

## Tunable parameters (`src/config.ts`, seconds)

| Param                      | Default   | Purpose                                       |
| -------------------------- | --------- | --------------------------------------------- |
| `LEASE_TTL`                | 150       | Auto-frees a job if the holding gateway dies. |
| `BASE_BACKOFF`             | 30        | First retry interval.                         |
| `BACKOFF_FACTOR`           | 2         | Exponential growth per attempt.               |
| `MAX_BACKOFF`              | 600       | Cap.                                          |
| `JITTER_MIN`/`JITTER_MAX`  | 0.5 / 1.0 | Full jitter band.                             |
| `OP_MAX_ATTEMPTS`          | 5         | Park a poison op after this many failures.    |
| `REACH_WINDOW`             | 3600      | Candidacy recency + unreachable threshold.    |
| `CLAIM_LIMIT`              | 5         | Jobs claimed per poll.                        |
| `claimRssiFloor` (config/gateway, Gateways page) | -90 | Claim floor, dBm. Weaker sightings are recorded but never claimed. |

## Invariants honoured

1. **Atomic claim** — the claim query only _selects_; the lease write carries a
   `lastUpdateTime` precondition (optimistic concurrency). Losers of the race are skipped.
2. **Lock-granularity lease** — one job per lock; ops never leasable independently.
3. **Idempotent ops** — "already exists" = success; "not found" on delete = success;
   re-delivered reports are safe.
4. **Creates return lock-assigned ids** — committed into `actual` so the credential can be
   deleted later.
5. **Deletes before adds** — op order within a job.
6. **Backoff at report, lease at claim** — `availableAt` is the single field, set in two
   different places for two different reasons.
7. **attempt increments at claim** — backoff escalates even if every gateway dies mid-session.
8. **`locks` written only by the control plane** — gateway churn touches only `lockState`.
9. **Prefer time-bounded credentials** — a failed delete self-heals at `validTo`.

## Config & deploy

### Daylight saving

`orgs/{id}.timezone` is the site IANA timezone (default `Australia/Brisbane`).
`POST /jobs` supplies `utcOffsetMinutes` in the response and each job, plus
`validFromOffsetMinutes` / `validToOffsetMinutes` on dated operation payloads.
Deploy the API and gateway firmware `gw-1.1.18` or newer together.

`daylightSavingWarnings` checks hourly for offset changes three local calendar
days away. From 08:00 on that date, it emails the site's administrator addresses
using `orgs/{id}/config/resend` (`apiKey` and verified `fromAddress`, configured in
Settings). Missing configuration is logged; nothing is sent. Each recipient gets
a separate email. `dstWarnings/{hash}` receipts and Resend idempotency keys prevent
duplicate sends; failed recipients retry on later hourly runs that day.
No emails are sent for zones without an upcoming clock change.

Checks (email delivery is mocked):

```bash
npm --prefix functions run build
node functions/timezone-check.mjs
firebase emulators:exec --project demo-keyper --only firestore "node functions/dst-e2e.mjs"
```

```bash
# Build from the repository root
npm --prefix functions ci
npm --prefix functions run build

# Deploy to your own project (requires the Blaze plan)
firebase deploy --only functions,firestore:indexes --project your-project-id

# Review and deploy the Firestore rules
firebase deploy --only firestore:rules --project your-project-id
```

## Local testing

Run `npm run dev:local` from the repository root for the complete app and emulator
suite. For the backend alone:

```bash
npm --prefix functions run build
firebase emulators:start --only auth,functions,firestore,storage,pubsub --project demo-keyper
```

Then import `postman/Keyper-Gateway-API.postman_collection.json` and the
`Keyper — Local Emulator` environment, and run the collection top to bottom.
