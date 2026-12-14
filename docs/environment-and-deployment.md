# BuckIt Environment & Production Deployment Guide

This guide documents every environment variable validated by `@buckit/env` ([packages/env/src/index.ts](file:///d:/projects/buckit/packages/env/src/index.ts)), per-service requirements, secret generation, reverse-proxy streaming requirements, and Docker / Kubernetes deployment workflows.

## 1. Service Matrix & Ports

| Service | Package | Default Port | Health / Observability Endpoints | Purpose |
| --- | --- | :---: | --- | --- |
| `dashboard` | `@buckit/dashboard` | `3000` | `/healthz`, `/readyz` | Next.js App Router control-plane web UI |
| `management-api` | `@buckit/management-api` | `3001` | `/healthz`, `/readyz`, `/metrics` | Control-plane REST API, BetterAuth, OAuth, RBAC, DLQ/alert APIs |
| `s3-gateway` | `@buckit/s3-gateway` | `3002` | `/healthz`, `/readyz`, `/metrics` | Streaming path-style S3 protocol gateway & presigned endpoint |
| `worker` | `@buckit/worker` | `3003` | `/healthz`, `/readyz`, `/metrics` | Inngest reconciliation, Drive quota refresh, lifecycle & usage jobs |

## 2. Environment Variable Reference

### Core Runtime & Networking
| Variable | Services | Default / Constraint | Notes |
| --- | --- | --- | --- |
| `NODE_ENV` | All | `development` (`development \| test \| production`) | Set `production` in deployed environments (`Secure` cookies enabled). |
| `LOG_LEVEL` | All | `info` (`fatal \| error \| warn \| info \| debug \| trace \| silent`) | Structured Pino JSON logs with automatic secret redaction. |
| `HOST` | All | `0.0.0.0` | Bind address for HTTP servers. |
| `PORT` | All | `3000` / `3001` / `3002` / `3003` | Per-service listener port. |
| `TRUST_PROXY` | All | `false` (use `true` behind ingress/ALB/Nginx) | Honors forwarded IP/proto headers when terminated at reverse proxy. |

### Database & Redis
| Variable | Services | Default / Constraint | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | All | **Required** (`postgres://` or `postgresql://`) | Primary PostgreSQL 16+ connection string with TLS (`?sslmode=require`). |
| `DATABASE_POOL_MAX` | All | `10` (`1..100`) | PostgreSQL connection pool size per process. |
| `DATABASE_HEALTH_TIMEOUT_MS` | All | `2000` (`100..30000`) | `/readyz` query timeout. |
| `REDIS_URL` | All (opt) | Optional (`redis://` or `rediss://`) | Enables shared `RedisRateLimiter` across replicas & `/readyz` probe. |
| `REDIS_HEALTH_TIMEOUT_MS` | All | `1500` (`100..30000`) | Redis ping timeout. |

### Authentication & Envelope Encryption
| Variable | Services | Default / Constraint | Notes |
| --- | --- | --- | --- |
| `AUTH_SECRET` | `management-api` | **Required**, `>= 32` chars | BetterAuth signing secret. Generate with 32 random bytes (hex64). |
| `BETTER_AUTH_URL` | `management-api` | `http://localhost:3001` | Public HTTPS origin of `management-api`. |
| `TRUSTED_ORIGINS` | `management-api` | Comma-separated URLs | Allowed CORS/CSRF origins (`dashboard` + `management-api` public URLs). |
| `CREDENTIALS_ENCRYPTION_KEYS` | `management-api`, `worker`, `s3-gateway`* | **Required** (`<keyId>:<hex64\|base64>,...`) | 32-byte AES-256-GCM key ring (*required on `s3-gateway` whenever serving S3 requests). |
| `CREDENTIALS_ACTIVE_KEY_ID` | `management-api`, `worker`, `s3-gateway`* | e.g. `k1` (`[a-zA-Z0-9_-]{1,32}`) | Must match an ID present in `CREDENTIALS_ENCRYPTION_KEYS`. |

### Dashboard & Background Jobs
| Variable | Services | Default / Constraint | Notes |
| --- | --- | --- | --- |
| `MANAGEMENT_API_URL` | `dashboard` | `http://localhost:3001` | Internal or ingress URL used by Next.js server/proxy routes. |
| `NEXT_OUTPUT_STANDALONE` | `dashboard` (build) | unset (`1` in Docker build) | Emits `.next/standalone` bundle for container images. |
| `INNGEST_APP_ID` | `management-api`, `worker` | `buckit` | Logical Inngest app identifier. |
| `INNGEST_EVENT_KEY` | `management-api`, `worker` | Optional locally; required in prod | Event ingestion credential for Inngest Cloud / self-hosted server. |
| `INNGEST_SIGNING_KEY` | `management-api`, `worker` | Optional locally; required in prod | Webhook signature verification key for `/api/inngest`. |
| `INNGEST_BASE_URL` | `management-api`, `worker` | Optional | Custom self-hosted Inngest URL if not using Inngest Cloud. |

### Google Drive OAuth (Optional — needed only for Google Drive providers)
- `GOOGLE_OAUTH_CLIENT_ID`
- `GOOGLE_OAUTH_CLIENT_SECRET`
- `GOOGLE_OAUTH_REDIRECT_URI` (must match `${BETTER_AUTH_URL}/api/v1/providers/google-drive/oauth/callback`)

### S3 Gateway Protocol, Upload Limits & Concurrency
| Variable | Default | Notes |
| --- | --- | --- |
| `S3_REGION` | `us-east-1` | Region validated in SigV4 scope and `GetBucketLocation`. |
| `S3_MAX_CLOCK_SKEW_SECONDS` | `900` | Maximum allowed SigV4 request skew (`1..86400`). |
| `S3_ALLOW_UNSIGNED_PAYLOAD` | `true` | Allows `UNSIGNED-PAYLOAD` (required by presigned URLs & some clients like `rclone`). |
| `S3_ALLOW_STREAMING_PAYLOAD` | `true` | Enables `AWS4-HMAC-SHA256-PAYLOAD` `aws-chunked` streaming signatures. |
| `S3_DRIVE_SEGMENT_SIZE_BYTES` | `16777216` (16 MiB) | Split threshold per Google Drive segment. |
| `S3_PART_SIZE_BYTES` | `8388608` (8 MiB) | Upstream S3 multipart chunk threshold. |
| `S3_MIN_MULTIPART_PART_BYTES` | `5242880` (5 MiB) | Minimum non-trailing part size on `CompleteMultipartUpload`. |
| `S3_MAX_OBJECT_SIZE_BYTES` | `5368709120` (5 GiB) | Per-object upload size ceiling (`400 EntityTooLarge`). |
| `S3_MAX_PART_SIZE_BYTES` | `536870912` (512 MiB) | Per-part upload ceiling (`400 EntityTooLarge`). |
| `S3_MAX_MULTIPART_PARTS` | `10000` | Maximum part number (`1..10000`, `400 InvalidArgument`). |
| `S3_UPLOAD_CONCURRENCY` | `2` (`1..8`) | Bounded concurrent upstream segment writers per stream. |

### Reliability, Security & Observability
| Variable | Default | Notes |
| --- | --- | --- |
| `RATE_LIMIT_ENABLED` | `true` | Enables `RedisRateLimiter` (when `REDIS_URL` set) or in-memory fallback. |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Sliding/fixed rate-limit window duration in milliseconds. |
| `RATE_LIMIT_MAX_REQUESTS` | `1200` | Max requests per org per window (`503 SlowDown` / `429`). |
| `ALLOW_PRIVATE_PROVIDER_ENDPOINTS` | `false` | **MUST remain `false` in production** to enforce SSRF blocks on custom S3 endpoints/webhooks. |
| `PROVIDER_MAX_RETRIES` | `3` | Max attempts for transient 429/5xx/network provider calls. |
| `PROVIDER_RETRY_BASE_MS` / `PROVIDER_RETRY_MAX_MS` | `150` / `5000` | Full-jitter exponential backoff bounds. |
| `PROVIDER_REQUEST_TIMEOUT_MS` | `30000` | Upstream provider API request/abort timeout. |
| `OTEL_SERVICE_NAME` | per-service | Overrides `service.name` in W3C traces / OTLP export. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | HTTP OTLP JSON collector endpoint (sparks `/v1/traces`, `/v1/metrics`). |
| `ALERT_WEBHOOK_URL` | unset | Redacted alert JSON webhook destination (SSRF-validated). |
| `RECONCILIATION_STALE_UPLOAD_TTL_MS` | `900000` (15m) | Age before incomplete uploads enter reconciliation. |
| `RECONCILIATION_ABANDONED_MULTIPART_TTL_MS` | `86400000` (24h) | Age before abandoned multipart uploads abort & purge remote parts. |

## 3. Reverse Proxy & Ingress Requirements (Critical for S3)

When terminating TLS in front of `s3-gateway`:
- **Disable request/response buffering** (`proxy_request_buffering off`, `proxy_buffering off`) so `O(1)` streaming backpressure propagates to clients cleanly without staging multi-GB objects on ingress disk.
- **Disable ingress max body limits** (`proxy-body-size: "0"`) and let `S3_MAX_OBJECT_SIZE_BYTES` enforce exact limits cleanly via XML `EntityTooLarge`.
- **Preserve original `Host` and raw URI paths** without rewriting percent-encoded characters (`%2F`, `%2B`, `%20`) — SigV4 signatures sign both `host` and the canonical encoded URI.

## 4. Production Deployment Workflows

### Docker Compose
1. Populate secrets in `.env` (see `.env.example`; never commit `.env`).
2. Validate compose configuration:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml config
   ```
3. Build & launch migrations first, then services:
   ```bash
   docker compose -f deploy/docker-compose.prod.yml up -d --build
   ```

### Kubernetes (`deploy/k8s/`)
1. Provision secrets in `buckit-secrets` using External Secrets / SealedSecrets (see [configmap-and-secrets.example.yaml](file:///d:/projects/buckit/deploy/k8s/configmap-and-secrets.example.yaml)).
2. Apply namespace, migration PreSync job, Deployments, PDBs, HPAs, Ingress, and NetworkPolicies:
   ```bash
   kubectl apply -k deploy/k8s/
   kubectl -n buckit wait --for=condition=complete job/buckit-db-migrate --timeout=300s
   ```
3. Verify `/readyz` returns HTTP `200` on `s3-gateway`, `management-api`, `worker`, and `dashboard`.
