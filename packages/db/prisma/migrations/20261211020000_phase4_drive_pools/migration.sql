-- CreateEnum
CREATE TYPE "PoolAllocationPolicy" AS ENUM ('MOST_AVAILABLE', 'ROUND_ROBIN', 'PRIORITY');

-- CreateEnum
CREATE TYPE "StoragePoolStatus" AS ENUM ('ACTIVE', 'PAUSED');

-- CreateEnum
CREATE TYPE "PoolMemberStatus" AS ENUM ('ACTIVE', 'DRAINING', 'DISABLED');

-- CreateEnum
CREATE TYPE "QuotaConfidence" AS ENUM ('HIGH', 'MEDIUM', 'LOW', 'STALE', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "QuotaReservationStatus" AS ENUM ('ACTIVE', 'COMMITTED', 'RELEASED', 'EXPIRED');

-- AlterTable
ALTER TABLE "storage_provider_connections" ADD COLUMN     "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "quota_confidence" "QuotaConfidence" NOT NULL DEFAULT 'UNKNOWN',
ADD COLUMN     "rate_limited_until" TIMESTAMP(3),
ADD COLUMN     "reserved_bytes" BIGINT NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "storage_pools" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "project_id" TEXT,
    "name" TEXT NOT NULL,
    "allocation_policy" "PoolAllocationPolicy" NOT NULL DEFAULT 'MOST_AVAILABLE',
    "status" "StoragePoolStatus" NOT NULL DEFAULT 'ACTIVE',
    "quota_stale_after_seconds" INTEGER NOT NULL DEFAULT 3600,
    "min_free_reserve_bytes" BIGINT NOT NULL DEFAULT 0,
    "round_robin_cursor" INTEGER NOT NULL DEFAULT 0,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "storage_pools_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "storage_pool_members" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "provider_connection_id" TEXT NOT NULL,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "weight" INTEGER NOT NULL DEFAULT 1,
    "status" "PoolMemberStatus" NOT NULL DEFAULT 'ACTIVE',
    "last_allocated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "storage_pool_members_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quota_reservations" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "pool_id" TEXT NOT NULL,
    "provider_connection_id" TEXT NOT NULL,
    "reserved_bytes" BIGINT NOT NULL,
    "status" "QuotaReservationStatus" NOT NULL DEFAULT 'ACTIVE',
    "purpose" TEXT NOT NULL DEFAULT 'allocation',
    "expires_at" TIMESTAMP(3) NOT NULL,
    "released_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quota_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "storage_pools_organization_id_status_idx" ON "storage_pools"("organization_id", "status");

-- CreateIndex
CREATE INDEX "storage_pools_project_id_organization_id_idx" ON "storage_pools"("project_id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "storage_pools_id_organization_id_key" ON "storage_pools"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "storage_pools_organization_id_name_key" ON "storage_pools"("organization_id", "name");

-- CreateIndex
CREATE INDEX "storage_pool_members_pool_id_status_priority_idx" ON "storage_pool_members"("pool_id", "status", "priority");

-- CreateIndex
CREATE INDEX "storage_pool_members_organization_id_provider_connection_id_idx" ON "storage_pool_members"("organization_id", "provider_connection_id");

-- CreateIndex
CREATE UNIQUE INDEX "storage_pool_members_pool_id_provider_connection_id_key" ON "storage_pool_members"("pool_id", "provider_connection_id");

-- CreateIndex
CREATE INDEX "quota_reservations_provider_connection_id_status_expires_at_idx" ON "quota_reservations"("provider_connection_id", "status", "expires_at");

-- CreateIndex
CREATE INDEX "quota_reservations_organization_id_pool_id_status_idx" ON "quota_reservations"("organization_id", "pool_id", "status");

-- CreateIndex
CREATE INDEX "quota_reservations_status_expires_at_idx" ON "quota_reservations"("status", "expires_at");

-- AddForeignKey
ALTER TABLE "storage_pools" ADD CONSTRAINT "storage_pools_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_pools" ADD CONSTRAINT "storage_pools_project_id_organization_id_fkey" FOREIGN KEY ("project_id", "organization_id") REFERENCES "projects"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_pools" ADD CONSTRAINT "storage_pools_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_pool_members" ADD CONSTRAINT "storage_pool_members_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_pool_members" ADD CONSTRAINT "storage_pool_members_pool_id_organization_id_fkey" FOREIGN KEY ("pool_id", "organization_id") REFERENCES "storage_pools"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_pool_members" ADD CONSTRAINT "storage_pool_members_provider_connection_id_organization_i_fkey" FOREIGN KEY ("provider_connection_id", "organization_id") REFERENCES "storage_provider_connections"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quota_reservations" ADD CONSTRAINT "quota_reservations_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quota_reservations" ADD CONSTRAINT "quota_reservations_pool_id_organization_id_fkey" FOREIGN KEY ("pool_id", "organization_id") REFERENCES "storage_pools"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "quota_reservations" ADD CONSTRAINT "quota_reservations_provider_connection_id_organization_id_fkey" FOREIGN KEY ("provider_connection_id", "organization_id") REFERENCES "storage_provider_connections"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

