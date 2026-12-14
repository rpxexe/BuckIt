-- Phase 13: Reliability & Security hardening (dead-letter/manual-review queue and operational alerts)

CREATE TYPE "DeadLetterStatus" AS ENUM ('RETRYING', 'PENDING_REVIEW', 'RESOLVED', 'DISMISSED');

CREATE TYPE "DeadLetterOperationType" AS ENUM (
  'INCOMPLETE_UPLOAD',
  'ORPHAN_SEGMENT',
  'ABANDONED_MULTIPART',
  'QUOTA_REFRESH',
  'LIFECYCLE_CLEANUP',
  'RESERVATION_RECLAIM'
);

CREATE TYPE "AlertSeverity" AS ENUM ('INFO', 'WARNING', 'CRITICAL');

CREATE TYPE "AlertCategory" AS ENUM (
  'DEAD_LETTER',
  'PROVIDER_OUTAGE',
  'OAUTH_REVOKED',
  'QUOTA_DRIFT',
  'RATE_LIMIT',
  'DATABASE_ERROR',
  'SSRF_BLOCKED'
);

CREATE TYPE "AlertStatus" AS ENUM ('OPEN', 'ACKNOWLEDGED', 'RESOLVED');

CREATE TABLE "reconciliation_dead_letters" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT,
  "bucket_id" TEXT,
  "upload_operation_id" TEXT,
  "object_segment_id" TEXT,
  "provider_connection_id" TEXT,
  "job_name" TEXT NOT NULL,
  "operation_type" "DeadLetterOperationType" NOT NULL,
  "target_key" TEXT NOT NULL,
  "status" "DeadLetterStatus" NOT NULL DEFAULT 'RETRYING',
  "attempt_count" INTEGER NOT NULL DEFAULT 1,
  "max_attempts" INTEGER NOT NULL DEFAULT 5,
  "last_error_code" TEXT,
  "last_error_message" TEXT,
  "payload" JSONB NOT NULL DEFAULT '{}',
  "next_retry_at" TIMESTAMP(3),
  "resolved_by_id" TEXT,
  "resolution_note" TEXT,
  "resolved_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "reconciliation_dead_letters_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "reconciliation_dead_letters_operation_type_target_key_key"
  ON "reconciliation_dead_letters"("operation_type", "target_key");

CREATE INDEX "reconciliation_dead_letters_organization_id_status_created_at_idx"
  ON "reconciliation_dead_letters"("organization_id", "status", "created_at");

CREATE INDEX "reconciliation_dead_letters_status_next_retry_at_idx"
  ON "reconciliation_dead_letters"("status", "next_retry_at");

CREATE TABLE "operational_alerts" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT,
  "severity" "AlertSeverity" NOT NULL,
  "category" "AlertCategory" NOT NULL,
  "title" TEXT NOT NULL,
  "message" TEXT NOT NULL,
  "source_service" TEXT NOT NULL,
  "dedupe_key" TEXT,
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "status" "AlertStatus" NOT NULL DEFAULT 'OPEN',
  "acknowledged_by_id" TEXT,
  "resolved_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "operational_alerts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "operational_alerts_organization_id_status_created_at_idx"
  ON "operational_alerts"("organization_id", "status", "created_at");

CREATE INDEX "operational_alerts_severity_status_created_at_idx"
  ON "operational_alerts"("severity", "status", "created_at");

CREATE INDEX "operational_alerts_dedupe_key_status_idx"
  ON "operational_alerts"("dedupe_key", "status");
