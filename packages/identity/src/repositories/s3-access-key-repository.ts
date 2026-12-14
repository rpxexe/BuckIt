import type {
  OrganizationStatus,
  Prisma,
  ProjectStatus,
  RoleKey,
  S3AccessKey,
  S3AccessKeyStatus,
} from "@buckit/db";
import type { DbClient } from "./prisma.js";

export interface S3AccessKeyWithRelations extends S3AccessKey {
  organization: {
    id: string;
    name: string;
    slug: string;
    status: OrganizationStatus;
  };
  project: {
    id: string;
    status: ProjectStatus;
  } | null;
}

/**
 * Repository for tenant-scoped S3 access keys.
 */
export class S3AccessKeyRepository {
  async listByOrganization(
    db: DbClient,
    organizationId: string,
    projectId?: string,
  ): Promise<S3AccessKey[]> {
    return db.s3AccessKey.findMany({
      where: {
        organizationId,
        ...(projectId !== undefined ? { projectId } : {}),
      },
      orderBy: { createdAt: "desc" },
    });
  }

  async findById(db: DbClient, organizationId: string, keyId: string): Promise<S3AccessKey | null> {
    return db.s3AccessKey.findUnique({
      where: {
        id_organizationId: { id: keyId, organizationId },
      },
    });
  }

  async findByAccessKeyId(
    db: DbClient,
    accessKeyId: string,
  ): Promise<S3AccessKeyWithRelations | null> {
    return db.s3AccessKey.findUnique({
      where: { accessKeyId },
      include: {
        organization: {
          select: {
            id: true,
            name: true,
            slug: true,
            status: true,
          },
        },
        project: {
          select: {
            id: true,
            status: true,
          },
        },
      },
    });
  }

  async create(
    db: DbClient,
    data: {
      id: string;
      organizationId: string;
      projectId: string | null;
      name: string;
      description: string | null;
      accessKeyId: string;
      secretLast4: string;
      secretVerifierHash: string;
      secretMaterialEncrypted: Prisma.InputJsonValue;
      encryptionKeyId: string;
      roleKey: RoleKey;
      status?: S3AccessKeyStatus;
      expiresAt: Date | null;
      createdById: string;
    },
  ): Promise<S3AccessKey> {
    return db.s3AccessKey.create({
      data: {
        id: data.id,
        organizationId: data.organizationId,
        projectId: data.projectId,
        name: data.name,
        description: data.description,
        accessKeyId: data.accessKeyId,
        secretLast4: data.secretLast4,
        secretVerifierHash: data.secretVerifierHash,
        secretMaterialEncrypted: data.secretMaterialEncrypted,
        encryptionKeyId: data.encryptionKeyId,
        roleKey: data.roleKey,
        status: data.status ?? "ACTIVE",
        expiresAt: data.expiresAt,
        createdById: data.createdById,
      },
    });
  }

  async revoke(
    db: DbClient,
    organizationId: string,
    keyId: string,
    revokedById: string,
    revokedAt: Date,
  ): Promise<S3AccessKey> {
    return db.s3AccessKey.update({
      where: {
        id_organizationId: { id: keyId, organizationId },
      },
      data: {
        status: "REVOKED",
        revokedAt,
        revokedById,
      },
    });
  }

  async rotateEncryption(
    db: DbClient,
    organizationId: string,
    keyId: string,
    data: {
      secretMaterialEncrypted: Prisma.InputJsonValue;
      encryptionKeyId: string;
    },
  ): Promise<S3AccessKey> {
    return db.s3AccessKey.update({
      where: {
        id_organizationId: { id: keyId, organizationId },
      },
      data: {
        secretMaterialEncrypted: data.secretMaterialEncrypted,
        encryptionKeyId: data.encryptionKeyId,
      },
    });
  }

  async touchLastUsed(db: DbClient, keyId: string, usedAt: Date): Promise<void> {
    await db.s3AccessKey.update({
      where: { id: keyId },
      data: { lastUsedAt: usedAt },
    });
  }
}
