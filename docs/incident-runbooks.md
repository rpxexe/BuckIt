# BuckIt Incident Response Runbooks

This guide provides step-by-step triage and recovery procedures for operational incidents across `management-api`, `s3-gateway`, and `worker`.

## Alert Severity & Categories

| Category | Default Severity | Trigger Source | Escalation / Impact |
| --- | --- | --- | --- |
| `DATABASE_ERROR` | `CRITICAL` | Unhandled DB failure or failed `/readyz` probe | Requests reject with `500`/`503`; no incomplete object commits allowed. |
| `DEAD_LETTER` | `CRITICAL` | Worker or reconciliation job exhausted retries (`PENDING_REVIEW`) | Orphan remote files or failed cleanup need operator review. |
| `OAUTH_REVOKED` | `CRITICAL` | Google Drive `invalid_grant` / `401` during refresh or health check | Connection transitions to `ERROR`; job marks `NonRetriableError`. |
| `PROVIDER_OUTAGE` | `WARNING` / `CRITICAL` | Upstream S3/R2/MinIO/Drive 5xx bursts or request timeouts | Bounded jittered retries run; incomplete uploads roll back or move to DLQ. |
| `QUOTA_DRIFT` | `WARNING` | Hourly metering drift check detects manifest vs ledger mismatch | Reconcile usage state via `/metering/reconcile`. |
| `RATE_LIMIT` | `WARNING` | Tenant exceeded `RATE_LIMIT_MAX_REQUESTS` | Gateway responds `503 SlowDown` (`Retry-After`), API responds `429`. |
| `SSRF_BLOCKED` | `WARNING` | Blocked loopback, RFC1918, CGNAT, metadata, or DNS-rebinding endpoint | Connection/webhook rejected before outbound dial. |

---

## Runbook 1: Database Outage or Pool Exhaustion

### Symptoms
- `GET /readyz` returns `503 Service Unavailable` with `checks.postgres.status: "error"`.
- `s3-gateway` returns `500 InternalError` (redacted; connection credentials never exposed).
- `buckit_management_internal_errors_total` or `buckit_s3_internal_errors_total` spikes.

### Diagnosis
1. Inspect Postgres logs and active connections (`SELECT count(*), state FROM pg_stat_activity GROUP BY state;`).
2. Confirm `DATABASE_POOL_MAX` and `DATABASE_HEALTH_TIMEOUT_MS` across services.
3. Verify whether uploads failing mid-stream wrote segments to remote providers before commit.

### Mitigation & Recovery
1. Restore PostgreSQL availability / failover to standby replica.
2. Confirm `/readyz` returns `200` on all three services.
3. Trigger post-outage reconciliation (`POST /api/v1/orgs/:orgId/reconciliation/run`) to clean up any uploads stuck in `UPLOADING`, `COMMITTING`, or `RECONCILIATION_REQUIRED` and reclaim expired `StorageReservation`s.
4. Verify no object missing a verified segment manifest was marked `ACTIVE`.

---

## Runbook 2: Upstream Provider Outage or Timeouts

### Symptoms
- Elevated `buckit_provider_retries_total` and `TimeoutError` logs on `s3.*` or `gdrive.*`.
- Uploads abort cleanly and purge any already-written segments; if remote deletion also times out, uploads move to `RECONCILIATION_REQUIRED` and create a `ReconciliationDeadLetter` entry (`status: RETRYING`).

### Mitigation & Recovery
1. Check upstream provider status (AWS S3 / Cloudflare R2 / Google Workspace / MinIO cluster).
2. Confirm `PROVIDER_MAX_RETRIES`, `PROVIDER_RETRY_BASE_MS`, `PROVIDER_RETRY_MAX_MS`, and `PROVIDER_REQUEST_TIMEOUT_MS` are tuned so workers back off with jitter without exhausting connection pools.
3. Once provider recovers, `reconciliation-dead-letter-retry` (`*/10 * * * *`) automatically retries `RETRYING` items and marks them `RESOLVED`.
4. For multi-provider pools, mark degraded members disabled temporarily until upstream health stabilizes.

---

## Runbook 3: Google Drive OAuth Revocation (`OAUTH_REVOKED`)

### Symptoms
- `OperationalAlert` created with `category: "OAUTH_REVOKED"`, `severity: "CRITICAL"`.
- `StorageProviderConnection.status` set to `ERROR`; `lastErrorCode` = `OAUTH_REVOKED` or `OAUTH_TOKEN_INVALID`.
- Worker `providers-gdrive-refresh-account` marks the job `NonRetriableError` (preventing retry storms) and logs `provider.auth_error` to `audit_events`.

