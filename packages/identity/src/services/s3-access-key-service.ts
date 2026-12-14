import { randomUUID } from "node:crypto";
import {
  decryptSigV4DerivationMaterial,
  encryptSigV4DerivationMaterial,
  generateS3AccessKeyPair,
  rotateEnvelopeKey,
  type KeyManagementProvider,
} from "@buckit/crypto";
import {
  PERMISSIONS,
  SYSTEM_ROLE_MAP,
  type BuckItPrismaClient,
  type Permission,
  type RoleKey,
  type S3AccessKey,
  type S3AccessKeyStatus,
} from "@buckit/db";
import { AuditEventRepository } from "../audit.js";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors.js";
import { MembershipRepository } from "../repositories/membership-repository.js";
import { isPrismaUniqueViolation, runInTransaction } from "../repositories/prisma.js";
import { ProjectRepository } from "../repositories/project-repository.js";
import { S3AccessKeyRepository } from "../repositories/s3-access-key-repository.js";
import { createS3AccessKeyInputSchema, uuidSchema, validateInput } from "../schemas.js";
import { auditActorFields, type AuthenticatedActor } from "./actor.js";
import { requireActiveOrgMembership } from "./auth-context.js";

export interface SanitizedS3AccessKey {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  description: string | null;
  accessKeyId: string;
  secretLast4: string;
  encryptionKeyId: string;
  roleKey: RoleKey;
  status: S3AccessKeyStatus;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  revokedById: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface IssuedS3AccessKeyResult {
  accessKey: SanitizedS3AccessKey;
  secretAccessKey: string;
}

export interface S3AccessKeyPrincipal {
  id: string;
  accessKeyId: string;
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  projectId: string | null;
  roleKey: RoleKey;
  permissions: readonly Permission[];
  derivationKey: Buffer;
}

export type S3AccessKeyResolutionResult =
  | { ok: true; principal: S3AccessKeyPrincipal }
  | {
      ok: false;
      reason:
        | "NOT_FOUND"
        | "REVOKED"
        | "EXPIRED"
        | "ORG_SUSPENDED"
        | "PROJECT_ARCHIVED"
        | "DECRYPT_FAILED";
    };

export function toSanitizedS3AccessKey(row: S3AccessKey): SanitizedS3AccessKey {
  return {
    id: row.id,
    organizationId: row.organizationId,
    projectId: row.projectId,
    name: row.name,
    description: row.description,
    accessKeyId: row.accessKeyId,
    secretLast4: row.secretLast4,
    encryptionKeyId: row.encryptionKeyId,
    roleKey: row.roleKey,
    status: row.status,
    expiresAt: row.expiresAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
    revokedById: row.revokedById,
    createdById: row.createdById,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function buildS3AccessKeyAad(organizationId: string, keyRecordId: string): string {
  return `s3-access-key:${organizationId}:${keyRecordId}`;
}

export interface S3AccessKeyServiceDeps {
  prisma: BuckItPrismaClient;
  kms: KeyManagementProvider;
  accessKeyRepo?: S3AccessKeyRepository;
  membershipRepo?: MembershipRepository;
  projectRepo?: ProjectRepository;
  auditRepo?: AuditEventRepository;
}

export class S3AccessKeyService {
  private readonly prisma: BuckItPrismaClient;
  private readonly kms: KeyManagementProvider;
  private readonly accessKeyRepo: S3AccessKeyRepository;
  private readonly membershipRepo: MembershipRepository;
  private readonly projectRepo: ProjectRepository;
  private readonly auditRepo: AuditEventRepository;

  constructor(deps: S3AccessKeyServiceDeps) {
    this.prisma = deps.prisma;
    this.kms = deps.kms;
    this.accessKeyRepo = deps.accessKeyRepo ?? new S3AccessKeyRepository();
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.projectRepo = deps.projectRepo ?? new ProjectRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
  }

  async listAccessKeys(
    actor: AuthenticatedActor,
    organizationId: string,
    projectId?: string,
  ): Promise<SanitizedS3AccessKey[]> {
    const orgId = validateInput(uuidSchema, organizationId);
    const scopedProjectId =
      projectId !== undefined ? validateInput(uuidSchema, projectId) : undefined;
    await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      orgId,
      PERMISSIONS.ACCESS_KEY_READ,
    );

    const rows = await this.accessKeyRepo.listByOrganization(this.prisma, orgId, scopedProjectId);
    return rows.map(toSanitizedS3AccessKey);
  }

  async getAccessKey(
    actor: AuthenticatedActor,
    organizationId: string,
    keyId: string,
  ): Promise<SanitizedS3AccessKey> {
    const orgId = validateInput(uuidSchema, organizationId);
    const id = validateInput(uuidSchema, keyId);
    await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      orgId,
      PERMISSIONS.ACCESS_KEY_READ,
    );

    const row = await this.accessKeyRepo.findById(this.prisma, orgId, id);
    if (!row) {
      throw new NotFoundError("S3 access key not found");
    }
    return toSanitizedS3AccessKey(row);
  }

  /**
   * Issues a new S3 access key pair. The plaintext secretAccessKey is returned
   * once in the response and never persisted; only an irreversible SigV4
   * derivation key inside an envelope-encrypted payload and a SHA-256 verifier
   * hash are stored.
   */
  async createAccessKey(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<IssuedS3AccessKeyResult> {
    const orgId = validateInput(uuidSchema, organizationId);
    const input = validateInput(createS3AccessKeyInputSchema, rawInput);
    const keyRecordId = randomUUID();
    const generated = generateS3AccessKeyPair();

    try {
      const created = await runInTransaction(this.prisma, async (tx) => {
        const context = await requireActiveOrgMembership(
          tx,
          this.membershipRepo,
          actor,
          orgId,
          PERMISSIONS.ACCESS_KEY_CREATE,
        );

        const actorRank = SYSTEM_ROLE_MAP[context.role.key].rank;
        const targetRank = SYSTEM_ROLE_MAP[input.roleKey].rank;
        if (targetRank > actorRank) {
          throw new ForbiddenError(
            `Cannot issue an access key with role ${input.roleKey} exceeding your role ${context.role.key}`,
          );
        }

        if (input.projectId) {
          const project = await this.projectRepo.findById(tx, orgId, input.projectId);
          if (!project) {
            throw new NotFoundError("Project not found in organization");
          }
          if (project.status !== "ACTIVE") {
            throw new ConflictError("Cannot bind S3 access key to an archived project");
          }
        }

        const aad = buildS3AccessKeyAad(orgId, keyRecordId);
        const envelope = await encryptSigV4DerivationMaterial(
          this.kms,
          generated.derivationKey,
          aad,
        );

        const row = await this.accessKeyRepo.create(tx, {
          id: keyRecordId,
          organizationId: orgId,
          projectId: input.projectId ?? null,
          name: input.name,
          description: input.description ?? null,
          accessKeyId: generated.accessKeyId,
          secretLast4: generated.secretLast4,
          secretVerifierHash: generated.secretVerifierHash,
          secretMaterialEncrypted: envelope,
          encryptionKeyId: envelope.keyId,
          roleKey: input.roleKey,
          expiresAt: input.expiresAt ?? null,
          createdById: actor.userId,
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: orgId,
          action: "s3_access_key.created",
          targetType: "s3_access_key",
          targetId: row.id,
          metadata: {
            accessKeyId: row.accessKeyId,
            roleKey: row.roleKey,
            projectId: row.projectId,
            expiresAt: row.expiresAt?.toISOString() ?? null,
          },
        });

        return row;
      });

      return {
        accessKey: toSanitizedS3AccessKey(created),
        secretAccessKey: generated.secretAccessKey,
      };
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("Access key ID collision; please retry");
      }
      throw error;
    } finally {
      generated.derivationKey.fill(0);
    }
  }

  async revokeAccessKey(
    actor: AuthenticatedActor,
    organizationId: string,
    keyId: string,
  ): Promise<SanitizedS3AccessKey> {
    const orgId = validateInput(uuidSchema, organizationId);
    const id = validateInput(uuidSchema, keyId);

    return runInTransaction(this.prisma, async (tx) => {
      const context = await requireActiveOrgMembership(
        tx,
        this.membershipRepo,
        actor,
        orgId,
        PERMISSIONS.ACCESS_KEY_REVOKE,
      );

      const existing = await this.accessKeyRepo.findById(tx, orgId, id);
      if (!existing) {
        throw new NotFoundError("S3 access key not found");
      }

      if (SYSTEM_ROLE_MAP[existing.roleKey].rank > SYSTEM_ROLE_MAP[context.role.key].rank) {
        throw new ForbiddenError(
          `Cannot revoke an access key with role ${existing.roleKey} exceeding your role ${context.role.key}`,
        );
      }

      if (existing.status === "REVOKED") {
        return toSanitizedS3AccessKey(existing);
      }

      const revoked = await this.accessKeyRepo.revoke(tx, orgId, id, actor.userId, new Date());

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: orgId,
        action: "s3_access_key.revoked",
        targetType: "s3_access_key",
        targetId: revoked.id,
        metadata: {
          accessKeyId: revoked.accessKeyId,
          roleKey: revoked.roleKey,
        },
      });

      return toSanitizedS3AccessKey(revoked);
    });
  }

  async rotateAccessKeyEncryption(
    actor: AuthenticatedActor,
    organizationId: string,
    keyId: string,
  ): Promise<SanitizedS3AccessKey> {
    const orgId = validateInput(uuidSchema, organizationId);
    const id = validateInput(uuidSchema, keyId);

    return runInTransaction(this.prisma, async (tx) => {
      const context = await requireActiveOrgMembership(
        tx,
        this.membershipRepo,
        actor,
        orgId,
        PERMISSIONS.ACCESS_KEY_CREATE,
      );

      const existing = await this.accessKeyRepo.findById(tx, orgId, id);
      if (!existing) {
        throw new NotFoundError("S3 access key not found");
      }

      if (SYSTEM_ROLE_MAP[existing.roleKey].rank > SYSTEM_ROLE_MAP[context.role.key].rank) {
        throw new ForbiddenError(
          `Cannot rotate an access key with role ${existing.roleKey} exceeding your role ${context.role.key}`,
        );
      }

      const aad = buildS3AccessKeyAad(orgId, existing.id);
      const rotatedEnvelope = await rotateEnvelopeKey(
        this.kms,
        existing.secretMaterialEncrypted,
        aad,
      );

      const updated = await this.accessKeyRepo.rotateEncryption(tx, orgId, id, {
        secretMaterialEncrypted: rotatedEnvelope,
        encryptionKeyId: rotatedEnvelope.keyId,
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: orgId,
        action: "s3_access_key.key_rotated",
        targetType: "s3_access_key",
        targetId: updated.id,
        metadata: {
          accessKeyId: updated.accessKeyId,
          previousKeyId: existing.encryptionKeyId,
          newKeyId: updated.encryptionKeyId,
        },
      });

      return toSanitizedS3AccessKey(updated);
    });
  }

  /**
   * Resolves an access key ID for SigV4 verification on the S3 gateway data plane.
   * Callers should zero `principal.derivationKey` in a `finally` block after verifying.
   */
  async resolveForSigV4(
    accessKeyId: string,
    now = new Date(),
  ): Promise<S3AccessKeyResolutionResult> {
    const row = await this.accessKeyRepo.findByAccessKeyId(this.prisma, accessKeyId);
    if (!row) {
      return { ok: false, reason: "NOT_FOUND" };
    }
    if (row.status === "REVOKED") {
      return { ok: false, reason: "REVOKED" };
    }
    if (row.expiresAt !== null && row.expiresAt.getTime() <= now.getTime()) {
      return { ok: false, reason: "EXPIRED" };
    }
    if (row.organization.status !== "ACTIVE") {
      return { ok: false, reason: "ORG_SUSPENDED" };
    }
    if (row.project !== null && row.project.status !== "ACTIVE") {
      return { ok: false, reason: "PROJECT_ARCHIVED" };
    }

    const aad = buildS3AccessKeyAad(row.organizationId, row.id);
    let derivationKey: Buffer;
    try {
      derivationKey = await decryptSigV4DerivationMaterial(
        this.kms,
        row.secretMaterialEncrypted,
        aad,
      );
    } catch {
      return { ok: false, reason: "DECRYPT_FAILED" };
    }

    return {
      ok: true,
      principal: {
        id: row.id,
        accessKeyId: row.accessKeyId,
        organizationId: row.organizationId,
        organizationName: row.organization.name,
        organizationSlug: row.organization.slug,
        projectId: row.projectId,
        roleKey: row.roleKey,
        permissions: SYSTEM_ROLE_MAP[row.roleKey].permissions,
        derivationKey,
      },
    };
  }

  async markUsed(keyRecordId: string, usedAt = new Date()): Promise<void> {
    await this.accessKeyRepo.touchLastUsed(this.prisma, keyRecordId, usedAt);
  }
}
