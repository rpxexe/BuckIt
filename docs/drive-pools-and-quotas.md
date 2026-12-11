# Google Drive Storage Pools, Quotas & Reliability Notes

> **Important Capacity Disclaimer**
>
> Pooling multiple personal or free-tier Google Drive accounts in BuckIt **does not guarantee commercial storage capacity, SLA durability, or uninterrupted availability**. Upstream Google quotas, external Drive edits outside BuckIt, rate limits, abuse/policy actions, or OAuth token revocations can reduce usable capacity at any time without notice. Quota metrics reported by BuckIt are best-effort estimates based on the most recent Drive `about.get` observation minus active BuckIt reservations.

## 1. Multi-Account Storage Pools

Each organization can create one or more `StoragePool` records (`GET/POST /api/v1/orgs/:orgId/pools`), each grouping multiple organization-owned `GOOGLE_DRIVE` connections (`StoragePoolMember`).

- **Tenant isolation:** Composite foreign keys enforce that `StoragePool`, `StoragePoolMember`, `StorageProviderConnection`, and `QuotaReservation` belong to the same `organizationId` (and optional `projectId`). Cross-organization pool references are impossible at both the service and PostgreSQL layers.
- **Account priorities and status:** Each member has an integer `priority` (`1` = highest priority), `weight`, and `status` (`ACTIVE` or `DRAINING`). Setting a member to `DRAINING` prevents new allocations while preserving visibility of existing capacity/reservations.

## 2. Allocation Policies & Concurrency Safety

Pools support three allocation policies (`PoolAllocationPolicy`):

| Policy           | Selection behavior                                                                                                                                                                                                              |
| :--------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `MOST_AVAILABLE` | Picks the eligible `ACTIVE` member with the largest effective estimated free bytes (`quotaTotalBytes - quotaUsedBytes - reservedBytes - minFreeReserveBytes`), breaking ties by lowest `priority` then deterministic member ID. |
| `ROUND_ROBIN`    | Scans eligible members in deterministic creation order starting at `roundRobinCursor` and advances `roundRobinCursor` atomically inside the allocation transaction.                                                             |
| `PRIORITY`       | Picks the eligible member with the lowest `priority` integer (`1` before `2`), breaking ties by largest effective estimated free bytes.                                                                                         |

### Concurrency & Reservations

`POST /api/v1/orgs/:orgId/pools/:poolId/allocate` executes inside a PostgreSQL transaction using `SELECT ... FOR UPDATE` on both the `StoragePool` row and the member `StorageProviderConnection` rows (`packages/providers/src/pool-service.ts`). Simultaneous allocation requests serialize cleanly:

- A `QuotaReservation` row (`ACTIVE`, default TTL 900s) is created and `StorageProviderConnection.reservedBytes` is incremented atomically.
- Released (`POST .../reservations/:reservationId/release`) or expired reservations (`pools-reclaim-expired-reservations` Inngest cron every 5 minutes) atomically decrement `reservedBytes`.

## 3. Quota Confidence & Staleness Model

Every `StorageProviderConnection` records:

- `quotaTotalBytes`, `quotaUsedBytes`, `reservedBytes`
- **`quotaSyncedAt`**: timestamp of the latest successful `about.get` quota observation
- **`quotaConfidence`**: `HIGH | MEDIUM | LOW | STALE | UNKNOWN`
- **`rateLimitedUntil` & `consecutiveFailures`**: cooldown & error tracking

`evaluateQuotaSnapshot` (`packages/providers/src/quota.ts`) derives runtime confidence from observation age (`quotaStaleAfterSeconds`, pool default `3600` seconds, min `60`, max `86400`), connection status (`CONNECTED | DEGRADED | ERROR | DISCONNECTED | PENDING_OAUTH`), and active rate-limit windows:

- **`HIGH`**: Connected, quota known, not rate-limited, and recent observation age ($\le \min(300, \lfloor \text{staleAfter} / 4 \rfloor)$ seconds).
- **`MEDIUM`**: Connected, not rate-limited, age $\le \lfloor \text{staleAfter} / 2 \rfloor$ seconds.
- **`LOW`**: Connection is `DEGRADED`, within an active `rateLimitedUntil` cooldown, or age $> \lfloor \text{staleAfter} / 2 \rfloor$ seconds (still $\le \text{staleAfter}$). Degraded or rate-limited accounts are excluded from new allocations until healthy and outside cooldown.
- **`STALE`**: Observation age exceeds `quotaStaleAfterSeconds`. Stale accounts are **excluded from default allocation** (`allowStaleQuota: false`), and their capacity is separated into `staleObservedBytes` rather than counted toward `estimatedUsableBytes`.
- **`UNKNOWN`**: Disconnected, `PENDING_OAUTH`, `ERROR`, or never synced. Always excluded.

Stale quota is **never presented as guaranteed free capacity** (`isCapacityGuaranteed: false` on every pool summary and allocation response).

## 4. Background Quota Refresh with Inngest

`@buckit/inngest-events` and `apps/worker` (`POST/GET/PUT /api/inngest`) run three Inngest v4 functions (`apps/worker/src/jobs/drive-refresh.ts`):

1. **`providers-gdrive-scheduled-refresh`** (`cron: "*/15 * * * *"`): Queries connected Drive accounts needing refresh and fans out `buckit/provider.gdrive.refresh.requested` events.
2. **`providers-gdrive-refresh-account`** (`concurrency: { limit: 1, key: "event.data.connectionId" }`, `retries: 4`): Refreshes OAuth access tokens if expiring within 5 minutes, calls Google Drive `about.get`, updates quota/confidence/health, and records failure classifications:
   - **Revoked or invalid OAuth / missing encryption config:** throws `NonRetriableError`, stops retrying immediately, and marks connection `ERROR` with `lastErrorCode: "OAUTH_REVOKED"` or `"OAUTH_TOKEN_INVALID"`.
   - **Google Drive HTTP `429` (`RATE_LIMITED`):** persists `rateLimitedUntil` cooldown, marks connection `DEGRADED`, and throws `RetryAfterError` using the provider `Retry-After` duration so Inngest backs off accurately.
   - **Transient `5xx` / network errors:** increments `consecutiveFailures`, transitions to `ERROR` (or `DEGRADED` prior to failure threshold), and throws a standard retryable error.
3. **`pools-reclaim-expired-reservations`** (`cron: "*/5 * * * *"`): Marks expired `ACTIVE` `QuotaReservation` rows as `EXPIRED` and decrements `StorageProviderConnection.reservedBytes` inside a row-locked transaction.

### Operational API Trigger

Organizations can trigger an immediate pool-wide quota refresh via `POST /api/v1/orgs/:orgId/pools/:poolId/refresh`:

- `{ "mode": "async" }` (default when Inngest client is configured): queues per-member `buckit/provider.gdrive.refresh.requested` events and returns `202 Accepted`.
- `{ "mode": "sync" }`: sequentially runs `checkProviderHealth` for active pool members and returns the updated pool snapshot (`200 OK`).