### Mitigation & Recovery
1. Inspect open alerts: `GET /api/v1/orgs/:orgId/alerts?status=OPEN`.
2. Re-authorize Google Drive OAuth via the dashboard (`Providers -> Reconnect Google Drive`) or `POST /api/v1/orgs/:orgId/providers/google-drive/oauth/start`.
3. Run health check (`POST /api/v1/orgs/:orgId/providers/:id/health-check`) to confirm `CONNECTED` status.
4. Inspect dead-letter queue (`GET /api/v1/orgs/:orgId/reconciliation/dead-letters?status=PENDING_REVIEW`) and replay affected items (`POST .../resolve` `{ "action": "RETRY" }`).
5. Acknowledge/resolve the alert (`POST /api/v1/orgs/:orgId/alerts/:id/acknowledge` `{ "status": "RESOLVED" }`).

---

## Runbook 4: Dead-Letter & Manual-Review Queue Triage

### Symptoms
- `OperationalAlert` with `category: "DEAD_LETTER"`, or Prometheus counter `buckit_dead_letters_total{status="PENDING_REVIEW"}` > 0.

### Triage & Resolution
1. List pending items:
   ```http
   GET /api/v1/orgs/:orgId/reconciliation/dead-letters?status=PENDING_REVIEW
   ```
2. Inspect `operationType`, `targetKey`, `lastErrorCode`, sanitized `lastErrorMessage`, and `payload`.
3. Verify underlying cause (transient provider issue vs permanent deleted bucket/manual remote cleanup):
   - To **retry** automated cleanup/reconciliation:
     ```json
     POST /api/v1/orgs/:orgId/reconciliation/dead-letters/:id/resolve
     { "action": "RETRY", "note": "Upstream MinIO restored" }
     ```
   - After **manual remote deletion** verified in upstream provider console:
     ```json
     POST /api/v1/orgs/:orgId/reconciliation/dead-letters/:id/resolve
     { "action": "MARK_RESOLVED", "note": "Manually deleted orphan segment key from R2 console" }
     ```
   - To **dismiss** a false positive:
     ```json
     POST /api/v1/orgs/:orgId/reconciliation/dead-letters/:id/resolve
     { "action": "DISMISS", "note": "Remote object already expired by bucket policy" }
     ```
4. Confirm every resolution action is captured in `audit_events` (`reconciliation.dead_letter_retried` / `reconciliation.dead_letter_resolved`).

---

## Runbook 5: SSRF Block, Rate-Limit Surge, or Secret Exposure

### SSRF Block (`SSRF_BLOCKED`)
1. Review `OperationalAlert` metadata (`hostname`, `providerType`).
2. Confirm `ALLOW_PRIVATE_PROVIDER_ENDPOINTS` is `false` in production. Only enable it explicitly in isolated local MinIO dev environments.
3. Verify `audit_events` for suspicious actor activity; disable compromised user/key if needed.

### Rate-Limit Surge (`RATE_LIMIT`)
1. Identify offending organization/IP in `s3-gateway` logs (`statusCode: 503`, `SlowDown`) or `management-api` (`429`).
2. Adjust `RATE_LIMIT_MAX_REQUESTS` / `RATE_LIMIT_WINDOW_MS` if legitimate traffic grew, or revoke abused S3 access keys (`DELETE /api/v1/orgs/:orgId/access-keys/:id`).

### Suspected Secret Exposure
1. Immediately revoke exposed `S3AccessKey` (`BKIA...`) and generate a replacement key.
2. Rotate provider credentials or run KMS key rotation (`rotateConnectionKey`).
3. Verify logs using `redactStringSecrets` and `redactObjectSecrets` contain `[REDACTED]` rather than raw secrets.

---

## Runbook 6: Observability & Metrics Checklist

- **Prometheus scrape targets**: `GET /metrics` on `management-api` (`:3001/metrics`), `s3-gateway` (`:3002/metrics`), and `worker` (`:3003/metrics`).
- **Distributed Tracing**: W3C `traceparent` headers propagate across `management-api`, `s3-gateway`, and `worker` HTTP boundaries and correlate with `requestId`, `traceId`, and `spanId` in Pino JSON logs. Optionally configure `OTEL_EXPORTER_OTLP_ENDPOINT` to ship OTLP/HTTP JSON spans to Collector / Jaeger / Tempo.
- **Worker Inngest Schedules**:
  - `reconciliation-incomplete-operations`: every 5m (`*/5 * * * *`)
  - `reconciliation-orphan-cleanup`: every 10m (`*/10 * * * *`)
  - `reconciliation-abandoned-multiparts`: every 15m (`*/15 * * * *`)
  - `reconciliation-dead-letter-retry`: every 10m (`*/10 * * * *`)
  - `reconciliation-quota-drift-check`: hourly (`0 * * * *`)
