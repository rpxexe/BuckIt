# BuckIt

Multi-tenant S3-compatible storage SaaS monorepo.

> **Current status:** Phase 14 (Controlled Production Launch Readiness: multi-client S3 certification across AWS SDK JS v3, Boto3, AWS CLI, and `rclone v1.76.1`, concurrent stream/backpressure load testing, live PostgreSQL backup/restore & crash reconciliation rehearsal, Docker & Kubernetes manifests, security review, migration/rollback procedures, and public compatibility matrix).

## Architecture & Workspace Layout

```text
buckit/
├── apps/
│   ├── dashboard/        # Control plane web UI (Next.js App Router, default port 3000)
│   ├── management-api/   # Control plane API & auth/provider endpoints (Fastify, default port 3001)
│   ├── s3-gateway/       # Dedicated S3 streaming HTTP gateway (node:http, default port 3002)
│   └── worker/           # Background job worker HTTP server (node:http, default port 3003)
├── packages/
│   ├── config/           # Shared strict TypeScript and ESLint flat configs
│   ├── crypto/           # KMS-ready envelope encryption (AES-256-GCM + HKDF), key rotation, PKCE
│   ├── env/              # Zod environment schema validation with secret-safe errors
│   ├── logger/           # Structured Pino JSON logger with secret redaction & request IDs
│   ├── db/               # PostgreSQL pool, Prisma 7 client/migrations, system roles & seed
│   ├── health/           # Shared /healthz, /readyz, optional Redis probe, and HTTP server helpers
│   ├── identity/         # better-auth integration, repositories, RBAC, S3 access keys & audits
│   ├── inngest-events/   # Typed Inngest event definitions and client factory
│   ├── providers/        # Storage provider contract, Drive pools/quotas, OAuth & health checks
│   ├── s3-protocol/      # AWS SigV4 verifier, S3 XML serializers, error responses & path-style router
│   └── storage/          # Buckets, objects, placement policies, reservations, upload state & idempotency
├── docs/
│   ├── auth-and-tenancy.md
│   ├── drive-pools-and-quotas.md
│   ├── backup-and-restore.md
│   ├── environment-and-deployment.md
│   ├── incident-runbooks.md
│   ├── key-management.md
│   ├── migration-and-rollback.md
│   ├── placement-and-upload-state-machine.md
│   ├── production-launch-readiness.md
│   ├── provider-compatibility.md
│   ├── s3-compatibility-matrix.json
│   ├── s3-compatibility-matrix.md
│   ├── s3-gateway-protocol.md
│   └── security-review.md
├── deploy/
│   ├── docker/                 # Multi-stage Dockerfiles for services and dashboard
│   ├── k8s/                    # Kubernetes manifests (Deployments, Job, PDB, HPA, Ingress, NetworkPolicy)
│   └── docker-compose.prod.yml # Production Docker Compose stack
└── docker-compose.yml    # Local PostgreSQL 16 and optional Redis 7
```

## Prerequisites (Windows)

- **Node.js** `>= 24.0.0` (`node -v`)
- **pnpm** `>= 10.0.0` (`pnpm -v`)
- **Kiri** or **Docker Desktop** (for local PostgreSQL 16 and Redis 7)

## Windows Setup (PowerShell)

Run all commands in Windows PowerShell from the repository root (`c:\Rishabh\buckit`):

### 1. Install workspace dependencies

```powershell
pnpm install
```

### 2. Create local environment file and generate secrets

```powershell
Copy-Item .env.example .env
```

Generate a cryptographically random 64-character hex `AUTH_SECRET` and a 32-byte `CREDENTIALS_ENCRYPTION_KEYS` entry (`k1:<hex>`), and replace the placeholders in `.env`:

```powershell
node -e "const c=require('node:crypto'); console.log('AUTH_SECRET=' + c.randomBytes(32).toString('hex')); console.log('CREDENTIALS_ENCRYPTION_KEYS=k1:' + c.randomBytes(32).toString('hex'));"
```

