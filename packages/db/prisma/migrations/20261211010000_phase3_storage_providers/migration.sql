-- CreateEnum
CREATE TYPE "ProviderType" AS ENUM ('GOOGLE_DRIVE', 'S3_COMPATIBLE');

-- CreateEnum
CREATE TYPE "ProviderConnectionStatus" AS ENUM ('PENDING_OAUTH', 'CONNECTED', 'DEGRADED', 'DISCONNECTED', 'ERROR');

-- CreateTable
CREATE TABLE "storage_provider_connections" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "project_id" TEXT,
    "name" TEXT NOT NULL,
    "provider_type" "ProviderType" NOT NULL,
    "status" "ProviderConnectionStatus" NOT NULL DEFAULT 'PENDING_OAUTH',
    "public_config" JSONB NOT NULL DEFAULT '{}',
    "credentials_encrypted" JSONB,
    "encryption_key_id" TEXT,
    "token_expires_at" TIMESTAMP(3),
    "quota_total_bytes" BIGINT,
    "quota_used_bytes" BIGINT,
    "quota_available_bytes" BIGINT,
    "quota_synced_at" TIMESTAMP(3),
    "last_health_check_at" TIMESTAMP(3),
    "last_health_status" TEXT,
    "last_error_code" TEXT,
    "last_error_message" TEXT,
    "created_by_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "storage_provider_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_oauth_states" (
    "id" TEXT NOT NULL,
    "state_hash" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "project_id" TEXT,
    "connection_name" TEXT NOT NULL,
    "code_verifier_encrypted" JSONB NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_oauth_states_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "storage_provider_connections_organization_id_provider_type__idx" ON "storage_provider_connections"("organization_id", "provider_type", "status");

-- CreateIndex
CREATE INDEX "storage_provider_connections_project_id_organization_id_idx" ON "storage_provider_connections"("project_id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "storage_provider_connections_id_organization_id_key" ON "storage_provider_connections"("id", "organization_id");

-- CreateIndex
CREATE UNIQUE INDEX "storage_provider_connections_organization_id_name_key" ON "storage_provider_connections"("organization_id", "name");

-- CreateIndex
CREATE UNIQUE INDEX "provider_oauth_states_state_hash_key" ON "provider_oauth_states"("state_hash");

-- CreateIndex
CREATE INDEX "provider_oauth_states_organization_id_expires_at_idx" ON "provider_oauth_states"("organization_id", "expires_at");

-- AddForeignKey
ALTER TABLE "storage_provider_connections" ADD CONSTRAINT "storage_provider_connections_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_provider_connections" ADD CONSTRAINT "storage_provider_connections_project_id_organization_id_fkey" FOREIGN KEY ("project_id", "organization_id") REFERENCES "projects"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "storage_provider_connections" ADD CONSTRAINT "storage_provider_connections_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_oauth_states" ADD CONSTRAINT "provider_oauth_states_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_oauth_states" ADD CONSTRAINT "provider_oauth_states_project_id_organization_id_fkey" FOREIGN KEY ("project_id", "organization_id") REFERENCES "projects"("id", "organization_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "provider_oauth_states" ADD CONSTRAINT "provider_oauth_states_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

