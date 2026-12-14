# BuckIt Database Migration & Rollback Procedure

BuckIt stores all multi-tenant buckets, object manifests, segment locations, upload state transitions, and envelope-encrypted credentials in PostgreSQL managed by **Prisma 7** ([packages/db/prisma/schema.prisma](file:///d:/projects/buckit/packages/db/prisma/schema.prisma)).

---

## 1. Golden Rules for Production Schema Changes

1. **Zero-downtime Expand-then-Contract**:
   - **Expand phase**: Add new nullable columns, default values, new tables, or concurrent indexes in migration `N`. Deploy updated code that reads both old/new shapes while writing the new shape.
   - **Contract phase**: Only remove deprecated columns or constraints in migration `N+1` *after* zero old application instances remain running.
   - **Never** drop columns, rename live columns, or make destructive `ALTER TABLE ... TYPE` changes while older `s3-gateway` / `management-api` / `worker` replicas are still serving traffic.
2. **Always snapshot before migrating**: Every production migration requires a verified logical `pg_dump` (and confirmed continuous WAL PITR window) immediately prior to execution.
3. **Never run `prisma migrate dev` or `prisma db push` against staging/production** — only `prisma migrate deploy` (forward-only, checksum-verified against `packages/db/prisma/migrations`).

---

## 2. Pre-Migration Checklist & Execution Steps

1. **Confirm clean migration tree locally/CI**:
   ```bash
   pnpm --filter @buckit/db db:validate
   pnpm --filter @buckit/db build
   ```
2. **Take pre-migration PostgreSQL backup**:
   ```bash
   pg_dump --format=custom --no-owner --no-privileges \
     --file="buckit-pre-migrate-$(date -u +%Y%m%dT%H%M%SZ).dump" "$DATABASE_URL"
   sha256sum buckit-pre-migrate-*.dump > buckit-pre-migrate.sha256
   ```
3. **Check pending migrations**:
   ```bash
   pnpm --filter @buckit/db exec prisma migrate status --config prisma7.config.ts
   ```
4. **Apply migrations before rolling app workloads**:
   - Docker Compose: run `migrate` service (`pnpm --filter @buckit/db db:migrate:deploy`).
   - Kubernetes: run [deploy/k8s/migrate-job.yaml](file:///d:/projects/buckit/deploy/k8s/migrate-job.yaml) (`PreSync` Job) and wait for completion before upgrading `management-api`, `s3-gateway`, `worker`, and `dashboard`.
5. **Post-migration smoke check**:
   - Confirm `/readyz` returns `200` on all 4 services.
   - Monitor `OperationalAlert` (`DATABASE_ERROR`) and HTTP `5xx` error rates in `/metrics` for 10 minutes.

---

## 3. Application & Schema Rollback Procedures

### Scenario A: Backward-Compatible Migration (Application Regression)
When migration `N` only added tables/nullable columns/indexes (standard Expand migration) and the new container tag misbehaves:
1. **Do not drop schema changes immediately** — keep migration `N` applied in PostgreSQL.
2. **Roll back application deployments** to image tag `v(N-1)`:
   ```bash
   kubectl -n buckit rollout undo deployment/s3-gateway
   kubectl -n buckit rollout undo deployment/management-api
   kubectl -n buckit rollout undo deployment/worker
   kubectl -n buckit rollout undo deployment/dashboard
   ```
3. Run `POST /api/v1/orgs/:orgId/reconciliation/run` (`scope: "all"`) if any uploads were interrupted during rollout.

### Scenario B: Failed Migration (`prisma migrate deploy` Exited Non-Zero)
1. Inspect `_prisma_migrations` to see which migration failed (`started_at IS NOT NULL AND finished_at IS NULL`):
   ```sql
   SELECT migration_name, started_at, finished_at, rolled_back_at, logs
   FROM _prisma_migrations
   ORDER BY started_at DESC
   LIMIT 5;
   ```
2. If DDL partially applied or failed safely before commit (PostgreSQL executes single-statement or transactional DDL atomically):
   - Fix the root cause (e.g., lock timeout or duplicate object), clean partial DDL if needed, and mark rolled back:
     ```bash
     pnpm --filter @buckit/db exec prisma migrate resolve --rolled-back "<migration_name>" --config prisma7.config.ts
     ```
   - Or if manually verified as applied cleanly:
     ```bash
     pnpm --filter @buckit/db exec prisma migrate resolve --applied "<migration_name>" --config prisma7.config.ts
     ```

### Scenario C: Data Corruption or Destructive Schema Regression
Follow [backup-and-restore.md](file:///d:/projects/buckit/docs/backup-and-restore.md):
1. Quiesce writes (`kubectl -n buckit scale deployment s3-gateway management-api worker --replicas=0`).
2. Restore pre-migration archive (`pg_restore`) or Cloud PITR target timestamp prior to the migration.
3. Roll back workloads to `v(N-1)` matching the restored schema version.
4. Scale `worker` up first and run `runFullReconciliation` before re-opening `s3-gateway` traffic.

---

## 4. Verified Rehearsal Evidence
An automated rehearsal harness ([scripts/rehearse-backup-restore.mts](file:///d:/projects/buckit/scripts/rehearse-backup-restore.mts)) validates from-scratch deployment of all 10 migrations, KMS credential encryption, custom `pg_dump`, full DB drop, `pg_restore`, zero-pending `prisma migrate deploy` check, secret decryption verification, and crash-state reconciliation on live PostgreSQL 16.