### 3. Start PostgreSQL and Redis via Kiri (or Docker Compose)

BuckIt defaults to host ports `5433` (PostgreSQL) and `6380` (Redis) so it does not collide with any existing central services on `5432`/`6379`.

Start PostgreSQL and Redis using Kiri:

```powershell
kiri compose --profile redis up -d
```

Or PostgreSQL only:

```powershell
kiri compose up -d postgres
```

(Replace `kiri compose` with `docker compose` if not using Kiri directly; `.env.example` already configures `DATABASE_URL=postgresql://buckit:buckit_dev_password@localhost:5433/buckit` and `REDIS_URL=redis://localhost:6380`.)

### 4. Build, run Prisma migrations, and seed local development data

Load `.env` into your PowerShell session:

```powershell
Get-Content .env | ForEach-Object {
  if ($_ -match '^\s*([^#][^=]+)=(.*)$') {
    [System.Environment]::SetEnvironmentVariable($matches[1].Trim(), $matches[2].Trim(), "Process")
  }
}
```

Build workspace packages, deploy migrations, and run the idempotent seed script:

```powershell
pnpm build
pnpm --filter @buckit/db db:migrate:deploy
pnpm --filter @buckit/db db:seed
```

Local dev seed accounts (default password `BuckItDev!1234`, override with `SEED_DEV_PASSWORD`):

- `owner@acme.buckit.local` (`OWNER` of `acme-storage`)
- `admin@acme.buckit.local` (`ADMIN` of `acme-storage`)
- `member@acme.buckit.local` (`MEMBER` of `acme-storage`)
- `readonly@acme.buckit.local` (`READONLY` of `acme-storage`)
- `owner@globex.buckit.local` (`OWNER` of `globex-media`)

### 5. Run quality gates

```powershell
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
```

To also run the live PostgreSQL + `better-auth` integration suite in `@buckit/management-api`, set `TEST_DATABASE_URL` pointing to a migrated test database:

```powershell
$env:TEST_DATABASE_URL = $env:DATABASE_URL
pnpm --filter @buckit/management-api test
```

## Running Services Locally (PowerShell)

Start all apps concurrently via Turborepo (with `.env` loaded in your shell):

```powershell
pnpm dev
```

Or run `management-api` alone on port `3001`:

```powershell
$env:PORT = "3001"
pnpm --filter @buckit/management-api dev
```

## Health, Readiness & Auth Endpoints

Every service exposes:

- `GET /healthz` — process liveness (`200 OK`)
- `GET /readyz` — PostgreSQL (and optional Redis if `REDIS_URL` is non-empty) readiness (`200 OK` or `503 Service Unavailable`)
- `x-request-id` header — echoed when valid (`[a-zA-Z0-9._-]{1,128}`) or generated as a UUIDv4

`management-api` additionally exposes:

