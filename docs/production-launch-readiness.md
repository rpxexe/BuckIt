# BuckIt Controlled Production Launch Readiness Report (Phase 14)

> **Launch Verdict:** **GO for Controlled Production Launch** (single-region / invite or managed tenant cohort), subject to following the documented deployment, backup/PITR, and non-blocking limitation boundaries below. **BuckIt does not claim universal AWS S3 compatibility.**

---

## 1. Summary of Release Gate Verification

| Gate | Status | Evidence & Test Coverage |
| --- | :---: | --- |
| **AWS SDK for JavaScript v3 (`@aws-sdk/client-s3`)** | PASS | Full advertised surface verified in [phase14-launch.integration.test.ts](file:///d:/projects/buckit/apps/s3-gateway/src/phase14-launch.integration.test.ts), [phase12-s3-surface.integration.test.ts](file:///d:/projects/buckit/apps/s3-gateway/src/phase12-s3-surface.integration.test.ts), and [object-operations.integration.test.ts](file:///d:/projects/buckit/apps/s3-gateway/src/object-operations.integration.test.ts). |
| **Python Boto3 + AWS CLI (`awscli`)** | PASS | Verified via real Python `boto3` and `aws s3` / `aws s3api` in [boto3_cli_compat.py](file:///d:/projects/buckit/apps/s3-gateway/tests/boto3_cli_compat.py) & [boto3-cli-compat.integration.test.ts](file:///d:/projects/buckit/apps/s3-gateway/src/boto3-cli-compat.integration.test.ts). |
| **`rclone v1.76.1`** | PASS | Verified via real `rclone/rclone:latest` container (`lsd`, `mkdir`, `copy` with 0-byte/UTF-8/6 MiB multipart, `ls`, `ls --s3-list-version 1`, `lsjson --hash`, `check --download`, `cat` Range, `copyurl` presigned, `deletefile`, `rmdir`). |
| **Pagination, Errors, ETags, Checksums, Ranges & Multipart** | PASS | `ListObjects` (V1) + `ListObjectsV2` + `ListParts` + `ListObjectVersions` pagination, `InvalidDigest`, `PreconditionFailed` (412), `304`, `416 InvalidRange`, `If-Range`, suffix/open-ended/cross-segment ranges, SHA-256 checksums, composite multipart ETags, and `501 NotImplemented` for deferred ops. |
| **Presigned URL Expiry, Scope & Policies** | PASS | Signature verification, `X-Amz-Expires` expiration (`403 AccessDenied`), tampered path rejection, method binding, project scope, `READONLY` `PUT` denial, and `BucketPolicy` enforcement. |
| **Tenant & RBAC Isolation** | PASS | Cross-org S3 (`s3-gateway`) + HTTP/BetterAuth (`management-api` + real PostgreSQL 16) negative isolation checks verified. |
| **Concurrent Load, Memory & Backpressure** | PASS | Concurrent multi-segment uploads/downloads + slow-consumer `PassThrough` backpressure verified bounded heap growth (`< 128 MiB`), 100% SHA-256 verification, and zero leaked reservations. |
| **Failure Injection & Backup/Restore Rehearsal** | PASS | Partial writes, provider outages/timeouts, OAuth revocation (`NonRetriableError` + `CRITICAL` alert), DB commit outages without secret leaks, and live `pg_dump` -> drop DB -> `pg_restore` -> KMS secret decryption + crash-state reconciliation verified ([rehearse-backup-restore.mts](file:///d:/projects/buckit/scripts/rehearse-backup-restore.mts)). |
| **Compiled Binary Boot & Readiness Probes** | PASS | Compiled `dist/server.js` for `management-api`, `s3-gateway`, and `worker` booted cleanly against live PostgreSQL 16 + Redis 7 (`/readyz` `postgres: ok`, `redis: ok`, `/metrics` `200`, clean `SIGTERM` shutdown). |

---

## 2. Release Blockers Found & Resolved

1. **AWS CLI Presign Defaults (`boto3_cli_compat.py`)**: `aws s3 presign` defaulted to legacy SigV2 unless `s3.signature_version = s3v4` is set in AWS CLI config; verified and enforced `SigV4`-only behavior clearly in client config docs & CLI test harness.
2. **`rclone` / Go `aws-sdk-go-v2` Numeric XML Entities (`&#34;`)**: `rclone`'s `CompleteMultipartUpload` XML encodes `<ETag>` quotes as `&#34;`, previously rejected as `InvalidPart`. Fixed `unescapeXml` in `@buckit/s3-protocol` to decode named + numeric XML character entities cleanly.
3. **Production Replica Rate Limiting & Long-Stream Timeouts**: Upgraded `s3-gateway` and `management-api` startup to use distributed `RedisRateLimiter` when `REDIS_URL` is configured and disabled Node 24's 300s total `requestTimeout` on `s3-gateway` while keeping `headersTimeout = 60s`.

---

## 3. Non-Blocking Limitations (Honest Scope)

These items do not block a **controlled production launch** as long as operators and integrating clients adhere to the published compatibility boundaries:

1. **Path-Style Addressing Only**: Virtual-hosted-style URLs (`{bucket}.s3.example.com`) are unsupported; SDKs and CLIs (`rclone`, `boto3`, JS SDK v3) must set path-style addressing (`force_path_style = true`).
2. **Unsupported / Deferred S3 APIs (`501 NotImplemented`)**:
   - `CopyObject` / `UploadPartCopy`
   - Batch multi-object delete `DeleteObjects` (`POST /{bucket}?delete`) — clients like `rclone` should use `deletefile` or per-key deletes (`rclone purge` / batch delete returns `501`).
   - `ListMultipartUploads`, Bucket/Object ACLs (`?acl` — use BuckIt RBAC + `BucketPolicy`), Object Lock/Retention/Legal Hold, Lifecycle `<Transition>` storage class tiers, Replication/Notifications/Website/Accelerate, and Browser Presigned `POST` forms (use Presigned `PUT`).
3. **Google Drive Operational Constraints**:
   - Google Drive uploads do not natively match AWS S3 multi-part MD5 ETags upstream, so BuckIt emulates ETag/range/multipart manifests in PostgreSQL across `S3_DRIVE_SEGMENT_SIZE_BYTES` chunks.
   - Free consumer Google Drive accounts have lower API rate limits and daily upload caps than Workspace accounts; OAuth refresh token revocation pauses that connection immediately (`CRITICAL` `OAUTH_REVOKED` alert) and requires user re-consent.
4. **PostgreSQL Scale & Single-Region Control Plane**:
   - All bucket metadata, segment manifests, and object listings live in a single primary PostgreSQL cluster (with optional read replicas for reporting/backups). Extremely large flat buckets (`> 1M` keys) rely on `btree` prefix scans on `(bucket_id, key)`.
   - `20 GiB` synthetic multipart scale profile (`test:20gb`) and cloud Inngest dispatch remain opt-in / environment-configured (`INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`).
5. **External KMS Envelope Backend**: Production deployments use 32-byte keys injected into `CREDENTIALS_ENCRYPTION_KEYS` via cloud Secrets Manager / Kubernetes Secrets (`EnvKeyManagementProvider`); native AWS/GCP KMS API envelope adapters are deferred.
