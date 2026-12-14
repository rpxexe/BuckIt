import {
  PERMISSIONS,
  Prisma,
  type BuckItPrismaClient,
  type ObjectSegment,
  type PlacementFailurePolicy,
  type PoolAllocationPolicy,
  type PoolMemberStatus,
  type ProviderType,
  type QuotaConfidence,
  type StoragePolicy,
  type StoragePolicyMember,
  type StoragePolicyMode,
  type StoragePool,
  type StoragePoolMember,
  type StorageProviderConnection,
  type StorageReservation,
} from "@buckit/db";
import {
  AuditEventRepository,
  ConflictError,
  MembershipRepository,
  NotFoundError,
  ProjectRepository,
  ValidationError,
  auditActorFields,
  isPrismaRecordNotFound,
  isPrismaUniqueViolation,
  requireActiveOrgMembership,
  runInTransaction,
  uuidSchema,
  validateInput,
  type AuthenticatedActor,
  type DbClient,
} from "@buckit/identity";
import {
  PERSONAL_DRIVE_CAPACITY_DISCLAIMER,
  ProviderConnectionRepository,
  evaluateQuotaSnapshot,
  isS3ProviderType,
  toSanitizedConnection,
  type SanitizedProviderConnection,
} from "@buckit/providers";
import { PlacementError } from "./errors.js";
import {
  createStoragePolicyInputSchema,
  policyGroupMemberInputSchema,
  updatePolicyGroupMemberInputSchema,
  updateStoragePolicyInputSchema,
} from "./schemas.js";

export type PolicyMemberWithConnection = StoragePolicyMember & {
  providerConnection: StorageProviderConnection;
};

export type StoragePolicyWithDetails = StoragePolicy & {
  pinnedProviderConnection: StorageProviderConnection | null;
  preferredPool:
    | (StoragePool & {
        members: Array<StoragePoolMember & { providerConnection: StorageProviderConnection }>;
      })
    | null;
  members: PolicyMemberWithConnection[];
};

export interface SanitizedPolicyMember {
  id: string;
  storagePolicyId: string;
  providerConnectionId: string;
  priority: number;
  weight: number;
  isPreferred: boolean;
  status: PoolMemberStatus;
  lastAllocatedAt: Date | null;
  connection: SanitizedProviderConnection;
}

export interface SanitizedStoragePolicy {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  description: string | null;
  isDefault: boolean;
  mode: StoragePolicyMode;
  allocationPolicy: PoolAllocationPolicy;
  pinnedProviderConnectionId: string | null;
  preferredPoolId: string | null;
  quotaStaleAfterSeconds: number;
  minFreeReserveBytes: string;
  allowStaleQuota: boolean;
  failurePolicy: PlacementFailurePolicy;
  roundRobinCursor: number;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
  members: SanitizedPolicyMember[];
}

export interface PlacementReservationResult {
  policy: SanitizedStoragePolicy;
  reservation: StorageReservation;
  segment: ObjectSegment;
  selectedConnection: SanitizedProviderConnection;
  connectionRow: StorageProviderConnection;
  usedFallback: boolean;
  usedStaleQuota: boolean;
  quotaConfidenceAtPlacement: QuotaConfidence;
  isCapacityGuaranteed: boolean;
  disclaimer: string | null;
}

type PlacementExclusionReason =
  | "POOL_PAUSED"
  | "MEMBER_INACTIVE"
  | "PROVIDER_TYPE_MISMATCH"
  | "DISCONNECTED"
  | "OAUTH_ERROR"
  | "RATE_LIMITED"
  | "QUOTA_UNKNOWN"
  | "STALE_QUOTA"
  | "INSUFFICIENT_CAPACITY";

interface EvaluatedPlacementCandidate {
  memberId: string | null;
  poolMemberId: string | null;
  connection: StorageProviderConnection;
  priority: number;
  weight: number;
  isPreferred: boolean;
  eligible: boolean;
  exclusionReason: PlacementExclusionReason | null;
  effectiveAvailable: bigint | null;
  confidence: QuotaConfidence;
  isStale: boolean;
  stableSortKey: string;
}

function isPrismaForeignKeyViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2003";
}

function toSanitizedPolicy(
  policy: StoragePolicyWithDetails,
  now = new Date(),
): SanitizedStoragePolicy {
  return {
    id: policy.id,
    organizationId: policy.organizationId,
    projectId: policy.projectId,
    name: policy.name,
    description: policy.description,
    isDefault: policy.isDefault,
    mode: policy.mode,
    allocationPolicy: policy.allocationPolicy,
    pinnedProviderConnectionId: policy.pinnedProviderConnectionId,
    preferredPoolId: policy.preferredPoolId,
    quotaStaleAfterSeconds: policy.quotaStaleAfterSeconds,
    minFreeReserveBytes: policy.minFreeReserveBytes.toString(),
    allowStaleQuota: policy.allowStaleQuota,
    failurePolicy: policy.failurePolicy,
    roundRobinCursor: policy.roundRobinCursor,
    createdById: policy.createdById,
    createdAt: policy.createdAt,
    updatedAt: policy.updatedAt,
    members: policy.members.map((m) => ({
      id: m.id,
      storagePolicyId: m.storagePolicyId,
      providerConnectionId: m.providerConnectionId,
      priority: m.priority,
      weight: m.weight,
      isPreferred: m.isPreferred,
      status: m.status,
      lastAllocatedAt: m.lastAllocatedAt,
      connection: toSanitizedConnection(m.providerConnection, policy.quotaStaleAfterSeconds, now),
    })),
  };
}