- `/api/auth/*` (`better-auth` email/password sign-up, sign-in, sign-out, session)
- `/api/v1/me`, `/api/v1/sessions`, `/api/v1/orgs`, `/api/v1/orgs/:orgId/members`, `/api/v1/orgs/:orgId/projects`, `/api/v1/orgs/:orgId/audit-events`
- `/api/v1/providers/capabilities`, `/api/v1/orgs/:orgId/providers`, `/api/v1/orgs/:orgId/providers/{s3,aws-s3,cloudflare-r2,minio}`, `/api/v1/orgs/:orgId/providers/google-drive/oauth/start`, `/api/v1/orgs/:orgId/providers/google-drive/oauth/callback` (`GET /api/v1/providers/google-drive/oauth/callback`), `/api/v1/orgs/:orgId/providers/:providerId/{health-check,refresh-token,rotate-key}` (`DELETE` to disconnect)
- `/api/v1/orgs/:orgId/pools`, `/api/v1/orgs/:orgId/pools/:poolId`, `/api/v1/orgs/:orgId/pools/:poolId/members`, `/api/v1/orgs/:orgId/pools/:poolId/refresh` (`sync` or `async` via Inngest), `/api/v1/orgs/:orgId/pools/:poolId/allocate`, `/api/v1/orgs/:orgId/pools/:poolId/reservations/:reservationId/release`
- `/api/v1/orgs/:orgId/storage-policies` (pinning, preferred pools, preferred provider groups), `/api/v1/orgs/:orgId/buckets`, `/api/v1/orgs/:orgId/buckets/:bucketId/objects` (cursor pagination), `/api/v1/orgs/:orgId/buckets/:bucketId/object`, `/api/v1/orgs/:orgId/buckets/:bucketId/uploads` (`Idempotency-Key` + `reserve`/`uploading`/`provider-stored`/`commit`/`rollback`/`reconcile`)
- `/api/v1/orgs/:orgId/access-keys` (`GET`, `POST` show-once secret, `GET /:keyId`, `DELETE /:keyId` revoke, `POST /:keyId/rotate-key`)
- `/api/v1/plans`, `/api/v1/billing/adapters`, `/api/v1/orgs/:orgId/plan`, `/api/v1/orgs/:orgId/usage`, `/api/v1/orgs/:orgId/usage/events`, `/api/v1/orgs/:orgId/usage/aggregates`, `/api/v1/orgs/:orgId/usage/reconcile`, and platform-admin `/api/v1/admin/plans*` / `/api/v1/admin/orgs/:orgId/plan` (see [docs/billing-and-metering.md](docs/billing-and-metering.md))

`s3-gateway` additionally exposes (path-style SigV4):

- `GET /` (`ListBuckets`), `HEAD /:bucket` (`HeadBucket`), `PUT /:bucket` (`CreateBucket`), `DELETE /:bucket` (`DeleteBucket`), `GET /:bucket?location` (`GetBucketLocation`), `GET /:bucket?list-type=2` (`ListObjectsV2`) / `GET /:bucket` (`ListObjects`)
- `PUT /:bucket/:key` (`PutObject` streaming upload), `GET /:bucket/:key` (`GetObject` streaming + `Range` / `If-Range`), `HEAD /:bucket/:key` (`HeadObject`), `DELETE /:bucket/:key` (`DeleteObject`)
- `POST /:bucket/:key?uploads` (`CreateMultipartUpload`), `PUT /:bucket/:key?uploadId=...&partNumber=...` (`UploadPart`), `GET /:bucket/:key?uploadId=...` (`ListParts`), `POST /:bucket/:key?uploadId=...` (`CompleteMultipartUpload`), `DELETE /:bucket/:key?uploadId=...` (`AbortMultipartUpload`)

`worker` additionally exposes:

- `GET/POST/PUT /api/inngest` — Inngest v4 handler for scheduled Drive quota refresh (`*/15 * * * *`), retryable single-account checks (`RetryAfterError` on HTTP 429, `NonRetriableError` on revoked OAuth), expired reservation cleanup (`*/5 * * * *`), and periodic usage event aggregation (`*/5 * * * *`).

Verify operational endpoints in PowerShell:

```powershell
Invoke-RestMethod http://localhost:3000/healthz
Invoke-RestMethod http://localhost:3001/readyz
Invoke-RestMethod http://localhost:3002/readyz
Invoke-RestMethod http://localhost:3003/readyz
```

## Available Root Scripts

| Script              | Description                                                   |
| :------------------ | :------------------------------------------------------------ |
| `pnpm dev`          | Run all app dev servers via Turborepo                         |
| `pnpm build`        | Build all packages and apps                                   |
| `pnpm lint`         | Run ESLint across all workspaces                              |
| `pnpm typecheck`    | Run TypeScript typechecking (`tsc --noEmit` / `next typegen`) |
| `pnpm test`         | Run Vitest unit tests across workspaces                       |
| `pnpm format`       | Format all files with Prettier                                |
| `pnpm format:check` | Verify formatting without modifying files                     |
