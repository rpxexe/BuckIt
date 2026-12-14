-- CreateEnum
CREATE TYPE "BillingSubscriptionState" AS ENUM ('TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELED');

-- CreateEnum
CREATE TYPE "UsageEventType" AS ENUM (
  'STORAGE_DELTA',
  'INGRESS_BYTES',
  'EGRESS_BYTES',
  'REQUEST',
  'PROVIDER_STORAGE_DELTA',
  'PROVIDER_INGRESS_BYTES',
  'PROVIDER_EGRESS_BYTES'
);

-- CreateEnum
CREATE TYPE "UsageRequestClass" AS ENUM ('READ', 'WRITE', 'LIST', 'DELETE', 'OTHER');

-- CreateEnum
CREATE TYPE "UsageGranularity" AS ENUM ('HOURLY', 'DAILY', 'MONTHLY');

-- AlterTable
ALTER TABLE "users"
ADD COLUMN "is_platform_admin" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "plans" (
  "id" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "is_active" BOOLEAN NOT NULL DEFAULT true,
  "is_default" BOOLEAN NOT NULL DEFAULT false,
  "is_public" BOOLEAN NOT NULL DEFAULT true,
  "max_storage_bytes" BIGINT,
  "max_monthly_ingress_bytes" BIGINT,
  "max_monthly_egress_bytes" BIGINT,
  "max_monthly_requests" BIGINT,
  "max_buckets" INTEGER,
  "max_provider_connections" INTEGER,
  "max_access_keys" INTEGER,
  "hard_quota_enforcement" BOOLEAN NOT NULL DEFAULT true,
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_plan_assignments" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "plan_id" TEXT NOT NULL,
  "custom_max_storage_bytes" BIGINT,
  "custom_max_monthly_ingress_bytes" BIGINT,
  "custom_max_monthly_egress_bytes" BIGINT,
  "custom_max_monthly_requests" BIGINT,
  "custom_max_buckets" INTEGER,
  "custom_max_provider_connections" INTEGER,
  "custom_max_access_keys" INTEGER,
  "custom_hard_quota_enforcement" BOOLEAN,
  "billing_adapter_key" TEXT NOT NULL DEFAULT 'none',
  "billing_state" "BillingSubscriptionState" NOT NULL DEFAULT 'ACTIVE',
  "external_customer_ref" TEXT,
  "external_subscription_ref" TEXT,
  "current_period_start" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "current_period_end" TIMESTAMP(3),
  "assigned_by_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "organization_plan_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "organization_usage_states" (
  "organization_id" TEXT NOT NULL,
  "logical_stored_bytes" BIGINT NOT NULL DEFAULT 0,
  "reserved_bytes" BIGINT NOT NULL DEFAULT 0,
  "month_period_start" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "month_ingress_bytes" BIGINT NOT NULL DEFAULT 0,
  "month_egress_bytes" BIGINT NOT NULL DEFAULT 0,
  "month_request_count" BIGINT NOT NULL DEFAULT 0,
  "last_reconciled_at" TIMESTAMP(3),
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "organization_usage_states_pkey" PRIMARY KEY ("organization_id")
);

-- CreateTable
CREATE TABLE "usage_events" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "bucket_id" TEXT,
  "provider_connection_id" TEXT,
  "provider_type" "ProviderType",
  "event_type" "UsageEventType" NOT NULL,
  "request_class" "UsageRequestClass",
  "operation" TEXT NOT NULL,
  "quantity" BIGINT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "usage_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_aggregates" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "granularity" "UsageGranularity" NOT NULL,
  "period_start" TIMESTAMP(3) NOT NULL,
  "period_end" TIMESTAMP(3) NOT NULL,
  "logical_stored_delta_bytes" BIGINT NOT NULL DEFAULT 0,
  "logical_stored_bytes_end" BIGINT NOT NULL DEFAULT 0,
  "ingress_bytes" BIGINT NOT NULL DEFAULT 0,
  "egress_bytes" BIGINT NOT NULL DEFAULT 0,
  "request_count" BIGINT NOT NULL DEFAULT 0,
  "read_request_count" BIGINT NOT NULL DEFAULT 0,
  "write_request_count" BIGINT NOT NULL DEFAULT 0,
  "list_request_count" BIGINT NOT NULL DEFAULT 0,
  "delete_request_count" BIGINT NOT NULL DEFAULT 0,
  "event_count" INTEGER NOT NULL DEFAULT 0,
  "last_aggregated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "usage_aggregates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_usage_aggregates" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "provider_connection_id" TEXT NOT NULL,
  "provider_type" "ProviderType" NOT NULL,
  "granularity" "UsageGranularity" NOT NULL,
  "period_start" TIMESTAMP(3) NOT NULL,
  "period_end" TIMESTAMP(3) NOT NULL,
  "stored_bytes_delta" BIGINT NOT NULL DEFAULT 0,
  "stored_bytes_end" BIGINT NOT NULL DEFAULT 0,
  "ingress_bytes" BIGINT NOT NULL DEFAULT 0,
  "egress_bytes" BIGINT NOT NULL DEFAULT 0,
  "request_count" BIGINT NOT NULL DEFAULT 0,
  "event_count" INTEGER NOT NULL DEFAULT 0,
  "last_aggregated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "provider_usage_aggregates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "usage_event_rollup_markers" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "usage_event_id" TEXT NOT NULL,
  "granularity" "UsageGranularity" NOT NULL,
  "period_start" TIMESTAMP(3) NOT NULL,
  "rolled_up_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "usage_event_rollup_markers_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "plans_slug_key" ON "plans"("slug");
CREATE INDEX "plans_is_active_is_default_idx" ON "plans"("is_active", "is_default");

-- CreateIndex
CREATE UNIQUE INDEX "organization_plan_assignments_organization_id_key" ON "organization_plan_assignments"("organization_id");
CREATE INDEX "organization_plan_assignments_plan_id_idx" ON "organization_plan_assignments"("plan_id");

-- CreateIndex
CREATE UNIQUE INDEX "usage_events_organization_id_idempotency_key_key" ON "usage_events"("organization_id", "idempotency_key");
CREATE INDEX "usage_events_organization_id_occurred_at_idx" ON "usage_events"("organization_id", "occurred_at");
CREATE INDEX "usage_events_organization_id_event_type_occurred_at_idx" ON "usage_events"("organization_id", "event_type", "occurred_at");
CREATE INDEX "usage_events_organization_id_provider_connection_id_occurred_at_idx" ON "usage_events"("organization_id", "provider_connection_id", "occurred_at");

-- CreateIndex
CREATE UNIQUE INDEX "usage_aggregates_organization_id_granularity_period_start_key" ON "usage_aggregates"("organization_id", "granularity", "period_start");
CREATE INDEX "usage_aggregates_organization_id_period_start_idx" ON "usage_aggregates"("organization_id", "period_start");

-- CreateIndex
CREATE UNIQUE INDEX "provider_usage_aggregates_organization_id_provider_connection_id_granularity_period_start_key" ON "provider_usage_aggregates"("organization_id", "provider_connection_id", "granularity", "period_start");
CREATE INDEX "provider_usage_aggregates_organization_id_granularity_period_start_idx" ON "provider_usage_aggregates"("organization_id", "granularity", "period_start");

-- CreateIndex
CREATE UNIQUE INDEX "usage_event_rollup_markers_usage_event_id_granularity_key" ON "usage_event_rollup_markers"("usage_event_id", "granularity");
CREATE INDEX "usage_event_rollup_markers_organization_id_granularity_period_start_idx" ON "usage_event_rollup_markers"("organization_id", "granularity", "period_start");

-- AddForeignKey
ALTER TABLE "organization_plan_assignments" ADD CONSTRAINT "organization_plan_assignments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "organization_plan_assignments" ADD CONSTRAINT "organization_plan_assignments_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "organization_plan_assignments" ADD CONSTRAINT "organization_plan_assignments_assigned_by_id_fkey" FOREIGN KEY ("assigned_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "organization_usage_states" ADD CONSTRAINT "organization_usage_states_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_bucket_id_organization_id_fkey" FOREIGN KEY ("bucket_id", "organization_id") REFERENCES "buckets"("id", "organization_id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "usage_events" ADD CONSTRAINT "usage_events_provider_connection_id_organization_id_fkey" FOREIGN KEY ("provider_connection_id", "organization_id") REFERENCES "storage_provider_connections"("id", "organization_id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_aggregates" ADD CONSTRAINT "usage_aggregates_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_usage_aggregates" ADD CONSTRAINT "provider_usage_aggregates_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "provider_usage_aggregates" ADD CONSTRAINT "provider_usage_aggregates_provider_connection_id_organization_id_fkey" FOREIGN KEY ("provider_connection_id", "organization_id") REFERENCES "storage_provider_connections"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "usage_event_rollup_markers" ADD CONSTRAINT "usage_event_rollup_markers_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "usage_event_rollup_markers" ADD CONSTRAINT "usage_event_rollup_markers_usage_event_id_fkey" FOREIGN KEY ("usage_event_id") REFERENCES "usage_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;
