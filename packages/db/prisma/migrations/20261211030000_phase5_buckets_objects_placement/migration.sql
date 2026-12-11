-- CreateEnum
CREATE TYPE "BucketStatus" AS ENUM ('ACTIVE', 'DELETING', 'DELETED');

-- CreateEnum
CREATE TYPE "ObjectStatus" AS ENUM ('ACTIVE', 'DELETED');

-- CreateEnum
CREATE TYPE "ObjectSegmentStatus" AS ENUM ('PENDING', 'UPLOADED', 'COMMITTED', 'SUPERSEDED', 'FAILED', 'ORPHANED');

-- CreateEnum
CREATE TYPE "StoragePolicyMode" AS ENUM ('PINNED_PROVIDER', 'PREFERRED_POOL', 'PREFERRED_PROVIDER_GROUP');

-- CreateEnum
CREATE TYPE "StorageReservationStatus" AS ENUM ('ACTIVE', 'COMMITTED', 'RELEASED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "UploadOperationStatus" AS ENUM ('INITIATED', 'RESERVED', 'UPLOADING', 'PROVIDER_STORED', 'COMMITTING', 'COMPLETED', 'FAILED', 'RECONCILIATION_REQUIRED');

-- CreateEnum
CREATE TYPE "IdempotencyStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "storage_policies" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "project_id" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "mode" "StoragePolicyMode" NOT NULL,
    "allocation_policy" "PoolAllocationPolicy" NOT NULL DEFAULT 'MOST_AVAILABLE',
    "pinned_provider_connection_id" TEXT,
    "preferred_pool_id" TEXT,
    "quota_stale_after_seconds" INTEGER NOT NULL DEFAULT 3600,
    "min_free_reserve_bytes" BIGINT NOT NULL DEFAULT 0,
    "allow_stale_quota" BOOLEAN NOT NULL DEFAULT false,
    "round_robin_cursor" INTEGER NOT NULL DEFAULT 0,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "storage_policies_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "storage_policy_members" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "storage_policy_id" TEXT NOT NULL,
    "provider_connection_id" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "weight" INTEGER NOT NULL DEFAULT 1,
    "is_preferred" BOOLEAN NOT NULL DEFAULT true,
    "status" "PoolMemberStatus" NOT NULL DEFAULT 'ACTIVE',
    "last_allocated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "storage_policy_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "buckets" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "default_storage_policy_id" TEXT,
    "status" "BucketStatus" NOT NULL DEFAULT 'ACTIVE',
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "buckets_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "objects" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "bucket_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "current_version" BIGINT NOT NULL DEFAULT 1,
    "size_bytes" BIGINT NOT NULL,
    "content_type" TEXT NOT NULL DEFAULT 'application/octet-stream',
    "etag" TEXT,
    "checksum_sha256" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "status" "ObjectStatus" NOT NULL DEFAULT 'ACTIVE',
    "latest_upload_operation_id" TEXT,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "objects_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "upload_operations" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "bucket_id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "storage_policy_id" TEXT,
    "expected_bytes" BIGINT NOT NULL,
    "actual_bytes" BIGINT,
    "content_type" TEXT NOT NULL DEFAULT 'application/octet-stream',
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "expected_version" BIGINT,
    "if_none_match" BOOLEAN NOT NULL DEFAULT false,
    "target_version" BIGINT,
    "status" "UploadOperationStatus" NOT NULL DEFAULT 'INITIATED',
    "failure_code" TEXT,
    "failure_message" TEXT,
    "idempotency_key" TEXT,
    "created_by_id" TEXT,
    "completed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "upload_operations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "object_segments" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "bucket_id" TEXT NOT NULL,
    "object_id" TEXT,
    "upload_operation_id" TEXT NOT NULL,
    "storage_reservation_id" TEXT,
    "provider_connection_id" TEXT NOT NULL,
    "segment_index" INTEGER NOT NULL DEFAULT 0,
    "byte_offset" BIGINT NOT NULL DEFAULT 0,
    "size_bytes" BIGINT NOT NULL,
    "remote_object_key" TEXT,
    "remote_file_id" TEXT,
    "remote_etag" TEXT,
    "checksum_sha256" TEXT,
    "version" BIGINT,
    "is_current" BOOLEAN NOT NULL DEFAULT false,
    "status" "ObjectSegmentStatus" NOT NULL DEFAULT 'PENDING',
    "superseded_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "object_segments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "storage_reservations" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "bucket_id" TEXT NOT NULL,
    "upload_operation_id" TEXT NOT NULL,
    "storage_policy_id" TEXT,
    "pool_id" TEXT,
    "provider_connection_id" TEXT NOT NULL,
    "reserved_bytes" BIGINT NOT NULL,
    "status" "StorageReservationStatus" NOT NULL DEFAULT 'ACTIVE',
    "expires_at" TIMESTAMP(3) NOT NULL,
    "committed_at" TIMESTAMP(3),
    "released_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "storage_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_records" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "operation_type" TEXT NOT NULL,
    "scope_key" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "status" "IdempotencyStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "response_status_code" INTEGER,
    "response_body" JSONB,
    "upload_operation_id" TEXT,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "storage_policies_organization_id_mode_idx" ON "storage_policies"("organization_id", "mode");

-- CreateIndex
CREATE INDEX "storage_policies_project_id_organization_id_idx" ON "storage_policies"("project_id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "storage_policies_id_organization_id_key" ON "storage_policies"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "storage_policies_organization_id_name_key" ON "storage_policies"("organization_id", "name");

-- CreateIndex
CREATE INDEX "storage_policy_members_storage_policy_id_status_is_preferre_idx" ON "storage_policy_members"("storage_policy_id", "status", "is_preferred", "priority");

-- CreateIndex
CREATE INDEX "storage_policy_members_organization_id_provider_connection__idx" ON "storage_policy_members"("organization_id", "provider_connection_id");

-- CreateIndex
CREATE UNIQUE INDEX "storage_policy_members_storage_policy_id_provider_connectio_key" ON "storage_policy_members"("storage_policy_id", "provider_connection_id");

-- CreateIndex
CREATE INDEX "buckets_organization_id_status_idx" ON "buckets"("organization_id", "status");

-- CreateIndex
CREATE INDEX "buckets_project_id_organization_id_idx" ON "buckets"("project_id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "buckets_id_organization_id_key" ON "buckets"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "buckets_organization_id_name_key" ON "buckets"("organization_id", "name");

-- CreateIndex
CREATE INDEX "objects_organization_id_bucket_id_status_idx" ON "objects"("organization_id", "bucket_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "objects_id_organization_id_key" ON "objects"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "objects_bucket_id_key_key" ON "objects"("bucket_id", "key");

-- CreateIndex
CREATE INDEX "upload_operations_organization_id_bucket_id_key_status_idx" ON "upload_operations"("organization_id", "bucket_id", "key", "status");

-- CreateIndex
CREATE INDEX "upload_operations_status_updated_at_idx" ON "upload_operations"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "upload_operations_id_organization_id_key" ON "upload_operations"("id", "organization_id");

-- CreateIndex
CREATE INDEX "object_segments_object_id_version_is_current_idx" ON "object_segments"("object_id", "version", "is_current");

-- CreateIndex
CREATE INDEX "object_segments_organization_id_provider_connection_id_stat_idx" ON "object_segments"("organization_id", "provider_connection_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "object_segments_upload_operation_id_segment_index_key" ON "object_segments"("upload_operation_id", "segment_index");

-- CreateIndex
CREATE INDEX "storage_reservations_provider_connection_id_status_expires__idx" ON "storage_reservations"("provider_connection_id", "status", "expires_at");

-- CreateIndex
CREATE INDEX "storage_reservations_upload_operation_id_status_idx" ON "storage_reservations"("upload_operation_id", "status");

-- CreateIndex
CREATE INDEX "storage_reservations_status_expires_at_idx" ON "storage_reservations"("status", "expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "storage_reservations_id_organization_id_key" ON "storage_reservations"("id", "organization_id");

-- CreateIndex
CREATE INDEX "idempotency_records_expires_at_idx" ON "idempotency_records"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_records_organization_id_operation_type_scope_ke_key" ON "idempotency_records"("organization_id", "operation_type", "scope_key", "idempotency_key");

-- AddForeignKey
ALTER TABLE "storage_policies" ADD CONSTRAINT "storage_policies_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_policies" ADD CONSTRAINT "storage_policies_project_id_organization_id_fkey" FOREIGN KEY ("project_id", "organization_id") REFERENCES "projects"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_policies" ADD CONSTRAINT "storage_policies_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_policies" ADD CONSTRAINT "storage_policies_pinned_provider_connection_id_organizatio_fkey" FOREIGN KEY ("pinned_provider_connection_id", "organization_id") REFERENCES "storage_provider_connections"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_policies" ADD CONSTRAINT "storage_policies_preferred_pool_id_organization_id_fkey" FOREIGN KEY ("preferred_pool_id", "organization_id") REFERENCES "storage_pools"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_policy_members" ADD CONSTRAINT "storage_policy_members_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_policy_members" ADD CONSTRAINT "storage_policy_members_storage_policy_id_organization_id_fkey" FOREIGN KEY ("storage_policy_id", "organization_id") REFERENCES "storage_policies"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_policy_members" ADD CONSTRAINT "storage_policy_members_provider_connection_id_organization_fkey" FOREIGN KEY ("provider_connection_id", "organization_id") REFERENCES "storage_provider_connections"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "buckets" ADD CONSTRAINT "buckets_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "buckets" ADD CONSTRAINT "buckets_project_id_organization_id_fkey" FOREIGN KEY ("project_id", "organization_id") REFERENCES "projects"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "buckets" ADD CONSTRAINT "buckets_default_storage_policy_id_organization_id_fkey" FOREIGN KEY ("default_storage_policy_id", "organization_id") REFERENCES "storage_policies"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "buckets" ADD CONSTRAINT "buckets_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "objects" ADD CONSTRAINT "objects_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "objects" ADD CONSTRAINT "objects_bucket_id_organization_id_fkey" FOREIGN KEY ("bucket_id", "organization_id") REFERENCES "buckets"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "objects" ADD CONSTRAINT "objects_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "upload_operations" ADD CONSTRAINT "upload_operations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "upload_operations" ADD CONSTRAINT "upload_operations_bucket_id_organization_id_fkey" FOREIGN KEY ("bucket_id", "organization_id") REFERENCES "buckets"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "upload_operations" ADD CONSTRAINT "upload_operations_storage_policy_id_organization_id_fkey" FOREIGN KEY ("storage_policy_id", "organization_id") REFERENCES "storage_policies"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "upload_operations" ADD CONSTRAINT "upload_operations_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "object_segments" ADD CONSTRAINT "object_segments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "object_segments" ADD CONSTRAINT "object_segments_bucket_id_organization_id_fkey" FOREIGN KEY ("bucket_id", "organization_id") REFERENCES "buckets"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "object_segments" ADD CONSTRAINT "object_segments_object_id_organization_id_fkey" FOREIGN KEY ("object_id", "organization_id") REFERENCES "objects"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "object_segments" ADD CONSTRAINT "object_segments_upload_operation_id_organization_id_fkey" FOREIGN KEY ("upload_operation_id", "organization_id") REFERENCES "upload_operations"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "object_segments" ADD CONSTRAINT "object_segments_storage_reservation_id_organization_id_fkey" FOREIGN KEY ("storage_reservation_id", "organization_id") REFERENCES "storage_reservations"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "object_segments" ADD CONSTRAINT "object_segments_provider_connection_id_organization_id_fkey" FOREIGN KEY ("provider_connection_id", "organization_id") REFERENCES "storage_provider_connections"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_reservations" ADD CONSTRAINT "storage_reservations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_reservations" ADD CONSTRAINT "storage_reservations_bucket_id_organization_id_fkey" FOREIGN KEY ("bucket_id", "organization_id") REFERENCES "buckets"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_reservations" ADD CONSTRAINT "storage_reservations_upload_operation_id_organization_id_fkey" FOREIGN KEY ("upload_operation_id", "organization_id") REFERENCES "upload_operations"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_reservations" ADD CONSTRAINT "storage_reservations_storage_policy_id_organization_id_fkey" FOREIGN KEY ("storage_policy_id", "organization_id") REFERENCES "storage_policies"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_reservations" ADD CONSTRAINT "storage_reservations_pool_id_organization_id_fkey" FOREIGN KEY ("pool_id", "organization_id") REFERENCES "storage_pools"("id", "organization_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_reservations" ADD CONSTRAINT "storage_reservations_provider_connection_id_organization_i_fkey" FOREIGN KEY ("provider_connection_id", "organization_id") REFERENCES "storage_provider_connections"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "idempotency_records" ADD CONSTRAINT "idempotency_records_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