function evaluateCandidateEligibility(params: {
  conn: StorageProviderConnection;
  memberStatus: PoolMemberStatus;
  memberId: string | null;
  poolMemberId: string | null;
  priority: number;
  weight: number;
  isPreferred: boolean;
  requiredBytes: bigint;
  staleAfterSeconds: number;
  minFreeReserveBytes: bigint;
  allowStaleQuota: boolean;
  providerTypeFilter?: ProviderType | undefined;
  stableSortKey: string;
  now: Date;
}): EvaluatedPlacementCandidate {
  const { conn } = params;
  const quota = evaluateQuotaSnapshot({
    providerType: conn.providerType,
    status: conn.status,
    quotaTotalBytes: conn.quotaTotalBytes,
    quotaUsedBytes: conn.quotaUsedBytes,
    quotaAvailableBytes: conn.quotaAvailableBytes,
    reservedBytes: conn.reservedBytes,
    quotaSyncedAt: conn.quotaSyncedAt,
    rateLimitedUntil: conn.rateLimitedUntil,
    staleAfterSeconds: params.staleAfterSeconds,
    minFreeReserveBytes: params.minFreeReserveBytes,
    now: params.now,
  });

  const makeExcluded = (
    reason: PlacementExclusionReason,
    effectiveAvailable: bigint | null = quota.effectiveEstimatedAvailableBytes,
    confidence: QuotaConfidence = quota.confidence,
    isStale = quota.isStale,
  ): EvaluatedPlacementCandidate => ({
    memberId: params.memberId,
    poolMemberId: params.poolMemberId,
    connection: conn,
    priority: params.priority,
    weight: params.weight,
    isPreferred: params.isPreferred,
    eligible: false,
    exclusionReason: reason,
    effectiveAvailable,
    confidence,
    isStale,
    stableSortKey: params.stableSortKey,
  });

  if (params.memberStatus !== "ACTIVE") {
    return makeExcluded("MEMBER_INACTIVE");
  }
  if (params.providerTypeFilter && conn.providerType !== params.providerTypeFilter) {
    return makeExcluded("PROVIDER_TYPE_MISMATCH");
  }
  if (conn.status === "DISCONNECTED" || conn.status === "PENDING_OAUTH") {
    return makeExcluded("DISCONNECTED", null, "UNKNOWN", true);
  }
  if (quota.isRateLimited) {
    return makeExcluded("RATE_LIMITED");
  }
  if (conn.status === "ERROR" || conn.status === "DEGRADED") {
    return makeExcluded("OAUTH_ERROR", null, quota.confidence, quota.isStale);
  }

  // S3-family providers (AWS S3, Cloudflare R2, MinIO, S3-compatible) declare supportsQuota=false.
  if (isS3ProviderType(conn.providerType)) {
    return {
      memberId: params.memberId,
      poolMemberId: params.poolMemberId,
      connection: conn,
      priority: params.priority,
      weight: params.weight,
      isPreferred: params.isPreferred,
      eligible: true,
      exclusionReason: null,
      effectiveAvailable: null,
      confidence: "UNKNOWN",
      isStale: false,
      stableSortKey: params.stableSortKey,
    };
  }

  // GOOGLE_DRIVE enforces quota observation freshness and free headroom.
  if (quota.effectiveEstimatedAvailableBytes === null || conn.quotaSyncedAt === null) {
    return makeExcluded("QUOTA_UNKNOWN", null, "UNKNOWN", true);
  }
  if (quota.isStale && !params.allowStaleQuota) {
    return makeExcluded(
      "STALE_QUOTA",
      quota.effectiveEstimatedAvailableBytes,
      quota.confidence,
      true,
    );
  }
  if (quota.effectiveEstimatedAvailableBytes < params.requiredBytes) {
    return makeExcluded("INSUFFICIENT_CAPACITY");
  }

  return {
    memberId: params.memberId,
    poolMemberId: params.poolMemberId,
    connection: conn,
    priority: params.priority,
    weight: params.weight,
    isPreferred: params.isPreferred,
    eligible: true,
    exclusionReason: null,
    effectiveAvailable: quota.effectiveEstimatedAvailableBytes,
    confidence: quota.confidence,
    isStale: quota.isStale,
    stableSortKey: params.stableSortKey,
  };
}

function sortByPolicy(
  candidates: EvaluatedPlacementCandidate[],
  allocationPolicy: PoolAllocationPolicy,
): EvaluatedPlacementCandidate {
  const sorted = [...candidates].sort((a, b) => {
    // Health-aware allocation: prefer connections with fewer consecutive health failures.
    if (a.connection.consecutiveFailures !== b.connection.consecutiveFailures) {
      return a.connection.consecutiveFailures - b.connection.consecutiveFailures;
    }

    if (allocationPolicy === "PRIORITY") {
      if (a.priority !== b.priority) {
        return a.priority - b.priority;
      }
      const availA = a.effectiveAvailable ?? -1n;
      const availB = b.effectiveAvailable ?? -1n;
      if (availB > availA) return 1;
      if (availB < availA) return -1;
      return a.stableSortKey.localeCompare(b.stableSortKey);
    }

    // MOST_AVAILABLE (default comparator): known Drive capacities sort descending;
    // unknown-quota S3 providers follow after explicit-capacity matches within the same tier.
    const availA = a.effectiveAvailable ?? -1n;
    const availB = b.effectiveAvailable ?? -1n;
    if (availB > availA) return 1;
    if (availB < availA) return -1;
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    return a.stableSortKey.localeCompare(b.stableSortKey);
  });

  return sorted[0]!;
}

