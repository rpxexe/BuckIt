# Storage Provider Capabilities & Compatibility (Phase 9)

BuckIt implements a shared provider contract (`StorageProviderContract`), explicit per-provider capability declarations (`PROVIDER_CAPABILITIES`), encrypted credential storage, health checks, dialect-aware AWS SDK v3 transports (`S3_PROVIDER_DIALECTS`), health-aware allocation, and explicit failure policies (`FAIL_FAST` vs `FALLBACK_TO_SECONDARY`).

## Provider Capability Matrix

| Capability                             |               `GOOGLE_DRIVE`                |           `AWS_S3`           |         `CLOUDFLARE_R2`          |             `MINIO`              |         `S3_COMPATIBLE`          | Notes                                                                    |
| :------------------------------------- | :-----------------------------------------: | :--------------------------: | :------------------------------: | :------------------------------: | :------------------------------: | :----------------------------------------------------------------------- |
| Health Check                           |        Supported (`Drive v3 about`)         |   Supported (`HeadBucket`)   |     Supported (`HeadBucket`)     |     Supported (`HeadBucket`)     |     Supported (`HeadBucket`)     | 429 / `SlowDown` classifies connection as `DEGRADED` + cooldown          |
| Quota Retrieval                        |         Supported (`storageQuota`)          |         Unsupported          |           Unsupported            |           Unsupported            |           Unsupported            | S3 APIs do not expose standard bucket capacity quotas                    |
| OAuth Refresh & Revoke                 |   Supported (PKCE S256 + offline refresh)   |             N/A              |               N/A                |               N/A                |               N/A                | S3 adapters use encrypted static access/secret keys                      |
| Preferred Addressing Style             |                     N/A                     |       `virtual-hosted`       |              `path`              |              `path`              |              `path`              | Configured via `forcePathStyle` per provider dialect                     |
| Default Region                         |                     N/A                     | `us-east-1` (or user region) |              `auto`              |           `us-east-1`            |          User-supplied           | `AWS_S3` derives `https://s3.<region>.amazonaws.com`; R2 derives from ID |
| Flexible SDK Checksums (`CRC32`)       |                 Unsupported                 | Supported (`WHEN_SUPPORTED`) | Opt-in (`WHEN_REQUIRED` default) | Opt-in (`WHEN_REQUIRED` default) | Opt-in (`WHEN_REQUIRED` default) | Prevents unsolicited trailer headers on R2 / MinIO / custom S3           |
| Range Reads (`GetObject`)              |             Supported (Native)              |      Supported (Native)      |        Supported (Native)        |        Supported (Native)        |        Supported (Native)        | Multi-segment Range reconstruction via `ObjectSegment` manifests         |
| Native Multipart (`>= 5 MiB`, 10k max) | Unsupported (Emulated via BuckIt manifests) |      Supported (Native)      |        Supported (Native)        |        Supported (Native)        |        Supported (Native)        | BuckIt maps parts onto `ObjectSegment` rows per provider                 |
| Consistency Model                      | Eventual (metadata in BuckIt PG is strong)  |            Strong            |              Strong              |              Strong              |              Strong              | Declared in `PROVIDER_CAPABILITIES`                                      |

## Allocation, Failure Policies, and Manifest Reads

- **Pinning (`PINNED_PROVIDER`)**: Locks uploads to a single connection (`AWS_S3`, `CLOUDFLARE_R2`, `MINIO`, `S3_COMPATIBLE`, or `GOOGLE_DRIVE`) and enforces `failurePolicy = FAIL_FAST`.
- **Preferred Provider Groups (`PREFERRED_PROVIDER_GROUP`) & Pools (`PREFERRED_POOL`)**:
  - **Health-aware selection**: Excludes `DISCONNECTED`, `PENDING_OAUTH`, `ERROR`, `DEGRADED`, and active `rateLimitedUntil` connections, and prefers connections with lower `consecutiveFailures` before capacity/priority tie-breaking.
  - **Explicit Failure Policy**: `FAIL_FAST` rejects new uploads with an unavailability error if preferred providers cannot serve them; `FALLBACK_TO_SECONDARY` permits spilling new writes to secondary members (`usedFallback = true`).
- **No Silent Migration / Manifest-First Reads**: Falling back or changing a bucket's `StoragePolicy` never silently copies or migrates existing objects. `GetObject` / `HeadObject` read committed objects directly from their recorded `ObjectSegment` manifests regardless of current bucket policy or disabled/degraded group members.
