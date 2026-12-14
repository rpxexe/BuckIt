# BuckIt Backup and Restore Guide

This document defines backup, recovery, and verification procedures for BuckIt production deployments (`management-api`, `s3-gateway`, `worker`, PostgreSQL, Redis, KMS key rings, and backing storage providers).

## 1. Stateful vs. Stateless Components

| Component | State Type | Backup Requirement | Notes |
| --- | --- | --- | --- |
| **PostgreSQL** (`buckets`, `objects`, `object_versions`, `object_segments`, `upload_operations`, `storage_reservations`, `reconciliation_dead_letters`, `operational_alerts`, `audit_events`, usage ledger) | **Source of truth** | **Critical** — continuous WAL archiving (PITR) + scheduled logical `pg_dump` | Loss of metadata severs mapping to remote Drive file IDs and S3 object keys. |
| **KMS Master Keys** (`CREDENTIALS_ENCRYPTION_KEYS`, `CREDENTIALS_ACTIVE_KEY_ID`, `AUTH_SECRET`) | **Cryptographic root** | **Critical** — stored in cloud Secrets Manager / HSM with key history preserved | Older key IDs in `CREDENTIALS_ENCRYPTION_KEYS` MUST remain available until all envelopes are rotated. |
| **Redis** (`REDIS_URL`) | **Ephemeral cache / rate limit windows** | Optional / none | Rebuilds automatically after restart; rate-limit windows fail over to per-instance sliding windows during brief outages. |
| **Provider Storage** (AWS S3, Cloudflare R2, MinIO, Google Drive) | **Encrypted/chunked object payload bytes** | Provider-level versioning / cross-region replication recommended | Objects are uniquely keyed per segment/upload (`buckit/{bucketId}/{uploadId}/...`). |

## 2. Recovery Objectives

- **RPO (Metadata Database)**: <= 5 minutes with continuous PostgreSQL WAL archiving (PITR).
- **RTO (Control & Data Plane)**: <= 30 minutes for PostgreSQL restore, secret injection, service boot, and post-restore reconciliation.

## 3. PostgreSQL Backup Procedure

### Logical Snapshot (`pg_dump`)
Run on a read replica or during low write traffic:

```bash
pg_dump \
  --format=custom \
  --no-owner \
  --no-privileges \
  --verbose \
  --file="buckit-prod-$(date -u +%Y%m%dT%H%M%SZ).dump" \
  "$DATABASE_URL"
```

Compute and archive a SHA-256 checksum alongside the encrypted dump artifact:

```bash
sha256sum buckit-prod-*.dump > buckit-prod.sha256
```

### Continuous Point-in-Time Recovery (PITR)
- Enable `wal_level = replica` and continuous `archive_command` (or managed RDS / Cloud SQL / Neon automated PITR snapshots with >= 14 days retention).
- Never store unencrypted database dumps or `DATABASE_URL` credentials in object logs or source control.

## 4. KMS Key Ring Backup & Rotation

1. Add the new 32-byte hex key as a **new key ID** while keeping previous key IDs intact:
   ```env
   CREDENTIALS_ENCRYPTION_KEYS="k2:<64-hex-chars>,k1:<previous-64-hex-chars>"
   CREDENTIALS_ACTIVE_KEY_ID="k2"
   ```
2. Restart `management-api`, `s3-gateway`, and `worker` cleanly so all services decrypt envelopes wrapped with `k1` and encrypt new writes with `k2`.
3. Rotate existing provider connections via `POST /api/v1/orgs/:orgId/providers/:connectionId/rotate-key` (which runs `rotateEnvelopeKey`).
4. Only remove `k1` after confirming zero rows reference `encryption_key_id = 'k1'` across `storage_provider_connections` and `s3_access_keys`.

## 5. Restore Procedure & Post-Restore Reconciliation

1. **Quiesce traffic**: Scale down or put `s3-gateway` and `worker` into maintenance mode before restoring PostgreSQL to prevent split-brain writes.
2. **Provision & restore database**:
   ```bash
   sha256sum -c buckit-prod.sha256
   pg_restore \
     --clean \
     --if-exists \
     --no-owner \
     --no-privileges \
     --dbname="$RESTORE_DATABASE_URL" \
     buckit-prod-*.dump
   ```
3. **Apply schema migrations** (ensuring client parity):
   ```bash
   pnpm --filter @buckit/db db:migrate:deploy
   ```
4. **Verify readiness** on `management-api`, `s3-gateway`, and `worker`:
   - `GET /healthz` -> `200 OK`
   - `GET /readyz` -> `200 OK` (`checks.postgres.status === "ok"`)
5. **Reconcile in-flight uploads & orphan provider artifacts**:
   - Trigger `POST /api/v1/orgs/:orgId/reconciliation/run` (with `{ "scope": "all", "async": false }`) or wait for the 5-minute Inngest `reconciliation-incomplete-operations` cron.
   - Objects that were mid-upload when the backup was taken remain in `UPLOADING` / `COMMITTING` until verified or rolled back; BuckIt **never** marks an object `ACTIVE` unless its complete segment manifest and remote provider writes match.
6. **Reconcile usage metering state**:
   - Run usage reconciliation with repair enabled (`POST /api/v1/orgs/:orgId/metering/reconcile` `{ "repair": true }`) to realign `OrganizationUsageState` against committed manifests.

## 6. Monthly Restore Verification Drill

1. Restore the latest production snapshot into an isolated staging database.
2. Verify row counts on `buckets`, `objects`, `object_segments`, `storage_provider_connections`, and `audit_events`.
3. Boot staging `s3-gateway` with `ALLOW_PRIVATE_PROVIDER_ENDPOINTS=false` and verify read/HEAD checks against sample restored object keys.
4. Document drill latency (`RTO`), backup timestamp delta (`RPO`), and sign-off in internal ops logs.