/**
 * Locks a StoragePolicy and any referenced StoragePool + StorageProviderConnections using
 * PostgreSQL FOR UPDATE so concurrent placements serialize accurately.
 */
async function lockPolicyGraph(
  tx: DbClient,
  organizationId: string,
  policyId: string,
  poolId: string | null,
  pinnedConnectionId: string | null,
): Promise<void> {
  if (typeof tx.$executeRaw !== "function") {
    return;
  }
  await tx.$executeRaw`
    SELECT id
    FROM storage_policies
    WHERE id = ${policyId} AND organization_id = ${organizationId}
    FOR UPDATE
  `;

  if (pinnedConnectionId) {
    await tx.$executeRaw`
      SELECT id
      FROM storage_provider_connections
      WHERE id = ${pinnedConnectionId} AND organization_id = ${organizationId}
      FOR UPDATE
    `;
  }

  if (poolId) {
    await tx.$executeRaw`
      SELECT id
      FROM storage_pools
      WHERE id = ${poolId} AND organization_id = ${organizationId}
      FOR UPDATE
    `;
    await tx.$executeRaw`
      SELECT c.id
      FROM storage_pool_members m
      JOIN storage_provider_connections c
        ON m.provider_connection_id = c.id AND m.organization_id = c.organization_id
      WHERE m.pool_id = ${poolId} AND m.organization_id = ${organizationId}
      ORDER BY c.id ASC
      FOR UPDATE OF c
    `;
  }

  await tx.$executeRaw`
    SELECT c.id
    FROM storage_policy_members m
    JOIN storage_provider_connections c
      ON m.provider_connection_id = c.id AND m.organization_id = c.organization_id
    WHERE m.storage_policy_id = ${policyId} AND m.organization_id = ${organizationId}
    ORDER BY c.id ASC
    FOR UPDATE OF c
  `;
}

export class StoragePolicyService {
  private readonly prisma: BuckItPrismaClient;
  private readonly membershipRepo: MembershipRepository;
  private readonly projectRepo: ProjectRepository;
  private readonly connectionRepo: ProviderConnectionRepository;
  private readonly auditRepo: AuditEventRepository;

  constructor(deps: {
    prisma: BuckItPrismaClient;
    membershipRepo?: MembershipRepository | undefined;
    projectRepo?: ProjectRepository | undefined;
    connectionRepo?: ProviderConnectionRepository | undefined;
    auditRepo?: AuditEventRepository | undefined;
  }) {
    this.prisma = deps.prisma;
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.projectRepo = deps.projectRepo ?? new ProjectRepository();
    this.connectionRepo = deps.connectionRepo ?? new ProviderConnectionRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
  }

  private async fetchPolicyDetails(
    db: DbClient,
    organizationId: string,
    policyId: string,
  ): Promise<StoragePolicyWithDetails | null> {
    return db.storagePolicy.findUnique({
      where: { id_organizationId: { id: policyId, organizationId } },
      include: {
        pinnedProviderConnection: true,
        preferredPool: {
          include: {
            members: {
              include: { providerConnection: true },
              orderBy: [{ priority: "asc" }, { createdAt: "asc" }, { id: "asc" }],
            },
          },
        },
        members: {
          include: { providerConnection: true },
          orderBy: [
            { isPreferred: "desc" },
            { priority: "asc" },
            { createdAt: "asc" },
            { id: "asc" },
          ],
        },
      },
    });
  }

