# Storage Placement Policies, Idempotency & Upload State Machine (Phase 5)

Phase 5 introduces PostgreSQL-backed bucket, object, object segment, storage policy, storage reservation, upload operation, and idempotency metadata (`@buckit/storage`, `@buckit/db`), prior to streaming HTTP S3 data-plane operations in Phase 6.

## 1. Data Models & Multi-Tenant Integrity

- **`buckets`**: Project-scoped S3-compliant buckets unique per organization (`(organization_id, name)`), with optional `default_storage_policy_id`.
- **`storage_policies` & `storage_policy_members`**: Placement policies supporting:
  - `PINNED_PROVIDER`: pins placements exclusively to one `StorageProviderConnection` without fallback.
  - `PREFERRED_POOL`: delegates placement to an organization's `StoragePool` using `MOST_AVAILABLE`, `ROUND_ROBIN`, or `PRIORITY`.
  - `PREFERRED_PROVIDER_GROUP`: tiered groups (`is_preferred = true` tried before fallback `is_preferred = false`), sorted within each tier by `MOST_AVAILABLE`, `ROUND_ROBIN`, or `PRIORITY`.
- **`objects`**: Unique logical `(bucket_id, key)` current pointer (`current_version`, `size_bytes`, `etag`, `checksum_sha256`, `status`, `latest_upload_operation_id`).
- **`object_segments`**: Per-upload segment placements tracking `provider_connection_id`, `storage_reservation_id`, `segment_index`, `remote_object_key`/`remote_file_id`, `version`, `is_current`, and `status` (`PENDING`, `UPLOADED`, `COMMITTED`, `SUPERSEDED`, `FAILED`, `ORPHANED`).
- **`storage_reservations`**: Upload-scoped capacity leases (`ACTIVE`, `COMMITTED`, `RELEASED`, `EXPIRED`) synchronized against `storage_provider_connections.reserved_bytes` via `SELECT ... FOR UPDATE`.
- **`upload_operations`**: Explicit state machine coordinating metadata writes and remote uploads.
- **`idempotency_records`**: Deduplication keyed by `(organization_id, operation_type, scope_key, idempotency_key)` + canonical SHA-256 `request_hash` (`IN_PROGRESS`, `COMPLETED`, `FAILED`). Reusing an `Idempotency-Key` with a different payload fails with `409 IDEMPOTENCY_KEY_MISMATCH`.

## 2. Explicit Upload State Machine

```text
INITIATED ──▶ RESERVED ──▶ UPLOADING ──▶ PROVIDER_STORED ──▶ COMMITTING ──▶ COMPLETED
    │            │             │                │                │
    ▼            ▼             ├────────────────┼────────────────┤
  FAILED       FAILED          ▼                ▼                ▼
                      RECONCILIATION_REQUIRED ◀──────────────────┘
                          │            │
                          ▼            ▼
                        FAILED     COMPLETED
```

### Overwrite & Rollback Guarantees

1. **In-flight overwrites never disturb active reads**: Uploading a new version of an existing `(bucket_id, key)` allocates its own `UploadOperation`, `StorageReservation`, and `ObjectSegment` rows (`is_current = false`) while the currently committed `StorageObject` version and `is_current = true` segments remain unchanged.
2. **Pre-commit failure releases capacity cleanly**: Aborting at `INITIATED`, `RESERVED`, or `UPLOADING` (with `remoteWriteOccurred: false`) transitions the upload to `FAILED`, marks segments `FAILED`, and atomically releases the `ACTIVE` `StorageReservation`.
3. **Post-write failure or precondition mismatch triggers reconciliation**: Aborting at `PROVIDER_STORED`, `COMMITTING`, or failing an `If-None-Match` / `expectedVersion` check at commit time transitions the upload to `RECONCILIATION_REQUIRED` and marks segments `ORPHANED`, keeping the reservation traceable until remote cleanup is confirmed (`CLEANUP_CONFIRMED` -> `FAILED` + release reservation).
4. **Atomic overwrite promotion**: On successful commit (`commitUpload`), PostgreSQL acquires `FOR UPDATE` locks on `buckets`, `upload_operations`, `objects`, and participating `storage_provider_connections`, marks prior `is_current = true` segments `SUPERSEDED`, increments `objects.current_version`, promotes new segments to `COMMITTED` (`is_current = true`), and transitions the `StorageReservation` to `COMMITTED`.
