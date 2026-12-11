# Storage Provider Capabilities & Compatibility (Phase 3)

Phase 3 establishes the provider contract (`StorageProviderContract`), capability declarations (`PROVIDER_CAPABILITIES`), encrypted credential lifecycle, health checks, and quota synchronization. **S3 object operations (`PutObject`, `GetObject`, `DeleteObject`, `ListObjectsV2`, Multipart) are intentionally deferred to Phase 4+.**

| Capability                        |               `GOOGLE_DRIVE`                |     `S3_COMPATIBLE`      | Notes                                       |
| :-------------------------------- | :-----------------------------------------: | :----------------------: | :------------------------------------------ |
| Health Check                      |        Supported (`Drive v3 about`)         | Supported (`HeadBucket`) | Verified in Phase 3                         |
| Quota Retrieval                   |         Supported (`storageQuota`)          |       Unsupported        | Generic S3 has no standard bucket quota API |
| OAuth Refresh & Revoke            |   Supported (PKCE S256 + offline refresh)   |           N/A            | Static access/secret key pair               |
| Range Reads                       |             Planned (Phase 4+)              |    Native (Phase 4+)     | Declared in capability contract             |
| Native Multipart                  | Unsupported (Emulated via BuckIt manifests) |    Native (Phase 4+)     | Declared in capability contract             |
| Server-Side Copy                  |                 Unsupported                 |    Native (Phase 4+)     | Declared in capability contract             |
| Conditional Put (`If-None-Match`) |                 Unsupported                 |    Native (Phase 4+)     | Declared in capability contract             |
| Consistency Model                 | Eventual (metadata in BuckIt PG is strong)  |          Strong          | Declared in capability contract             |
