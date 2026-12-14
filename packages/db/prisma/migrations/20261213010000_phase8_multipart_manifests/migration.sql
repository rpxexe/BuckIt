-- AlterEnum
ALTER TYPE "UploadOperationStatus" ADD VALUE 'ABORTED';

-- CreateEnum
CREATE TYPE "UploadMode" AS ENUM ('SINGLE', 'MULTIPART');

-- CreateEnum
CREATE TYPE "MultipartPartStatus" AS ENUM ('UPLOADING', 'UPLOADED', 'COMMITTED', 'SUPERSEDED', 'FAILED', 'ABORTED');

-- AlterTable
ALTER TABLE "upload_operations" ADD COLUMN "aborted_at" TIMESTAMP(3),
ADD COLUMN "upload_mode" "UploadMode" NOT NULL DEFAULT 'SINGLE';

-- CreateTable
CREATE TABLE "multipart_upload_parts" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "bucket_id" TEXT NOT NULL,
    "upload_operation_id" TEXT NOT NULL,
    "part_number" INTEGER NOT NULL,
    "attempt_id" TEXT NOT NULL,
    "size_bytes" BIGINT NOT NULL DEFAULT 0,
    "etag" TEXT NOT NULL DEFAULT '',
    "checksum_sha256" TEXT,
    "status" "MultipartPartStatus" NOT NULL DEFAULT 'UPLOADING',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "multipart_upload_parts_pkey" PRIMARY KEY ("id")
);

-- AlterTable
ALTER TABLE "object_segments" ADD COLUMN "multipart_upload_part_id" TEXT,
ADD COLUMN "part_number" INTEGER;

-- DropIndex
DROP INDEX IF EXISTS "object_segments_upload_operation_id_segment_index_key";

-- CreateIndex
CREATE UNIQUE INDEX "multipart_upload_parts_id_organization_id_key" ON "multipart_upload_parts"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "multipart_upload_parts_upload_operation_id_part_number_attempt_id_key" ON "multipart_upload_parts"("upload_operation_id", "part_number", "attempt_id");

-- CreateIndex
CREATE INDEX "multipart_upload_parts_upload_operation_id_part_number_status_idx" ON "multipart_upload_parts"("upload_operation_id", "part_number", "status");

-- CreateIndex
CREATE INDEX "multipart_upload_parts_organization_id_bucket_id_upload_operation_id_idx" ON "multipart_upload_parts"("organization_id", "bucket_id", "upload_operation_id");

-- CreateIndex
CREATE INDEX "object_segments_upload_operation_id_segment_index_idx" ON "object_segments"("upload_operation_id", "segment_index");

-- CreateIndex
CREATE INDEX "object_segments_multipart_upload_part_id_segment_index_idx" ON "object_segments"("multipart_upload_part_id", "segment_index");

-- AddForeignKey
ALTER TABLE "multipart_upload_parts" ADD CONSTRAINT "multipart_upload_parts_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "multipart_upload_parts" ADD CONSTRAINT "multipart_upload_parts_bucket_id_organization_id_fkey" FOREIGN KEY ("bucket_id", "organization_id") REFERENCES "buckets"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "multipart_upload_parts" ADD CONSTRAINT "multipart_upload_parts_upload_operation_id_organization_id_fkey" FOREIGN KEY ("upload_operation_id", "organization_id") REFERENCES "upload_operations"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "object_segments" ADD CONSTRAINT "object_segments_multipart_upload_part_id_organization_id_fkey" FOREIGN KEY ("multipart_upload_part_id", "organization_id") REFERENCES "multipart_upload_parts"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;
