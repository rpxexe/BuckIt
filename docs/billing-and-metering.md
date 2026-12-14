# Usage Metering, Plan Quotas, and Billing Adapter Architecture (Phase 11)

BuckIt tracks tenant consumption separately from billing vendor integration so quotas, upload reservations, and usage rollups remain deterministic, auditable, and portable across payment providers.

## 1. Metering Model Separation

Consumption is measured across independent dimensions in `packages/metering`:

- **Logical stored bytes & active upload reservations (`OrganizationUsageState`)**:
  - `logicalStoredBytes`: net committed logical size of active `StorageObject` records in the organization.
  - `reservedBytes`: sum of currently active `StorageReservation` reservations across in-flight streaming/multipart uploads.
  - Hard quota checks on storage evaluate `logicalStoredBytes + reservedBytes + requestedBytes <= effectivePlan.maxStorageBytes` inside PostgreSQL row-locked transactions **before** accepting data.
- **Request counts (`REQUEST` events + monthly counter)**:
  - Categorized by `UsageRequestClass`: `READ`, `WRITE`, `LIST`, `DELETE`, `OTHER`.
  - Enforced against `maxMonthlyRequests` using `OrganizationUsageState.monthRequestCount` (automatically resetting at UTC month boundaries).
- **Ingress & egress bytes (`INGRESS_BYTES`, `EGRESS_BYTES`)**:
  - Logical ingress on object commit (`PutObject`, `CompleteMultipartUpload`, control-plane commit) and logical egress streamed to clients on `GetObject` (full or `Range`).
- **Provider-level consumption (`PROVIDER_STORAGE_DELTA`, `PROVIDER_INGRESS_BYTES`, `PROVIDER_EGRESS_BYTES`)**:
  - Recorded per `providerConnectionId` and `providerType` (e.g. `GOOGLE_DRIVE`, `CLOUDFLARE_R2`, `AWS_S3`, `MINIO`) so provider pool usage and cross-account segmentation remain independently queryable from logical tenant storage.

## 2. Append-Only Ledger & Idempotent Rollups

- **`UsageEvent`**: append-only ledger with `(organizationId, idempotencyKey)` unique constraint so retries on S3 gateway calls, upload commits, deletions, or background jobs never double-count.
- **`UsageAggregate` & `ProviderUsageAggregate`**: rolled up by `UsageMeteringService.aggregatePendingEvents()` into `HOURLY`, `DAILY`, and `MONTHLY` buckets.
- **`UsageEventRollupMarker`**: tracks which events have been rolled into each granularity so periodic aggregation runs (scheduled every 5 minutes via `worker`) are completely idempotent.

## 3. Quota & Resource Limit Enforcement

`PlanService` resolves effective limits from `OrganizationPlanAssignment` (with per-organization override columns) or the active default `Plan` (`free` when seeded). If no default plan exists in a bare database, it falls back to unlimited limits.

Enforced limits:

- `maxStorageBytes` (`STORAGE_BYTES`, HTTP `507 InsufficientStorage`) — checked transactionally **before** creating upload reservations in `ObjectDataPlaneService` and `BucketStorageService`.
- `maxMonthlyIngressBytes` (`MONTHLY_INGRESS_BYTES`, S3 `QuotaExceeded` `403`) — checked at upload reservation time.
- `maxMonthlyEgressBytes` (`MONTHLY_EGRESS_BYTES`, S3 `QuotaExceeded` `403`) — checked before opening `GetObject` segment streams.
- `maxMonthlyRequests` (`MONTHLY_REQUESTS`, S3 `QuotaExceeded` `403`) — checked at gateway request dispatch and upload reservation.
- `maxBuckets`, `maxProviderConnections`, `maxAccessKeys` — checked before bucket creation, provider connection onboarding, and S3 access key issuance.

