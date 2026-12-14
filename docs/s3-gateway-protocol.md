# S3 Gateway Protocol & Data Plane (Phases 6–8)

Phase 6 introduced the S3 protocol foundation (`@buckit/s3-protocol`, `apps/s3-gateway`) and S3 access key issuance (`@buckit/identity`, `@buckit/crypto`, `apps/management-api`). Phase 7 added core streaming object data-plane operations (`PutObject`, `GetObject`, `HeadObject`, `DeleteObject`, `ListObjectsV2`), and Phase 8 adds S3 multipart semantics, logical-object manifests, and full HTTP `Range` / `If-Range` reconstruction.

## 1. Access Key Issuance & Secret Protection

- **Endpoints (`management-api`)**:
  - `GET /api/v1/orgs/:orgId/access-keys`
  - `POST /api/v1/orgs/:orgId/access-keys` (returns `secretAccessKey` **once** in the HTTP `201` response)
  - `GET /api/v1/orgs/:orgId/access-keys/:keyId`
  - `DELETE /api/v1/orgs/:orgId/access-keys/:keyId` (revokes the key)
  - `POST /api/v1/orgs/:orgId/access-keys/:keyId/rotate-key` (re-wraps envelope under the active KMS key)
- **Zero-Plaintext Storage**:
  - Generated `accessKeyId` uses `BKIA` + 16 uppercase base32 characters.
  - Generated `secretAccessKey` is 64 characters (48 CSPRNG bytes in `base64url`), so `"AWS4" + secretAccessKey` is 68 bytes (`> 64`-byte SHA-256 HMAC block size).
  - By RFC 2104, `HMAC-SHA256("AWS4" + secret, date)` is mathematically identical to `HMAC-SHA256(SHA256("AWS4" + secret), date)`.
  - BuckIt persists only the irreversible 32-byte `K0 = SHA256("AWS4" + secret)` wrapped inside a tenant-AAD-bound AES-256-GCM envelope (`secret_material_encrypted`, AAD `s3-access-key:<organizationId>:<keyRecordId>`), plus `secret_verifier_hash` and `secret_last4`. Plaintext `secretAccessKey` is **never** stored at rest.

## 2. AWS Signature Version 4 Verification

