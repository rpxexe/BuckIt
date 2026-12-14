import type {
  Prisma,
  ProviderConnectionStatus,
  ProviderOAuthState,
  ProviderType,
  QuotaConfidence,
  StorageProviderConnection,
} from "@buckit/db";
import type { DbClient } from "@buckit/identity";

export class ProviderConnectionRepository {
  async listByOrganization(
    db: DbClient,
    organizationId: string,
  ): Promise<StorageProviderConnection[]> {
    return db.storageProviderConnection.findMany({
      where: { organizationId },
      orderBy: { createdAt: "asc" },
    });
  }

  async findById(
    db: DbClient,
    organizationId: string,
    connectionId: string,
  ): Promise<StorageProviderConnection | null> {
    return db.storageProviderConnection.findUnique({
      where: {
        id_organizationId: { id: connectionId, organizationId },
      },
    });
  }

  async create(
    db: DbClient,
    organizationId: string,
    data: {
      id?: string | undefined;
      projectId?: string | null | undefined;
      name: string;
      providerType: ProviderType;
      status: ProviderConnectionStatus;
      publicConfig: Prisma.InputJsonValue;
      credentialsEncrypted?: Prisma.InputJsonValue | undefined;
      encryptionKeyId?: string | null | undefined;
      tokenExpiresAt?: Date | null | undefined;
      quotaTotalBytes?: bigint | null | undefined;
      quotaUsedBytes?: bigint | null | undefined;
      quotaAvailableBytes?: bigint | null | undefined;
      quotaSyncedAt?: Date | null | undefined;
      quotaConfidence?: QuotaConfidence | undefined;
      lastHealthCheckAt?: Date | null | undefined;
      lastHealthStatus?: string | null | undefined;
      lastErrorCode?: string | null | undefined;
      lastErrorMessage?: string | null | undefined;
      rateLimitedUntil?: Date | null | undefined;
      consecutiveFailures?: number | undefined;
      createdById: string;
    },
  ): Promise<StorageProviderConnection> {
    return db.storageProviderConnection.create({
      data: {
        ...(data.id !== undefined ? { id: data.id } : {}),
        organizationId,
        projectId: data.projectId ?? null,
        name: data.name,
        providerType: data.providerType,
        status: data.status,
        publicConfig: data.publicConfig,
        ...(data.credentialsEncrypted !== undefined
          ? { credentialsEncrypted: data.credentialsEncrypted }
          : {}),
        encryptionKeyId: data.encryptionKeyId ?? null,
        tokenExpiresAt: data.tokenExpiresAt ?? null,
        quotaTotalBytes: data.quotaTotalBytes ?? null,
        quotaUsedBytes: data.quotaUsedBytes ?? null,
        quotaAvailableBytes: data.quotaAvailableBytes ?? null,
        quotaSyncedAt: data.quotaSyncedAt ?? null,
        ...(data.quotaConfidence !== undefined ? { quotaConfidence: data.quotaConfidence } : {}),
        lastHealthCheckAt: data.lastHealthCheckAt ?? null,
        lastHealthStatus: data.lastHealthStatus ?? null,
        lastErrorCode: data.lastErrorCode ?? null,
        lastErrorMessage: data.lastErrorMessage ?? null,
        ...(data.rateLimitedUntil !== undefined ? { rateLimitedUntil: data.rateLimitedUntil } : {}),
        ...(data.consecutiveFailures !== undefined
          ? { consecutiveFailures: data.consecutiveFailures }
          : {}),
        createdById: data.createdById,
      },
    });
  }

  async update(
    db: DbClient,
    organizationId: string,
    connectionId: string,
    data: Prisma.StorageProviderConnectionUncheckedUpdateInput,
  ): Promise<StorageProviderConnection> {
    return db.storageProviderConnection.update({
      where: {
        id_organizationId: { id: connectionId, organizationId },
      },
      data,
    });
  }
}

export class ProviderOAuthStateRepository {
  async create(
    db: DbClient,
    data: {
      stateHash: string;
      organizationId: string;
      projectId?: string | null | undefined;
      connectionName: string;
      codeVerifierEncrypted: Prisma.InputJsonValue;
      createdById: string;
      expiresAt: Date;
    },
  ): Promise<ProviderOAuthState> {
    return db.providerOAuthState.create({
      data: {
        stateHash: data.stateHash,
        organizationId: data.organizationId,
        projectId: data.projectId ?? null,
        connectionName: data.connectionName,
        codeVerifierEncrypted: data.codeVerifierEncrypted,
        createdById: data.createdById,
        expiresAt: data.expiresAt,
      },
    });
  }

  /**
   * Atomically consumes an unexpired, unconsumed OAuth state owned by the initiating user.
   */
  async consumeValidState(
    db: DbClient,
    params: {
      stateHash: string;
      userId: string;
      organizationId?: string | undefined;
      now?: Date | undefined;
    },
  ): Promise<ProviderOAuthState | null> {
    const now = params.now ?? new Date();
    const updated = await db.providerOAuthState.updateMany({
      where: {
        stateHash: params.stateHash,
        createdById: params.userId,
        ...(params.organizationId !== undefined ? { organizationId: params.organizationId } : {}),
        consumedAt: null,
        expiresAt: { gt: now },
      },
      data: {
        consumedAt: now,
      },
    });

    if (updated.count === 0) {
      return null;
    }

    return db.providerOAuthState.findUnique({
      where: { stateHash: params.stateHash },
    });
  }
}
