# BuckIt S3 Compatibility Matrix (Phase 12 & Phase 14 Verified)

> **Compatibility Scope:** BuckIt implements a tenant-scoped, path-style S3-compatible gateway (`apps/s3-gateway`) backed by PostgreSQL manifests (`@buckit/storage`) and heterogeneous storage providers (`AWS_S3`, `CLOUDFLARE_R2`, `MINIO`, `S3_COMPATIBLE`, `GOOGLE_DRIVE`). **BuckIt does not claim universal AWS S3 compatibility.** Operations outside the supported surface below fail explicitly with `501 NotImplemented` or the applicable S3 error code.

- **Machine-Readable Matrix:** [s3-compatibility-matrix.json](file:///D:/projects/buckit/docs/s3-compatibility-matrix.json) (also served at `GET /api/v1/s3/compatibility` on `management-api`).
- **Addressing Mode:** Path-style (`http(s)://host/{bucket}/{key}`) is **supported**; virtual-hosted-style (`{bucket}.s3.example.com`) is **unsupported**.
- **Verified S3 Clients (Phase 14):** `@aws-sdk/client-s3` (v3) + `@aws-sdk/s3-request-presigner`, Python `boto3`, AWS CLI (`aws s3` / `aws s3api` with `s3.signature_version = s3v4`), and `rclone v1.76.1` (`provider=Other`, `force_path_style=true`). See [production-launch-readiness.md](file:///D:/projects/buckit/docs/production-launch-readiness.md).

## Provider Support Mode Definitions

| Mode | Meaning |
| :--- | :--- |
| **Native** | The underlying object payload or multipart stream is executed directly using the upstream provider's native S3 API (`AWS_S3`, `CLOUDFLARE_R2`, `MINIO`, `S3_COMPATIBLE`), coordinated by BuckIt manifests. |
| **Emulated** | Implemented and enforced by BuckIt (`s3-gateway` + PostgreSQL control plane / `@buckit/storage`) across all providers, including `GOOGLE_DRIVE` segmentation, tenant bucket metadata, presigned URLs, CORS, bucket policies, tagging, versioning, and lifecycle rules. |
| **Unsupported** | Explicitly not implemented (`501 NotImplemented` or rejected with an explicit S3 error). |

## Operation Matrix

| Category | Operation | Method & Path | Gateway Support | `AWS_S3` | `CLOUDFLARE_R2` | `MINIO` | `S3_COMPATIBLE` | `GOOGLE_DRIVE` | Notes |
| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| Service | `ListBuckets` | `GET /` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Lists active tenant/project buckets from PostgreSQL. |
| Bucket | `CreateBucket` | `PUT /{bucket}` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Creates logical tenant-scoped bucket. |
| Bucket | `HeadBucket` | `HEAD /{bucket}` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Validates bucket, project scope, and policy. |
| Bucket | `DeleteBucket` | `DELETE /{bucket}` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Requires `ADMIN`/`OWNER`; fails with `BucketNotEmpty` if objects/uploads exist. |
| Bucket | `GetBucketLocation` | `GET /{bucket}?location` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Returns configured `S3_REGION`. |
| Bucket | `ListObjectsV2` | `GET /{bucket}?list-type=2` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Supports `prefix`, `delimiter`, `max-keys`, `continuation-token`, `start-after`, `encoding-type=url`. |
| Bucket | `ListObjects` | `GET /{bucket}` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | V1 listing (`prefix`, `delimiter`, `marker`, `max-keys`, `encoding-type=url`). |
| Object | `PutObject` | `PUT /{bucket}/{key}` | Supported | Native | Native | Native | Native | Emulated | Streams to upstream S3 or segments across Google Drive; supports `x-amz-tagging`, `x-amz-meta-*`, `Content-MD5`, `x-amz-checksum-sha256`, `If-None-Match: *`. |
| Object | `GetObject` | `GET /{bucket}/{key}` | Supported | Native | Native | Native | Native | Emulated | Supports `Range`, `If-Range`, preconditions, `?versionId=...`, and `response-*` header overrides. |
| Object | `HeadObject` | `HEAD /{bucket}/{key}` | Supported | Native | Native | Native | Native | Emulated | Returns `ETag`, `Content-Length`, `x-amz-version-id`, `x-amz-tagging-count`. |
| Object | `DeleteObject` | `DELETE /{bucket}/{key}` | Supported | Native | Native | Native | Native | Emulated | Permanently deletes unversioned objects; inserts delete markers or deletes `?versionId=...` on versioned buckets. |
| Presigned | `PresignedGetObject` | `GET /{bucket}/{key}?X-Amz-...` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Routed through BuckIt `s3-gateway` without exposing provider secrets. Validates SigV4 signature, expiry (`1..604800s`), credential/project scope, RBAC, and bucket policy. |
| Presigned | `PresignedPutObject` | `PUT /{bucket}/{key}?X-Amz-...` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Routed through BuckIt `s3-gateway` with quota reservation and manifest verification. Validates signature, expiry, scope, RBAC (`READONLY` rejected), and bucket policy. |
| Presigned | `PresignedHeadObject` | `HEAD /{bucket}/{key}?X-Amz-...` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Validates signature, expiry, scope, RBAC, and bucket policy. |
| Multipart | `CreateMultipartUpload` | `POST /{bucket}/{key}?uploads` | Supported | Native | Native | Native | Native | Emulated | Coordinates multipart upload state in PostgreSQL. |
| Multipart | `UploadPart` | `PUT /{bucket}/{key}?partNumber=N&uploadId=ID` | Supported | Native | Native | Native | Native | Emulated | Supports parts `1..10000` and presigned `UploadPart`. |
| Multipart | `ListParts` | `GET /{bucket}/{key}?uploadId=ID` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Lists active parts from PostgreSQL manifest. |
| Multipart | `CompleteMultipartUpload` | `POST /{bucket}/{key}?uploadId=ID` | Supported | Native | Native | Native | Native | Emulated | Validates part ordering/ETags/min part size; commits flattened manifest. |
| Multipart | `AbortMultipartUpload` | `DELETE /{bucket}/{key}?uploadId=ID` | Supported | Native | Native | Native | Native | Emulated | Releases reservations and cleans up remote segments. |
| CORS | `PutBucketCors` | `PUT /{bucket}?cors` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Up to 100 `<CORSRule>` entries stored per bucket. |
| CORS | `GetBucketCors` | `GET /{bucket}?cors` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Returns XML or `404 NoSuchCORSConfiguration`. |
| CORS | `DeleteBucketCors` | `DELETE /{bucket}?cors` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Clears CORS rules (`204`). |
| CORS | `CorsPreflight` | `OPTIONS /{bucket}/{key?}` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Unauthenticated browser preflight + `Origin` response headers on bucket requests. |
| BucketPolicy | `PutBucketPolicy` | `PUT /{bucket}?policy` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Validates IAM JSON statements (`Principal`, `NotPrincipal`, `Action`, `NotAction`, `Resource`, `NotResource`, `Condition`). |
| BucketPolicy | `GetBucketPolicy` | `GET /{bucket}?policy` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Returns JSON or `404 NoSuchBucketPolicy`. |
| BucketPolicy | `DeleteBucketPolicy` | `DELETE /{bucket}?policy` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Clears bucket policy (`204`). |
| Tagging | `PutObjectTagging` | `PUT /{bucket}/{key}?tagging` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Up to 10 key/value tags per object or `?versionId=...`. |
| Tagging | `GetObjectTagging` | `GET /{bucket}/{key}?tagging` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Returns `<Tagging>` XML for object or `?versionId=...`. |
| Tagging | `DeleteObjectTagging` | `DELETE /{bucket}/{key}?tagging` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Clears tags (`204`). |
| Versioning | `PutBucketVersioning` | `PUT /{bucket}?versioning` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Switches between `Enabled` and `Suspended`. |
| Versioning | `GetBucketVersioning` | `GET /{bucket}?versioning` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Returns empty `<VersioningConfiguration/>` or `Enabled`/`Suspended`. |
| Versioning | `ListObjectVersions` | `GET /{bucket}?versions` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Lists `Version` and `DeleteMarker` rows with pagination markers. |
| Lifecycle | `PutBucketLifecycleConfiguration` | `PUT /{bucket}?lifecycle` | Partial | Emulated | Emulated | Emulated | Emulated | Emulated | Supports `Expiration` (`Days`, `Date`, `ExpiredObjectDeleteMarker`), `NoncurrentVersionExpiration`, and `AbortIncompleteMultipartUpload`; `<Transition>` returns `501 NotImplemented`. |
| Lifecycle | `GetBucketLifecycleConfiguration` | `GET /{bucket}?lifecycle` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Returns XML or `404 NoSuchLifecycleConfiguration`. |
| Lifecycle | `DeleteBucketLifecycleConfiguration` | `DELETE /{bucket}?lifecycle` | Supported | Emulated | Emulated | Emulated | Emulated | Emulated | Clears lifecycle rules (`204`). |
| Deferred | `CopyObject` | `PUT /{bucket}/{key}` (`x-amz-copy-source`) | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Returns `501 NotImplemented`. |
| Deferred | `DeleteObjects` | `POST /{bucket}?delete` | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Returns `501 NotImplemented`; use single `DeleteObject`. |
| Deferred | `ListMultipartUploads` | `GET /{bucket}?uploads` | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Returns `501 NotImplemented`. |
| Deferred | `BucketAndObjectACLs` | `GET/PUT /{bucket}/{key?}?acl` | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Returns `501 NotImplemented`; use RBAC + bucket policies. |
| Deferred | `ObjectLockAndLegalHold` | `GET/PUT ...?object-lock|retention|legal-hold` | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Returns `501 NotImplemented`. |
| Deferred | `LifecycleStorageClassTransitions` | `PUT /{bucket}?lifecycle` (`<Transition>`) | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Returns `501 NotImplemented`. |
| Deferred | `BucketReplicationAndNotifications` | `GET/PUT/DELETE ...?replication|notification|website|accelerate` | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Returns `501 NotImplemented`. |
| Deferred | `PresignedPostFormUpload` | `POST /{bucket}` | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Unsupported | Returns `501 NotImplemented`; use `PresignedPutObject`. |

## Presigned URL Validation Rules

All presigned requests route through BuckIt's `s3-gateway` and enforce:
1. **Signature**: Constant-time HMAC-SHA256 verification over canonical method, URI, query parameters (excluding `X-Amz-Signature`), signed headers, and payload hash (`UNSIGNED-PAYLOAD` when `x-amz-content-sha256` is unsigned).
2. **Expiry**: `X-Amz-Expires` must be `1..604800` seconds; requests after `X-Amz-Date + X-Amz-Expires` fail with `403 AccessDenied` (`Request has expired`), and future-dated URLs beyond `S3_MAX_CLOCK_SKEW_SECONDS` fail with `403 RequestTimeTooSkewed`.
3. **Scope**: Enforces credential scope (`<key>/<YYYYMMDD>/<region>/s3/aws4_request`), tenant organization isolation, key-level `projectId` isolation, and canonical URI/method binding (a presigned `GET` cannot be used for `PUT` or another key/bucket).
4. **Operation Permissions**: Enforces both the signing key's RBAC `RoleKey` (`READONLY` keys cannot sign presigned `PUT`/`DELETE`) and the bucket's `bucketPolicy` (including `buckit:AuthScheme` / `s3:authType` conditions and explicit `Deny` statements).