  async listPolicies(
    actor: AuthenticatedActor,
    organizationId: string,
    projectId?: string,
  ): Promise<SanitizedStoragePolicy[]> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POLICY_READ,
    );

    const validProjectId = projectId ? validateInput(uuidSchema, projectId) : undefined;
    const rows = await this.prisma.storagePolicy.findMany({
      where: {
        organizationId: context.organizationId,
        ...(validProjectId ? { OR: [{ projectId: validProjectId }, { projectId: null }] } : {}),
      },
      include: {
        pinnedProviderConnection: true,
        preferredPool: {
          include: {
            members: {
              include: { providerConnection: true },
            },
          },
        },
        members: {
          include: { providerConnection: true },
          orderBy: [
            { isPreferred: "desc" },
            { priority: "asc" },
            { createdAt: "asc" },
            { id: "asc" },
          ],
        },
      },
      orderBy: { createdAt: "asc" },
    });

    const now = new Date();
    return rows.map((row) => toSanitizedPolicy(row, now));
  }

  async getPolicy(
    actor: AuthenticatedActor,
    organizationId: string,
    policyId: string,
  ): Promise<SanitizedStoragePolicy> {
    const validPolicyId = validateInput(uuidSchema, policyId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POLICY_READ,
    );

    const row = await this.fetchPolicyDetails(this.prisma, context.organizationId, validPolicyId);
    if (!row) {
      throw new NotFoundError("Storage policy not found");
    }
    return toSanitizedPolicy(row);
  }

  async createPolicy(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<SanitizedStoragePolicy> {
    const input = validateInput(createStoragePolicyInputSchema, rawInput);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POLICY_CREATE,
    );

    if (input.projectId) {
      const project = await this.projectRepo.findById(
        this.prisma,
        context.organizationId,
        input.projectId,
      );
      if (!project) {
        throw new NotFoundError("Project not found in organization");
      }
    }

    try {
      const created = await runInTransaction(this.prisma, async (tx) => {
        if (input.pinnedProviderConnectionId) {
          const conn = await this.connectionRepo.findById(
            tx,
            context.organizationId,
            input.pinnedProviderConnectionId,
          );
          if (!conn) {
            throw new NotFoundError("Pinned provider connection not found in organization");
          }
        }

        if (input.preferredPoolId) {
          const pool = await tx.storagePool.findUnique({
            where: {
              id_organizationId: {
                id: input.preferredPoolId,
                organizationId: context.organizationId,
              },
            },
          });
          if (!pool) {
            throw new NotFoundError("Preferred storage pool not found in organization");
          }
        }

        if (input.isDefault) {
          await tx.storagePolicy.updateMany({
            where: {
              organizationId: context.organizationId,
              projectId: input.projectId ?? null,
              isDefault: true,
            },
            data: { isDefault: false },
          });
        }

        const policy = await tx.storagePolicy.create({
          data: {
            organizationId: context.organizationId,
            projectId: input.projectId ?? null,
            name: input.name,
            description: input.description ?? null,
            isDefault: input.isDefault,
            mode: input.mode,
            allocationPolicy: input.allocationPolicy,
            pinnedProviderConnectionId: input.pinnedProviderConnectionId ?? null,
            preferredPoolId: input.preferredPoolId ?? null,
            quotaStaleAfterSeconds: input.quotaStaleAfterSeconds,
            minFreeReserveBytes: input.minFreeReserveBytes,
            allowStaleQuota: input.allowStaleQuota,
            failurePolicy:
              input.failurePolicy ??
              (input.mode === "PINNED_PROVIDER" ? "FAIL_FAST" : "FALLBACK_TO_SECONDARY"),
            createdById: actor.userId,
          },
        });

        if (input.members && input.members.length > 0) {
          for (const memberInput of input.members) {
            const conn = await this.connectionRepo.findById(
              tx,
              context.organizationId,
              memberInput.providerConnectionId,
            );
            if (!conn) {
              throw new NotFoundError("Provider connection not found in organization");
            }
            await tx.storagePolicyMember.create({
              data: {
                organizationId: context.organizationId,
                storagePolicyId: policy.id,
                providerConnectionId: conn.id,
                priority: memberInput.priority,
                weight: memberInput.weight,
                isPreferred: memberInput.isPreferred,
                status: "ACTIVE",
              },
            });
          }
        }

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "storage_policy.created",
          targetType: "storage_policy",
          targetId: policy.id,
          metadata: {
            name: policy.name,
            mode: policy.mode,
            allocationPolicy: policy.allocationPolicy,
            isDefault: policy.isDefault,
          },
        });

        const full = await this.fetchPolicyDetails(tx, context.organizationId, policy.id);
        return full!;
      });

      return toSanitizedPolicy(created);
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError(
          "A storage policy with this name already exists in the organization",
        );
      }
      throw error;
    }
  }

  async updatePolicy(
    actor: AuthenticatedActor,
    organizationId: string,
    policyId: string,
    rawInput: unknown,
  ): Promise<SanitizedStoragePolicy> {
    const validPolicyId = validateInput(uuidSchema, policyId);
    const input = validateInput(updateStoragePolicyInputSchema, rawInput);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POLICY_UPDATE,
    );

    try {
      const updated = await runInTransaction(this.prisma, async (tx) => {
        const existing = await tx.storagePolicy.findUnique({
          where: {
            id_organizationId: { id: validPolicyId, organizationId: context.organizationId },
          },
        });
        if (!existing) {
          throw new NotFoundError("Storage policy not found");
        }

        const nextPinned =
          input.pinnedProviderConnectionId !== undefined
            ? input.pinnedProviderConnectionId
            : existing.pinnedProviderConnectionId;
        const nextPool =
          input.preferredPoolId !== undefined ? input.preferredPoolId : existing.preferredPoolId;

        if (existing.mode === "PINNED_PROVIDER" && !nextPinned) {
          throw new ValidationError([
            {
              path: "pinnedProviderConnectionId",
              message: "pinnedProviderConnectionId cannot be cleared on a PINNED_PROVIDER policy",
            },
          ]);
        }
        if (
          existing.mode === "PINNED_PROVIDER" &&
          input.failurePolicy === "FALLBACK_TO_SECONDARY"
        ) {
          throw new ValidationError([
            {
              path: "failurePolicy",
              message: "PINNED_PROVIDER policies must use FAIL_FAST failurePolicy",
            },
          ]);
        }
        if (existing.mode === "PREFERRED_POOL" && !nextPool) {
          throw new ValidationError([
            {
              path: "preferredPoolId",
              message: "preferredPoolId cannot be cleared on a PREFERRED_POOL policy",
            },
          ]);
        }

        if (input.pinnedProviderConnectionId) {
          const conn = await this.connectionRepo.findById(
            tx,
            context.organizationId,
            input.pinnedProviderConnectionId,
          );
          if (!conn) {
            throw new NotFoundError("Pinned provider connection not found in organization");
          }
        }
        if (input.preferredPoolId) {
          const pool = await tx.storagePool.findUnique({
            where: {
              id_organizationId: {
                id: input.preferredPoolId,
                organizationId: context.organizationId,
              },
            },
          });
          if (!pool) {
            throw new NotFoundError("Preferred storage pool not found in organization");
          }
        }

        if (input.isDefault === true) {
          await tx.storagePolicy.updateMany({
            where: {
              organizationId: context.organizationId,
              projectId: existing.projectId,
              isDefault: true,
              id: { not: existing.id },
            },
            data: { isDefault: false },
          });
        }

        await tx.storagePolicy.update({
          where: { id_organizationId: { id: existing.id, organizationId: context.organizationId } },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
            ...(input.allocationPolicy !== undefined
              ? { allocationPolicy: input.allocationPolicy }
              : {}),
            ...(input.pinnedProviderConnectionId !== undefined
              ? { pinnedProviderConnectionId: input.pinnedProviderConnectionId }
              : {}),
            ...(input.preferredPoolId !== undefined
              ? { preferredPoolId: input.preferredPoolId }
              : {}),
            ...(input.quotaStaleAfterSeconds !== undefined
              ? { quotaStaleAfterSeconds: input.quotaStaleAfterSeconds }
              : {}),
            ...(input.minFreeReserveBytes !== undefined
              ? { minFreeReserveBytes: input.minFreeReserveBytes }
              : {}),
            ...(input.allowStaleQuota !== undefined
              ? { allowStaleQuota: input.allowStaleQuota }
              : {}),
            ...(input.failurePolicy !== undefined ? { failurePolicy: input.failurePolicy } : {}),
          },
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "storage_policy.updated",
          targetType: "storage_policy",
          targetId: existing.id,
          metadata: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.allocationPolicy !== undefined
              ? { allocationPolicy: input.allocationPolicy }
              : {}),
            ...(input.failurePolicy !== undefined ? { failurePolicy: input.failurePolicy } : {}),
            ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
          },
        });

        const full = await this.fetchPolicyDetails(tx, context.organizationId, existing.id);
        return full!;
      });

      return toSanitizedPolicy(updated);
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError(
          "A storage policy with this name already exists in the organization",
        );
      }
      throw error;
    }
  }

  async addPolicyMember(
    actor: AuthenticatedActor,
    organizationId: string,
    policyId: string,
    rawInput: unknown,
  ): Promise<SanitizedStoragePolicy> {
    const validPolicyId = validateInput(uuidSchema, policyId);
    const input = validateInput(policyGroupMemberInputSchema, rawInput);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POLICY_UPDATE,
    );

    try {
      const updated = await runInTransaction(this.prisma, async (tx) => {
        const policy = await tx.storagePolicy.findUnique({
          where: {
            id_organizationId: { id: validPolicyId, organizationId: context.organizationId },
          },
        });
        if (!policy) {
          throw new NotFoundError("Storage policy not found");
        }
        if (policy.mode !== "PREFERRED_PROVIDER_GROUP") {
          throw new ValidationError([
            {
              path: "mode",
              message: "Members can only be added to PREFERRED_PROVIDER_GROUP policies",
            },
          ]);
        }

        const conn = await this.connectionRepo.findById(
          tx,
          context.organizationId,
          input.providerConnectionId,
        );
        if (!conn) {
          throw new NotFoundError("Provider connection not found in organization");
        }

        await tx.storagePolicyMember.create({
          data: {
            organizationId: context.organizationId,
            storagePolicyId: policy.id,
            providerConnectionId: conn.id,
            priority: input.priority,
            weight: input.weight,
            isPreferred: input.isPreferred,
            status: "ACTIVE",
          },
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "storage_policy.member_added",
          targetType: "storage_policy",
          targetId: policy.id,
          metadata: {
            providerConnectionId: conn.id,
            priority: input.priority,
            isPreferred: input.isPreferred,
          },
        });

        const full = await this.fetchPolicyDetails(tx, context.organizationId, policy.id);
        return full!;
      });
      return toSanitizedPolicy(updated);
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("Provider connection is already part of this storage policy");
      }
      throw error;
    }
  }

  async updatePolicyMember(
    actor: AuthenticatedActor,
    organizationId: string,
    policyId: string,
    connectionId: string,
    rawInput: unknown,
  ): Promise<SanitizedStoragePolicy> {
    const validPolicyId = validateInput(uuidSchema, policyId);
    const validConnId = validateInput(uuidSchema, connectionId);
    const input = validateInput(updatePolicyGroupMemberInputSchema, rawInput);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POLICY_UPDATE,
    );

    const updated = await runInTransaction(this.prisma, async (tx) => {
      const existing = await tx.storagePolicyMember.findFirst({
        where: {
          storagePolicyId: validPolicyId,
          providerConnectionId: validConnId,
          organizationId: context.organizationId,
        },
      });
      if (!existing) {
        throw new NotFoundError("Storage policy member not found");
      }

      await tx.storagePolicyMember.update({
        where: { id: existing.id },
        data: {
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.weight !== undefined ? { weight: input.weight } : {}),
          ...(input.isPreferred !== undefined ? { isPreferred: input.isPreferred } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
        },
      });

      const full = await this.fetchPolicyDetails(tx, context.organizationId, validPolicyId);
      return full!;
    });

    return toSanitizedPolicy(updated);
  }

  async removePolicyMember(
    actor: AuthenticatedActor,
    organizationId: string,
    policyId: string,
    connectionId: string,
  ): Promise<SanitizedStoragePolicy> {
    const validPolicyId = validateInput(uuidSchema, policyId);
    const validConnId = validateInput(uuidSchema, connectionId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POLICY_UPDATE,
    );

    const updated = await runInTransaction(this.prisma, async (tx) => {
      const deleted = await tx.storagePolicyMember.deleteMany({
        where: {
          storagePolicyId: validPolicyId,
          providerConnectionId: validConnId,
          organizationId: context.organizationId,
        },
      });
      if (deleted.count === 0) {
        throw new NotFoundError("Storage policy member not found");
      }

      const full = await this.fetchPolicyDetails(tx, context.organizationId, validPolicyId);
      if (!full) {
        throw new NotFoundError("Storage policy not found");
      }
      return full;
    });

    return toSanitizedPolicy(updated);
  }

  async deletePolicy(
    actor: AuthenticatedActor,
    organizationId: string,
    policyId: string,
  ): Promise<void> {
    const validPolicyId = validateInput(uuidSchema, policyId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POLICY_DELETE,
    );

    try {
      await runInTransaction(this.prisma, async (tx) => {
        await tx.storagePolicy.delete({
          where: {
            id_organizationId: { id: validPolicyId, organizationId: context.organizationId },
          },
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "storage_policy.deleted",
          targetType: "storage_policy",
          targetId: validPolicyId,
          metadata: {},
        });
      });
    } catch (error) {
      if (isPrismaRecordNotFound(error)) {
        throw new NotFoundError("Storage policy not found");
      }
      if (isPrismaForeignKeyViolation(error)) {
        throw new ConflictError(
          "Storage policy cannot be deleted while referenced by buckets, uploads, or reservations",
        );
      }
      throw error;
    }
  }

  /**
   * Resolves the effective StoragePolicy ID for an upload and acquires FOR UPDATE locks
   * on the policy graph before child rows are inserted, preventing PostgreSQL FK lock-upgrade deadlocks.
   */
  async prepareAndLockPolicyInTx(
    tx: DbClient,
    params: {
      organizationId: string;
      projectId: string;
      explicitPolicyId: string | null;
      bucketDefaultPolicyId: string | null;
    },
  ): Promise<string> {
    let resolvedPolicyId = params.explicitPolicyId ?? params.bucketDefaultPolicyId;

    if (!resolvedPolicyId) {
      const defaultPolicy = await tx.storagePolicy.findFirst({
        where: {
          organizationId: params.organizationId,
          isDefault: true,
          OR: [{ projectId: params.projectId }, { projectId: null }],
        },
        orderBy: [{ projectId: "desc" }, { createdAt: "asc" }],
      });
      resolvedPolicyId = defaultPolicy?.id ?? null;
    }

    if (!resolvedPolicyId) {
      throw new PlacementError(
        "NO_STORAGE_POLICY",
        "No storage policy specified for upload or configured as bucket/organization default",
      );
    }

    const prelim = await tx.storagePolicy.findUnique({
      where: {
        id_organizationId: { id: resolvedPolicyId, organizationId: params.organizationId },
      },
    });
    if (!prelim) {
      throw new NotFoundError("Storage policy not found in organization");
    }

    await lockPolicyGraph(
      tx,
      params.organizationId,
      prelim.id,
      prelim.preferredPoolId,
      prelim.pinnedProviderConnectionId,
    );

    return prelim.id;
  }

  /**
   * Resolves a StoragePolicy inside a transactional upload placement context,
   * locks all involved PostgreSQL rows with FOR UPDATE, selects a target provider,
   * increments reservedBytes, and creates StorageReservation + ObjectSegment rows.
   */
  async selectAndReserveInTx(
    tx: DbClient,
    params: {
      organizationId: string;
      bucketId: string;
      projectId: string;
      uploadOperationId: string;
      explicitPolicyId: string | null;
      bucketDefaultPolicyId: string | null;
      requiredBytes: bigint;
      ttlSeconds: number;
      segmentIndex?: number | undefined;
      byteOffset?: bigint | undefined;
      multipartUploadPartId?: string | undefined;
      partNumber?: number | undefined;
      providerTypeFilter?: ProviderType | undefined;
      allowStaleQuotaOverride?: boolean | undefined;
      now: Date;
    },
  ): Promise<PlacementReservationResult> {
    const policyId = await this.prepareAndLockPolicyInTx(tx, {
      organizationId: params.organizationId,
      projectId: params.projectId,
      explicitPolicyId: params.explicitPolicyId,
      bucketDefaultPolicyId: params.bucketDefaultPolicyId,
    });

    const policy = await this.fetchPolicyDetails(tx, params.organizationId, policyId);
    if (!policy) {
      throw new NotFoundError("Storage policy not found in organization");
    }

    const allowStaleQuota = params.allowStaleQuotaOverride ?? policy.allowStaleQuota;
    const exclusionCounts: Record<string, number> = {};
    let chosen: EvaluatedPlacementCandidate;
    let poolIdUsed: string | null = null;
    let usedFallback = false;

    if (policy.mode === "PINNED_PROVIDER") {
      if (!policy.pinnedProviderConnection) {
        throw new PlacementError(
          "PINNED_PROVIDER_MISSING",
          "Pinned provider connection does not exist",
        );
      }
      const candidate = evaluateCandidateEligibility({
        conn: policy.pinnedProviderConnection,
        memberStatus: "ACTIVE",
        memberId: null,
        poolMemberId: null,
        priority: 1,
        weight: 1,
        isPreferred: true,
        requiredBytes: params.requiredBytes,
        staleAfterSeconds: policy.quotaStaleAfterSeconds,
        minFreeReserveBytes: policy.minFreeReserveBytes,
        allowStaleQuota,
        providerTypeFilter: params.providerTypeFilter,
        stableSortKey: policy.pinnedProviderConnection.id,
        now: params.now,
      });

      if (!candidate.eligible) {
        throw new PlacementError(
          candidate.exclusionReason === "STALE_QUOTA"
            ? "PINNED_PROVIDER_QUOTA_STALE"
            : "PINNED_PROVIDER_UNAVAILABLE",
          `Pinned provider cannot accept upload (${candidate.exclusionReason ?? "UNAVAILABLE"})`,
          { reason: candidate.exclusionReason },
        );
      }
      chosen = candidate;
    } else if (policy.mode === "PREFERRED_POOL") {
      const pool = policy.preferredPool;
      if (!pool) {
        throw new PlacementError("PREFERRED_POOL_MISSING", "Preferred storage pool does not exist");
      }
      if (pool.status !== "ACTIVE") {
        throw new PlacementError("POOL_PAUSED", "Preferred storage pool is currently paused");
      }
      if (pool.members.length === 0) {
        throw new PlacementError("POOL_EMPTY", "Preferred storage pool has no members");
      }
      poolIdUsed = pool.id;

      const staleAfterSeconds = Math.min(
        policy.quotaStaleAfterSeconds,
        pool.quotaStaleAfterSeconds,
      );
      const minReserve =
        policy.minFreeReserveBytes > pool.minFreeReserveBytes
          ? policy.minFreeReserveBytes
          : pool.minFreeReserveBytes;

      const stableMembers = [...pool.members].sort((a, b) => {
        const td = a.createdAt.getTime() - b.createdAt.getTime();
        if (td !== 0) return td;
        return a.id.localeCompare(b.id);
      });

      const evaluated = stableMembers.map((m) =>
        evaluateCandidateEligibility({
          conn: m.providerConnection,
          memberStatus: m.status,
          memberId: null,
          poolMemberId: m.id,
          priority: m.priority,
          weight: m.weight,
          isPreferred: true,
          requiredBytes: params.requiredBytes,
          staleAfterSeconds,
          minFreeReserveBytes: minReserve,
          allowStaleQuota,
          providerTypeFilter: params.providerTypeFilter,
          stableSortKey: m.id,
          now: params.now,
        }),
      );

      const eligible = evaluated.filter((c) => c.eligible);
      for (const ex of evaluated) {
        if (!ex.eligible && ex.exclusionReason) {
          exclusionCounts[ex.exclusionReason] = (exclusionCounts[ex.exclusionReason] ?? 0) + 1;
        }
      }

      if (eligible.length === 0) {
        const staleOnly = (exclusionCounts["STALE_QUOTA"] ?? 0) > 0 && !allowStaleQuota;
        throw new PlacementError(
          staleOnly ? "PLACEMENT_QUOTA_STALE" : "NO_ELIGIBLE_PROVIDER",
          staleOnly
            ? "Pool accounts have stale quota observations; refresh quota before placing upload"
            : "No eligible provider in the preferred pool has sufficient estimated capacity",
          exclusionCounts,
        );
      }

      if (policy.allocationPolicy === "PRIORITY") {
        const minPriority = Math.min(...evaluated.map((c) => c.priority));
        const primaryEligible = eligible.filter((c) => c.priority === minPriority);
        if (primaryEligible.length === 0 && policy.failurePolicy === "FAIL_FAST") {
          const staleOnly = (exclusionCounts["STALE_QUOTA"] ?? 0) > 0 && !allowStaleQuota;
          throw new PlacementError(
            staleOnly ? "PLACEMENT_QUOTA_STALE" : "PREFERRED_PROVIDER_UNAVAILABLE",
            "Primary priority provider(s) unavailable and policy failurePolicy is FAIL_FAST",
            exclusionCounts,
          );
        }
        chosen = sortByPolicy(
          primaryEligible.length > 0 ? primaryEligible : eligible,
          policy.allocationPolicy,
        );
        usedFallback = primaryEligible.length === 0;
      } else if (policy.allocationPolicy === "ROUND_ROBIN") {
        const n = evaluated.length;
        const startOffset = ((pool.roundRobinCursor % n) + n) % n;
        let selectedIdx = -1;
        for (let offset = 0; offset < n; offset += 1) {
          const idx = (startOffset + offset) % n;
          if (evaluated[idx]?.eligible) {
            selectedIdx = idx;
            break;
          }
        }
        chosen = evaluated[selectedIdx]!;
        const nextCursor = (selectedIdx + 1) % n;
        await tx.storagePool.update({
          where: { id_organizationId: { id: pool.id, organizationId: params.organizationId } },
          data: { roundRobinCursor: nextCursor },
        });
      } else {
        chosen = sortByPolicy(eligible, policy.allocationPolicy);
      }

      if (chosen.poolMemberId) {
        await tx.storagePoolMember.update({
          where: { id: chosen.poolMemberId },
          data: { lastAllocatedAt: params.now },
        });
      }
    } else {
      // PREFERRED_PROVIDER_GROUP
      if (policy.members.length === 0) {
        throw new PlacementError(
          "POLICY_GROUP_EMPTY",
          "Preferred provider group has no configured providers",
        );
      }

      const stableMembers = [...policy.members].sort((a, b) => {
        if (a.isPreferred !== b.isPreferred) return a.isPreferred ? -1 : 1;
        if (a.priority !== b.priority) return a.priority - b.priority;
        const td = a.createdAt.getTime() - b.createdAt.getTime();
        if (td !== 0) return td;
        return a.id.localeCompare(b.id);
      });

      const evaluated = stableMembers.map((m) =>
        evaluateCandidateEligibility({
          conn: m.providerConnection,
          memberStatus: m.status,
          memberId: m.id,
          poolMemberId: null,
          priority: m.priority,
          weight: m.weight,
          isPreferred: m.isPreferred,
          requiredBytes: params.requiredBytes,
          staleAfterSeconds: policy.quotaStaleAfterSeconds,
          minFreeReserveBytes: policy.minFreeReserveBytes,
          allowStaleQuota,
          providerTypeFilter: params.providerTypeFilter,
          stableSortKey: m.id,
          now: params.now,
        }),
      );

      for (const ex of evaluated) {
        if (!ex.eligible && ex.exclusionReason) {
          exclusionCounts[ex.exclusionReason] = (exclusionCounts[ex.exclusionReason] ?? 0) + 1;
        }
      }

      const preferredMembersCount = policy.members.filter((m) => m.isPreferred).length;
      const preferredEligible = evaluated.filter((c) => c.eligible && c.isPreferred);
      const fallbackEligible = evaluated.filter((c) => c.eligible && !c.isPreferred);

      if (
        preferredEligible.length === 0 &&
        preferredMembersCount > 0 &&
        policy.failurePolicy === "FAIL_FAST"
      ) {
        const staleOnly = (exclusionCounts["STALE_QUOTA"] ?? 0) > 0 && !allowStaleQuota;
        throw new PlacementError(
          staleOnly ? "PLACEMENT_QUOTA_STALE" : "PREFERRED_PROVIDER_UNAVAILABLE",
          staleOnly
            ? "Preferred group accounts have stale quota observations and failurePolicy is FAIL_FAST"
            : "Preferred provider(s) unavailable and policy failurePolicy is FAIL_FAST",
          exclusionCounts,
        );
      }

      const tierCandidates = preferredEligible.length > 0 ? preferredEligible : fallbackEligible;
      usedFallback = preferredEligible.length === 0 && preferredMembersCount > 0;

      if (tierCandidates.length === 0) {
        const staleOnly = (exclusionCounts["STALE_QUOTA"] ?? 0) > 0 && !allowStaleQuota;
        throw new PlacementError(
          staleOnly ? "PLACEMENT_QUOTA_STALE" : "NO_ELIGIBLE_PROVIDER",
          staleOnly
            ? "Preferred group accounts have stale quota observations; refresh quota before placing upload"
            : "No eligible provider in preferred provider group can satisfy the upload",
          exclusionCounts,
        );
      }

      if (policy.allocationPolicy === "ROUND_ROBIN") {
        // Restrict round-robin scan to the active tier (preferred tier first, else fallback tier)
        const activeTierPreferredFlag = preferredEligible.length > 0;
        const n = evaluated.length;
        const startOffset = ((policy.roundRobinCursor % n) + n) % n;
        let selectedIdx = -1;
        for (let offset = 0; offset < n; offset += 1) {
          const idx = (startOffset + offset) % n;
          const cand = evaluated[idx];
          if (cand && cand.eligible && cand.isPreferred === activeTierPreferredFlag) {
            selectedIdx = idx;
            break;
          }
        }
        chosen = evaluated[selectedIdx]!;
        const nextCursor = (selectedIdx + 1) % n;
        await tx.storagePolicy.update({
          where: { id_organizationId: { id: policy.id, organizationId: params.organizationId } },
          data: { roundRobinCursor: nextCursor },
        });
      } else {
        chosen = sortByPolicy(tierCandidates, policy.allocationPolicy);
      }

      if (chosen.memberId) {
        await tx.storagePolicyMember.update({
          where: { id: chosen.memberId },
          data: { lastAllocatedAt: params.now },
        });
      }
    }

    const updatedConn = await tx.storageProviderConnection.update({
      where: {
        id_organizationId: {
          id: chosen.connection.id,
          organizationId: params.organizationId,
        },
      },
      data: {
        reservedBytes: chosen.connection.reservedBytes + params.requiredBytes,
      },
    });

    const expiresAt = new Date(params.now.getTime() + params.ttlSeconds * 1000);
    const reservation = await tx.storageReservation.create({
      data: {
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        uploadOperationId: params.uploadOperationId,
        storagePolicyId: policy.id,
        poolId: poolIdUsed,
        providerConnectionId: updatedConn.id,
        reservedBytes: params.requiredBytes,
        status: "ACTIVE",
        expiresAt,
      },
    });

    const segment = await tx.objectSegment.create({
      data: {
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        uploadOperationId: params.uploadOperationId,
        ...(params.multipartUploadPartId !== undefined
          ? { multipartUploadPartId: params.multipartUploadPartId }
          : {}),
        ...(params.partNumber !== undefined ? { partNumber: params.partNumber } : {}),
        storageReservationId: reservation.id,
        providerConnectionId: updatedConn.id,
        segmentIndex: params.segmentIndex ?? 0,
        byteOffset: params.byteOffset ?? 0n,
        sizeBytes: params.requiredBytes,
        status: "PENDING",
      },
    });

    const refreshedPolicy = (await this.fetchPolicyDetails(tx, params.organizationId, policy.id))!;

    const isDrive = updatedConn.providerType === "GOOGLE_DRIVE";
    return {
      policy: toSanitizedPolicy(refreshedPolicy, params.now),
      reservation,
      segment,
      selectedConnection: toSanitizedConnection(
        updatedConn,
        policy.quotaStaleAfterSeconds,
        params.now,
      ),
      connectionRow: updatedConn,
      usedFallback,
      usedStaleQuota: chosen.isStale,
      quotaConfidenceAtPlacement: chosen.confidence,
      isCapacityGuaranteed: false,
      disclaimer: isDrive ? PERSONAL_DRIVE_CAPACITY_DISCLAIMER : null,
    };
  }
}