Implemented in [sigv4.ts](file:///D:/projects/buckit/packages/s3-protocol/src/sigv4.ts):

- **Authentication Schemes**: `Authorization: AWS4-HMAC-SHA256 ...` header auth and SigV4 presigned query authentication (`X-Amz-Algorithm`, `X-Amz-Credential`, `X-Amz-Date`, `X-Amz-Expires`, `X-Amz-SignedHeaders`, `X-Amz-Signature`).
- **Credential Scope**: Enforces `<accessKeyId>/<YYYYMMDD>/<region>/s3/aws4_request`, rejecting mismatched regions/services with `AuthorizationHeaderMalformed` (`400`) and mismatched credential dates against the request UTC date.
- **Signed Headers**: Enforces lowercase, deduplicated, ascending-sorted `SignedHeaders`, requiring `host`, plus `x-amz-date`/`date` and `x-amz-content-sha256` when present. Repeated headers are normalized via `rawHeaders`.
- **Date Validation & Clock Skew**: Validates real UTC calendar dates (`YYYYMMDDTHHMMSSZ` or RFC 7231 `Date` fallback) and enforces `S3_MAX_CLOCK_SKEW_SECONDS` (default `900` seconds = 15 minutes), returning `RequestTimeTooSkewed` (`403`) on skew violations.
- **Payload Hash Modes**:
  - `SHA256_HEX`: Verifies the computed request body SHA-256 matches `x-amz-content-sha256` (`XAmzContentSHA256Mismatch` `400` on mismatch).
  - `UNSIGNED-PAYLOAD`: Supported when `S3_ALLOW_UNSIGNED_PAYLOAD=true` (and for presigned URLs); rejected with `InvalidRequest` (`400`) when disabled.
  - `STREAMING-AWS4-HMAC-SHA256-PAYLOAD`, `STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER`, and `STREAMING-UNSIGNED-PAYLOAD-TRAILER`: Validated in the canonical request when `S3_ALLOW_STREAMING_PAYLOAD=true`; chunked object writes return `501 NotImplemented` until Phase 7.
  - Missing `x-amz-content-sha256` is rejected in strict S3 mode (`requireContentSha256Header: true`).

## 3. Addressing Mode & Multipart / Logical-Object Manifests (Phases 7–8)

Phases 7–8 implement streaming object and S3 multipart operations (`PutObject`, `GetObject`, `HeadObject`, `DeleteObject`, `ListObjectsV2`, `CreateMultipartUpload`, `UploadPart`, `ListParts`, `CompleteMultipartUpload`, and `AbortMultipartUpload`) using path-style addressing (`/{bucket}/{key}`):

- **Streaming & Backpressure**: Request/response bodies flow through bounded-memory Node streams (`PassThrough` / `Transform`, `64 KiB` highWaterMark) with `drain` backpressure and `S3_UPLOAD_CONCURRENCY` (default `2`), never buffering full objects in memory or spilling to local disk.
- **Google Drive Multi-Account & Part-Level Segmentation**: Single `PutObject` and multipart `UploadPart` streams exceeding `S3_DRIVE_SEGMENT_SIZE_BYTES` (default `16 MiB`) are segmented on the fly across eligible connected Google Drive accounts per the bucket's `StoragePolicy` (`MOST_AVAILABLE`, `ROUND_ROBIN`, `PRIORITY`). Different parts of a multipart upload may land on different Drive accounts, and any individual part may itself be internally segmented across accounts. Each segment is verified (`fileId`, byte size, MD5/SHA-256) before `StorageObject` metadata is atomically committed.
- **S3 Multipart Semantics**:
  - `UploadPart` validates part numbers (`1..10000`), optional `Content-MD5` (`InvalidDigest`) and `x-amz-checksum-sha256` (`BadDigest`), and supports duplicate part replacement (marking prior attempt segments `SUPERSEDED`, releasing reservations, and removing superseded remote files).
  - `ListParts` supports cursor pagination via `part-number-marker`, `max-parts`, and `encoding-type=url` over active uploaded parts.
  - `CompleteMultipartUpload` validates strictly ascending part numbers (`InvalidPartOrder`), uniqueness/ETag matching (`InvalidPart`), non-trailing minimum part size (`S3_MIN_MULTIPART_PART_BYTES`, default `5 MiB` -> `EntityTooSmall`), and conditional headers (`If-Match` / `If-None-Match` -> `412 PreconditionFailed`). It flattens all winning parts' verified segments into contiguous global `segmentIndex` (`0..N-1`) and `byteOffset` entries in `object_segments`, computes the S3 multipart ETag (`"<md5(concat(part_md5_bytes))>-<N>"`) and composite SHA-256 checksum (`"<b64>-<N>"`), commits reservations/Drive quotas, and cleans up any excluded parts.
  - `AbortMultipartUpload` releases all reservations and cleans up remote files across all uploaded parts.
- **HTTP `Range` & `If-Range` Reconstruction**: `GetObject` and `HeadObject` evaluate `If-Match`, `If-Unmodified-Since`, `If-None-Match`, `If-Modified-Since`, `Range`, and `If-Range` (strong ETag / HTTP-date; weak `W/` tags fall back cleanly) across segment and part boundaries, returning `206 Partial Content` with exact `Content-Range` and `Content-Length`, `200 OK` fallback when `If-Range` does not hold, or `416 InvalidRange` with `Content-Range: bytes */<size>`.
- **Scale Testing**: `@buckit/s3-gateway` includes an always-on 64 MiB synthetic multipart streaming test plus an opt-in 20 GB (`20 GiB`) streaming test profile (`pnpm --filter @buckit/s3-gateway test:20gb` / `BUCKIT_RUN_20GB_TEST=1`) verifying `O(1)` memory usage.

Bucket-level `?uploads` (`ListMultipartUploads`), ACLs, and virtual-hosted-style addressing (`{bucket}.s3.example.com`) remain deferred as later compatibility decisions:

1. **Tenant-Scoped Bucket Names**: BuckIt buckets are currently unique per organization (`@@unique([organizationId, name])`). Supporting virtual-hosted-style routing without ambiguity requires either globally unique bucket names, org-qualified subdomains (`{bucket}.{orgSlug}.s3.example.com`), or custom CNAME tenant mapping.
2. **Infrastructure & TLS Requirements**: Virtual-hosted-style endpoints require wildcard DNS (`*.s3.<domain>`), wildcard TLS certificates, and configurable `S3_PUBLIC_ENDPOINT_DOMAINS` so `s3-gateway` can distinguish `{bucket}.{baseDomain}` from path-style `Host` headers without misparsing localhost ports or reverse-proxy hosts.
3. **SigV4 Host Binding**: In SigV4, the `host` header is signed verbatim by clients; virtual-hosted parsing must inspect `Host` strictly as an endpoint router after preserving the exact signed `host` value for CanonicalHeaders verification.

## 4. Authorization Model

Every S3 request is authorized against the verified `S3AccessKey`'s organization, optional `projectId` scope, and `roleKey` (`SYSTEM_ROLE_MAP` permissions):

- `READONLY`: `bucket:read`, `object:read` (`ListBuckets`, `HeadBucket`, `GetBucketLocation`, `ListObjectsV2` allowed; mutations return `403 AccessDenied`).
- `MEMBER`: adds `bucket:create`, `object:write`, `object:delete` (`DeleteBucket` returns `403 AccessDenied`).
- `ADMIN` / `OWNER`: adds `bucket:delete`.
- **Project-Scoped Keys**: Keys bound to a `projectId` only see that project's buckets in `ListBuckets` and receive `403 AccessDenied` when targeting buckets belonging to a different project within the same organization.

## 5. Phase 12 S3 API Surface & Compatibility Matrix

Phase 12 expands the gateway with presigned `GET`/`PUT`/`HEAD` enforcement (signature, expiry, scope, RBAC, and bucket policy), CORS (`PutBucketCors`/`GetBucketCors`/`DeleteBucketCors`/`OPTIONS`), IAM-style Bucket Policies (`PutBucketPolicy`/`GetBucketPolicy`/`DeleteBucketPolicy`), Object Tagging (`PutObjectTagging`/`GetObjectTagging`/`DeleteObjectTagging`, `x-amz-tagging`), Versioning (`PutBucketVersioning`/`GetBucketVersioning`/`ListObjectVersions`, `?versionId=...`, delete markers), and Lifecycle Rules (`PutBucketLifecycleConfiguration`/`GetBucketLifecycleConfiguration`/`DeleteBucketLifecycleConfiguration` + worker evaluation).

BuckIt explicitly does **not** claim universal S3 compatibility. See the published compatibility matrices:
- Human-readable: [s3-compatibility-matrix.md](file:///D:/projects/buckit/docs/s3-compatibility-matrix.md)
- Machine-readable: [s3-compatibility-matrix.json](file:///D:/projects/buckit/docs/s3-compatibility-matrix.json) (and `GET /api/v1/s3/compatibility` on `management-api`)
