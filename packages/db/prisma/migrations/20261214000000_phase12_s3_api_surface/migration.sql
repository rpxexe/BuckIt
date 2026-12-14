-- CreateEnum
CREATE TYPE "BucketVersioningStatus" AS ENUM ('DISABLED', 'ENABLED', 'SUSPENDED');

-- AlterTable
ALTER TABLE "buckets"
ADD COLUMN "versioning_status" "BucketVersioningStatus" NOT NULL DEFAULT 'DISABLED',
ADD COLUMN "cors_rules" JSONB,
ADD COLUMN "bucket_policy" JSONB,
ADD COLUMN "lifecycle_rules" JSONB;

-- AlterTable
ALTER TABLE "objects"
ADD COLUMN "latest_version_id" TEXT,
ADD COLUMN "tags" JSONB NOT NULL DEFAULT '{}';

-- CreateTable
CREATE TABLE "object_versions" (
  "id" TEXT NOT NULL,
  "organization_id" TEXT NOT NULL,
  "bucket_id" TEXT NOT NULL,
  "object_id" TEXT NOT NULL,
  "key" TEXT NOT NULL,
  "version_number" BIGINT NOT NULL,
  "s3_version_id" TEXT NOT NULL,
  "is_delete_marker" BOOLEAN NOT NULL DEFAULT false,
  "is_latest" BOOLEAN NOT NULL DEFAULT true,
  "size_bytes" BIGINT NOT NULL DEFAULT 0,
  "content_type" TEXT NOT NULL DEFAULT 'application/octet-stream',
  "etag" TEXT,
  "checksum_sha256" TEXT,
  "metadata" JSONB NOT NULL DEFAULT '{}',
  "tags" JSONB NOT NULL DEFAULT '{}',
  "upload_operation_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "object_versions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "object_versions_bucket_id_key_s3_version_id_key" ON "object_versions"("bucket_id", "key", "s3_version_id");

-- CreateIndex
CREATE UNIQUE INDEX "object_versions_object_id_version_number_key" ON "object_versions"("object_id", "version_number");

-- CreateIndex
CREATE INDEX "object_versions_organization_id_bucket_id_key_is_latest_idx" ON "object_versions"("organization_id", "bucket_id", "key", "is_latest");

-- CreateIndex
CREATE INDEX "object_versions_bucket_id_is_latest_created_at_idx" ON "object_versions"("bucket_id", "is_latest", "created_at");

-- AddForeignKey
ALTER TABLE "object_versions" ADD CONSTRAINT "object_versions_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "object_versions" ADD CONSTRAINT "object_versions_bucket_id_organization_id_fkey" FOREIGN KEY ("bucket_id", "organization_id") REFERENCES "buckets"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "object_versions" ADD CONSTRAINT "object_versions_object_id_organization_id_fkey" FOREIGN KEY ("object_id", "organization_id") REFERENCES "objects"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;
