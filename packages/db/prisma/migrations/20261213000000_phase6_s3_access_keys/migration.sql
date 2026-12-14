-- CreateEnum
CREATE TYPE "S3AccessKeyStatus" AS ENUM ('ACTIVE', 'REVOKED');

-- CreateTable
CREATE TABLE "s3_access_keys" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "project_id" TEXT,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "access_key_id" TEXT NOT NULL,
    "secret_last4" TEXT NOT NULL,
    "secret_verifier_hash" TEXT NOT NULL,
    "secret_material_encrypted" JSONB NOT NULL,
    "encryption_key_id" TEXT NOT NULL,
    "role_key" "RoleKey" NOT NULL DEFAULT 'MEMBER',
    "status" "S3AccessKeyStatus" NOT NULL DEFAULT 'ACTIVE',
    "expires_at" TIMESTAMP(3),
    "last_used_at" TIMESTAMP(3),
    "revoked_at" TIMESTAMP(3),
    "revoked_by_id" TEXT,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "s3_access_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "s3_access_keys_access_key_id_key" ON "s3_access_keys"("access_key_id");

-- CreateIndex
CREATE UNIQUE INDEX "s3_access_keys_id_organization_id_key" ON "s3_access_keys"("id", "organization_id");

-- CreateIndex
CREATE INDEX "s3_access_keys_organization_id_status_idx" ON "s3_access_keys"("organization_id", "status");

-- CreateIndex
CREATE INDEX "s3_access_keys_project_id_organization_id_idx" ON "s3_access_keys"("project_id", "organization_id");

-- AddForeignKey
ALTER TABLE "s3_access_keys" ADD CONSTRAINT "s3_access_keys_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "s3_access_keys" ADD CONSTRAINT "s3_access_keys_project_id_organization_id_fkey" FOREIGN KEY ("project_id", "organization_id") REFERENCES "projects"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "s3_access_keys" ADD CONSTRAINT "s3_access_keys_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "s3_access_keys" ADD CONSTRAINT "s3_access_keys_revoked_by_id_fkey" FOREIGN KEY ("revoked_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