Platform admins (`User.isPlatformAdmin = true`) manage plans (`GET/POST /api/v1/admin/plans`, `PATCH /api/v1/admin/plans/:planId`) and assign plans or custom overrides (`PUT /api/v1/admin/orgs/:orgId/plan`). Organization admins select active public plans (`GET/POST /api/v1/orgs/:orgId/plan`) and inspect/reconcile usage (`GET /api/v1/orgs/:orgId/usage`, `/usage/events`, `/usage/aggregates`, `POST /usage/reconcile`).

## 4. Vendor-Agnostic `BillingAdapter` Interface & Future Provider Options

No payment vendor SDK is hardcoded in BuckIt. `packages/metering/src/billing-adapter.ts` defines the `BillingAdapter` contract:

- `providerKey` & `displayName`
- `ensureCustomer(input)`
- `syncSubscription(input)`
- `reportUsage(input)`
- `parseWebhook?(input)`

Built-in adapters:

- `DisabledBillingAdapter` (`providerKey: "none"`) — internal plan & quota enforcement without external billing.
- `ManualInvoiceBillingAdapter` (`providerKey: "manual"`) — enterprise/invoice tracking with `manual-` references and manual usage receipt generation.

### Future Payment Provider Options

When selecting a commercial billing provider later, implement `BillingAdapter` and register it with `BillingAdapterRegistry`:

| Option                                          | Strengths                                                                                                                                                           | Fit for BuckIt                                                                         |
| :---------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------- |
| **Stripe Billing + Meters**                     | Mature usage-based billing, Billing Meters API for idempotent GB-hour/egress events, hosted customer portal, webhook signing.                                       | Best default for self-serve SaaS cards/ACH + high-volume metered usage.                |
| **Lago (Open-Source / Cloud)**                  | Self-hostable open-source metering + invoicing engine built specifically for consumption/usage aggregation with pluggable payment PSPs (Stripe, Adyen, GoCardless). | Strong fit if keeping billing logic self-hosted alongside PostgreSQL.                  |
| **Paddle / Lemon Squeezy (Merchant of Record)** | Handles global VAT/sales tax remittance, compliance, and invoicing out of the box.                                                                                  | Best if prioritizing zero international tax overhead over granular real-time metering. |
| **Orb / Metronome**                             | Dedicated usage-based pricing engines with SQL/event ingestion and flexible tier/commit drawdown models.                                                            | Best if complex enterprise commits + multi-dimensional usage pricing become core.      |

Because BuckIt enforces quotas and stores canonical consumption in `UsageEvent`, `UsageAggregate`, `ProviderUsageAggregate`, and `OrganizationUsageState`, any of these providers can be attached behind `BillingAdapter` without altering storage, placement, or gateway code.

## 5. Manifest-to-Usage Reconciliation

`UsageMeteringService.reconcileOrganization()` (and `POST /api/v1/orgs/:orgId/usage/reconcile`) cross-checks four independent sources of truth:

1. **Manifests**: sum of `StorageObject.sizeBytes` (`status = ACTIVE`), sum of active `ObjectSegment.sizeBytes` (`isCurrent = true`) grouped by `providerConnectionId`, and sum of `StorageReservation.reservedBytes` (`status = ACTIVE`).
2. **Event Ledger (`UsageEvent`)**: cumulative `STORAGE_DELTA` and `PROVIDER_STORAGE_DELTA`, plus current-month `INGRESS_BYTES`, `EGRESS_BYTES`, and `REQUEST`.
3. **Periodic Aggregates (`UsageAggregate`, `ProviderUsageAggregate`)**: cumulative net `logicalStoredDeltaBytes` and `storedBytesDelta`.
4. **Live Quota State (`OrganizationUsageState`)**: cached `logicalStoredBytes`, `reservedBytes`, and monthly counters.

If drift is detected (and `autoRepair: true` is passed), reconciliation updates `OrganizationUsageState` from verified manifest + current-month ledger totals and stamps `lastReconciledAt`.
