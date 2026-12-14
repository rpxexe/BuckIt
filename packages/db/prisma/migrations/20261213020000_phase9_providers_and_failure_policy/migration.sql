-- AlterEnum
ALTER TYPE "ProviderType" ADD VALUE 'AWS_S3';
ALTER TYPE "ProviderType" ADD VALUE 'CLOUDFLARE_R2';
ALTER TYPE "ProviderType" ADD VALUE 'MINIO';

-- CreateEnum
CREATE TYPE "PlacementFailurePolicy" AS ENUM ('FAIL_FAST', 'FALLBACK_TO_SECONDARY');

-- AlterTable
ALTER TABLE "storage_policies" ADD COLUMN "failure_policy" "PlacementFailurePolicy" NOT NULL DEFAULT 'FALLBACK_TO_SECONDARY';
