import {
  PERMISSIONS,
  type BuckItPrismaClient,
  type PoolAllocationPolicy,
  type PoolMemberStatus,
  type QuotaConfidence,
  type QuotaReservation,
  type StoragePool,
  type StoragePoolMember,
  type StoragePoolStatus,
  type StorageProviderConnection,
} from "@buckit/db";
import {
  AuditEventRepository,
  ConflictError,
  IdentityError,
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
  addPoolMemberInputSchema,
  allocateFromPoolInputSchema,
  createPoolInputSchema,
  updatePoolInputSchema,
  updatePoolMemberInputSchema,
} from "./pool-schemas.js";
import { PERSONAL_DRIVE_CAPACITY_DISCLAIMER, evaluateQuotaSnapshot } from "./quota.js";
import { ProviderConnectionRepository } from "./repository.js";
import { validateProviderInput } from "./schemas.js";
import { toSanitizedConnection, type SanitizedProviderConnection } from "./service.js";

export type PoolMemberWithConnection = StoragePoolMember & {
  providerConnection: StorageProviderConnection;
};

export type StoragePoolWithMembers = StoragePool & {
  members: PoolMemberWithConnection[];
};

export type AllocationExclusionReason =
  | "POOL_PAUSED"
  | "MEMBER_INACTIVE"
  | "NOT_GOOGLE_DRIVE"
  | "DISCONNECTED"
  | "OAUTH_ERROR"
  | "RATE_LIMITED"
  | "QUOTA_UNKNOWN"
  | "STALE_QUOTA"
  | "INSUFFICIENT_CAPACITY";

export interface SanitizedPoolMember {
  id: string;
  poolId: string;
  providerConnectionId: string;
  priority: number;
  weight: number;
  status: PoolMemberStatus;
  lastAllocatedAt: Date | null;
  eligibleForFreshAllocation: boolean;
  exclusionReason: AllocationExclusionReason | null;
  estimatedAvailableBytes: string | null;
  connection: SanitizedProviderConnection;
}

export interface SanitizedPoolSummary {
  estimatedUsableBytes: string;
  staleObservedBytes: string;
  totalReservedBytes: string;
  totalMemberCount: number;
  eligibleFreshCount: number;
  staleCount: number;
  rateLimitedCount: number;
  unhealthyOrDisconnectedCount: number;
  isCapacityGuaranteed: false;
  disclaimer: string;
}

export interface SanitizedStoragePool {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  allocationPolicy: PoolAllocationPolicy;
  status: StoragePoolStatus;
  quotaStaleAfterSeconds: number;
  minFreeReserveBytes: string;
  roundRobinCursor: number;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
  summary: SanitizedPoolSummary;
  members: SanitizedPoolMember[];
}

export interface SanitizedQuotaReservation {
  id: string;
  organizationId: string;
  poolId: string;
  providerConnectionId: string;
  reservedBytes: string;
  status: QuotaReservation["status"];
  purpose: string;
  expiresAt: Date;
  releasedAt: Date | null;
  createdAt: Date;
}

export interface AllocationDecision {
  reservation: SanitizedQuotaReservation;
  selectedConnection: SanitizedProviderConnection;
  policyApplied: PoolAllocationPolicy;
  usedStaleQuota: boolean;
  quotaConfidenceAtAllocation: QuotaConfidence;
  isCapacityGuaranteed: false;
  disclaimer: string;
}

export class PoolAllocationError extends IdentityError {
  readonly details: Record<string, number>;

  constructor(code: string, message: string, details: Record<string, number> = {}) {
    super(code, 409, message);
    this.name = "PoolAllocationError";
    this.details = details;
  }
}

function classifyMemberEligibility(
  pool: StoragePool,
  member: PoolMemberWithConnection,
  requiredBytes: bigint,
  allowStaleQuota: boolean,
  now: Date,
): {
  eligible: boolean;
  reason: AllocationExclusionReason | null;
  effectiveAvailable: bigint | null;
  confidence: QuotaConfidence;
  isStale: boolean;
} {
  const conn = member.providerConnection;
  const quota = evaluateQuotaSnapshot({
    providerType: conn.providerType,
    status: conn.status,
    quotaTotalBytes: conn.quotaTotalBytes,
    quotaUsedBytes: conn.quotaUsedBytes,
    quotaAvailableBytes: conn.quotaAvailableBytes,
    reservedBytes: conn.reservedBytes,
    quotaSyncedAt: conn.quotaSyncedAt,
    rateLimitedUntil: conn.rateLimitedUntil,
    staleAfterSeconds: pool.quotaStaleAfterSeconds,
    minFreeReserveBytes: pool.minFreeReserveBytes,
    now,
  });

  if (pool.status !== "ACTIVE") {
    return {
      eligible: false,
      reason: "POOL_PAUSED",
      effectiveAvailable: quota.effectiveEstimatedAvailableBytes,
      confidence: quota.confidence,
      isStale: quota.isStale,
    };
  }
  if (member.status !== "ACTIVE") {
    return {
      eligible: false,
      reason: "MEMBER_INACTIVE",
      effectiveAvailable: quota.effectiveEstimatedAvailableBytes,
      confidence: quota.confidence,
      isStale: quota.isStale,
    };
  }
  if (conn.providerType !== "GOOGLE_DRIVE") {
    return {
      eligible: false,
      reason: "NOT_GOOGLE_DRIVE",
      effectiveAvailable: null,
      confidence: quota.confidence,
      isStale: quota.isStale,
    };
  }
  if (conn.status === "DISCONNECTED" || conn.status === "PENDING_OAUTH") {
    return {
      eligible: false,
      reason: "DISCONNECTED",
      effectiveAvailable: null,
      confidence: quota.confidence,
      isStale: true,
    };
  }
  if (quota.isRateLimited) {
    return {
      eligible: false,
      reason: "RATE_LIMITED",
      effectiveAvailable: quota.effectiveEstimatedAvailableBytes,
      confidence: quota.confidence,
      isStale: quota.isStale,
    };
  }
  if (conn.status === "ERROR") {
    return {
      eligible: false,
      reason: "OAUTH_ERROR",
      effectiveAvailable: null,
      confidence: quota.confidence,
      isStale: true,
    };
  }
  if (conn.status === "DEGRADED") {
    return {
      eligible: false,
      reason: "OAUTH_ERROR",
      effectiveAvailable: quota.effectiveEstimatedAvailableBytes,
      confidence: quota.confidence,
      isStale: quota.isStale,
    };
  }
  if (quota.effectiveEstimatedAvailableBytes === null || conn.quotaSyncedAt === null) {
    return {
      eligible: false,
      reason: "QUOTA_UNKNOWN",
      effectiveAvailable: null,
      confidence: "UNKNOWN",
      isStale: true,
    };
  }
  if (quota.isStale && !allowStaleQuota) {
    return {
      eligible: false,
      reason: "STALE_QUOTA",
      effectiveAvailable: quota.effectiveEstimatedAvailableBytes,
      confidence: quota.confidence,
      isStale: true,
    };
  }
  if (quota.effectiveEstimatedAvailableBytes < requiredBytes) {
    return {
      eligible: false,
      reason: "INSUFFICIENT_CAPACITY",
      effectiveAvailable: quota.effectiveEstimatedAvailableBytes,
      confidence: quota.confidence,
      isStale: quota.isStale,
    };
  }

  return {
    eligible: true,
    reason: null,
    effectiveAvailable: quota.effectiveEstimatedAvailableBytes,
    confidence: quota.confidence,
    isStale: quota.isStale,
  };
}

function toSanitizedPool(pool: StoragePoolWithMembers, now = new Date()): SanitizedStoragePool {
  let estimatedUsableBytes = 0n;
  let staleObservedBytes = 0n;
  let totalReservedBytes = 0n;
  let eligibleFreshCount = 0;
  let staleCount = 0;
  let rateLimitedCount = 0;
  let unhealthyOrDisconnectedCount = 0;

  const members: SanitizedPoolMember[] = pool.members.map((member) => {
    const conn = member.providerConnection;
    totalReservedBytes += conn.reservedBytes;

    const evalResult = classifyMemberEligibility(pool, member, 1n, false, now);
    const connDto = toSanitizedConnection(conn, pool.quotaStaleAfterSeconds, now);

    if (evalResult.reason === "RATE_LIMITED") {
      rateLimitedCount += 1;
    } else if (evalResult.reason === "DISCONNECTED" || evalResult.reason === "OAUTH_ERROR") {
      unhealthyOrDisconnectedCount += 1;
    } else if (evalResult.isStale) {
      staleCount += 1;
      if (
        member.status === "ACTIVE" &&
        conn.status === "CONNECTED" &&
        evalResult.effectiveAvailable !== null
      ) {
        staleObservedBytes += evalResult.effectiveAvailable;
      }
    } else if (evalResult.eligible && evalResult.effectiveAvailable !== null) {
      eligibleFreshCount += 1;
      estimatedUsableBytes += evalResult.effectiveAvailable;
    }

    return {
      id: member.id,
      poolId: member.poolId,
      providerConnectionId: member.providerConnectionId,
      priority: member.priority,
      weight: member.weight,
      status: member.status,
      lastAllocatedAt: member.lastAllocatedAt,
      eligibleForFreshAllocation: evalResult.eligible,
      exclusionReason: evalResult.reason,
      estimatedAvailableBytes:
        evalResult.effectiveAvailable !== null ? evalResult.effectiveAvailable.toString() : null,
      connection: connDto,
    };
  });

  return {
    id: pool.id,
    organizationId: pool.organizationId,
    projectId: pool.projectId,
    name: pool.name,
    allocationPolicy: pool.allocationPolicy,
    status: pool.status,
    quotaStaleAfterSeconds: pool.quotaStaleAfterSeconds,
    minFreeReserveBytes: pool.minFreeReserveBytes.toString(),
    roundRobinCursor: pool.roundRobinCursor,
    createdById: pool.createdById,
    createdAt: pool.createdAt,
    updatedAt: pool.updatedAt,
    summary: {
      estimatedUsableBytes: estimatedUsableBytes.toString(),
      staleObservedBytes: staleObservedBytes.toString(),
      totalReservedBytes: totalReservedBytes.toString(),
      totalMemberCount: members.length,
      eligibleFreshCount,
      staleCount,
      rateLimitedCount,
      unhealthyOrDisconnectedCount,
      isCapacityGuaranteed: false,
      disclaimer: PERSONAL_DRIVE_CAPACITY_DISCLAIMER,
    },
    members,
  };
}

function toSanitizedReservation(r: QuotaReservation): SanitizedQuotaReservation {
  return {
    id: r.id,
    organizationId: r.organizationId,
    poolId: r.poolId,
    providerConnectionId: r.providerConnectionId,
    reservedBytes: r.reservedBytes.toString(),
    status: r.status,
    purpose: r.purpose,
    expiresAt: r.expiresAt,
    releasedAt: r.releasedAt,
    createdAt: r.createdAt,
  };
}

async function lockPoolAndConnections(
  tx: DbClient,
  organizationId: string,
  poolId: string,
): Promise<void> {
  const maybeRaw = tx as { $queryRaw?: (...args: unknown[]) => Promise<unknown> };
  if (typeof maybeRaw.$queryRaw !== "function") {
    return;
  }
  await tx.$queryRaw`SELECT id FROM storage_pools WHERE id = ${poolId} AND organization_id = ${organizationId} FOR UPDATE`;
  await tx.$queryRaw`
    SELECT c.id
    FROM storage_provider_connections c
    INNER JOIN storage_pool_members m
      ON m.provider_connection_id = c.id AND m.organization_id = c.organization_id
    WHERE m.pool_id = ${poolId} AND m.organization_id = ${organizationId}
    FOR UPDATE OF c
  `;
}

export interface StoragePoolServiceDeps {
  prisma: BuckItPrismaClient;
  connectionRepo?: ProviderConnectionRepository | undefined;
  membershipRepo?: MembershipRepository | undefined;
  projectRepo?: ProjectRepository | undefined;
  auditRepo?: AuditEventRepository | undefined;
}

export class StoragePoolService {
  private readonly prisma: BuckItPrismaClient;
  private readonly connectionRepo: ProviderConnectionRepository;
  private readonly membershipRepo: MembershipRepository;
  private readonly projectRepo: ProjectRepository;
  private readonly auditRepo: AuditEventRepository;

  constructor(deps: StoragePoolServiceDeps) {
    this.prisma = deps.prisma;
    this.connectionRepo = deps.connectionRepo ?? new ProviderConnectionRepository();
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.projectRepo = deps.projectRepo ?? new ProjectRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
  }

  private async fetchPoolWithMembers(
    db: DbClient,
    organizationId: string,
    poolId: string,
  ): Promise<StoragePoolWithMembers | null> {
    return db.storagePool.findUnique({
      where: { id_organizationId: { id: poolId, organizationId } },
      include: {
        members: {
          include: { providerConnection: true },
          orderBy: [{ priority: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        },
      },
    });
  }

  async listPools(
    actor: AuthenticatedActor,
    organizationId: string,
    now = new Date(),
  ): Promise<SanitizedStoragePool[]> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POOL_READ,
    );

    const pools = await this.prisma.storagePool.findMany({
      where: { organizationId: context.organizationId },
      include: {
        members: {
          include: { providerConnection: true },
          orderBy: [{ priority: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        },
      },
      orderBy: { createdAt: "asc" },
    });

    return pools.map((pool) => toSanitizedPool(pool, now));
  }

  async getPool(
    actor: AuthenticatedActor,
    organizationId: string,
    poolId: string,
    now = new Date(),
  ): Promise<SanitizedStoragePool> {
    const validPoolId = validateInput(uuidSchema, poolId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POOL_READ,
    );

    const pool = await this.fetchPoolWithMembers(this.prisma, context.organizationId, validPoolId);
    if (!pool) {
      throw new NotFoundError("Storage pool not found");
    }
    return toSanitizedPool(pool, now);
  }

  async createPool(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<SanitizedStoragePool> {
    const input = validateProviderInput(createPoolInputSchema, rawInput);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.POOL_CREATE,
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
        const pool = await tx.storagePool.create({
          data: {
            organizationId: context.organizationId,
            projectId: input.projectId ?? null,
            name: input.name,
            allocationPolicy: input.allocationPolicy,
            quotaStaleAfterSeconds: input.quotaStaleAfterSeconds,
            minFreeReserveBytes: input.minFreeReserveBytes,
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
            if (conn.providerType !== "GOOGLE_DRIVE") {
              throw new ValidationError([
                {
                  path: "members",
                  message: "Only GOOGLE_DRIVE connections may be added to Drive storage pools",
                },
              ]);
            }

            await tx.storagePoolMember.create({
              data: {
                organizationId: context.organizationId,
                poolId: pool.id,
                providerConnectionId: conn.id,
                priority: memberInput.priority,
                weight: memberInput.weight,
                status: "ACTIVE",
              },
            });
          }
        }

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "pool.created",
          targetType: "storage_pool",
          targetId: pool.id,
          metadata: {
            name: pool.name,
            allocationPolicy: pool.allocationPolicy,
            memberCount: input.members?.length ?? 0,
          },
        });

        const full = await this.fetchPoolWithMembers(tx, context.organizationId, pool.id);
        return full!;
      });

      return toSanitizedPool(created);
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("A storage pool with this name or duplicate member already exists");
      }
      throw error;
    }
  }

  async updatePool(
    actor: AuthenticatedActor,
    organizationId: string,
    poolId: string,
    rawInput: unknown,
  ): Promise<SanitizedStoragePool> {
    const validPoolId = validateInput(uuidSchema, poolId);
    const input = validateProviderInput(updatePoolInputSchema, rawInput);

    try {
      const updated = await runInTransaction(this.prisma, async (tx) => {
        const context = await requireActiveOrgMembership(
          tx,
          this.membershipRepo,
          actor,
          organizationId,
          PERMISSIONS.POOL_UPDATE,
        );

        await tx.storagePool.update({
          where: { id_organizationId: { id: validPoolId, organizationId: context.organizationId } },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.allocationPolicy !== undefined
              ? { allocationPolicy: input.allocationPolicy }
              : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.quotaStaleAfterSeconds !== undefined
              ? { quotaStaleAfterSeconds: input.quotaStaleAfterSeconds }
              : {}),
            ...(input.minFreeReserveBytes !== undefined
              ? { minFreeReserveBytes: input.minFreeReserveBytes }
              : {}),
          },
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "pool.updated",
          targetType: "storage_pool",
          targetId: validPoolId,
          metadata: {
            allocationPolicy: input.allocationPolicy ?? null,
            status: input.status ?? null,
          },
        });

        const full = await this.fetchPoolWithMembers(tx, context.organizationId, validPoolId);
        return full!;
      });

      return toSanitizedPool(updated);
    } catch (error) {
      if (isPrismaRecordNotFound(error)) {
        throw new NotFoundError("Storage pool not found");
      }
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("A storage pool with this name already exists");
      }
      throw error;
    }
  }

  async deletePool(
    actor: AuthenticatedActor,
    organizationId: string,
    poolId: string,
  ): Promise<void> {
    const validPoolId = validateInput(uuidSchema, poolId);

    try {
      await runInTransaction(this.prisma, async (tx) => {
        const context = await requireActiveOrgMembership(
          tx,
          this.membershipRepo,
          actor,
          organizationId,
          PERMISSIONS.POOL_DELETE,
        );

        const activeReservations = await tx.quotaReservation.count({
          where: {
            organizationId: context.organizationId,
            poolId: validPoolId,
            status: "ACTIVE",
          },
        });
        if (activeReservations > 0) {
          throw new ConflictError("Cannot delete storage pool with active quota reservations");
        }

        const deleted = await tx.storagePool.delete({
          where: { id_organizationId: { id: validPoolId, organizationId: context.organizationId } },
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "pool.deleted",
          targetType: "storage_pool",
          targetId: deleted.id,
          metadata: { name: deleted.name },
        });
      });
    } catch (error) {
      if (isPrismaRecordNotFound(error)) {
        throw new NotFoundError("Storage pool not found");
      }
      throw error;
    }
  }

  async addMember(
    actor: AuthenticatedActor,
    organizationId: string,
    poolId: string,
    rawInput: unknown,
  ): Promise<SanitizedStoragePool> {
    const validPoolId = validateInput(uuidSchema, poolId);
    const input = validateProviderInput(addPoolMemberInputSchema, rawInput);

    try {
      const updated = await runInTransaction(this.prisma, async (tx) => {
        const context = await requireActiveOrgMembership(
          tx,
          this.membershipRepo,
          actor,
          organizationId,
          PERMISSIONS.POOL_UPDATE,
        );

        const pool = await tx.storagePool.findUnique({
          where: { id_organizationId: { id: validPoolId, organizationId: context.organizationId } },
        });
        if (!pool) {
          throw new NotFoundError("Storage pool not found");
        }

        const conn = await this.connectionRepo.findById(
          tx,
          context.organizationId,
          input.providerConnectionId,
        );
        if (!conn) {
          throw new NotFoundError("Provider connection not found in organization");
        }
        if (conn.providerType !== "GOOGLE_DRIVE") {
          throw new ValidationError([
            {
              path: "providerConnectionId",
              message: "Only GOOGLE_DRIVE connections may be added to Drive storage pools",
            },
          ]);
        }

        await tx.storagePoolMember.create({
          data: {
            organizationId: context.organizationId,
            poolId: pool.id,
            providerConnectionId: conn.id,
            priority: input.priority,
            weight: input.weight,
            status: "ACTIVE",
          },
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "pool.member_added",
          targetType: "storage_pool",
          targetId: pool.id,
          metadata: {
            providerConnectionId: conn.id,
            priority: input.priority,
            weight: input.weight,
          },
        });

        const full = await this.fetchPoolWithMembers(tx, context.organizationId, pool.id);
        return full!;
      });

      return toSanitizedPool(updated);
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("Provider connection is already a member of this pool");
      }
      throw error;
    }
  }

  async updateMember(
    actor: AuthenticatedActor,
    organizationId: string,
    poolId: string,
    connectionId: string,
    rawInput: unknown,
  ): Promise<SanitizedStoragePool> {
    const validPoolId = validateInput(uuidSchema, poolId);
    const validConnId = validateInput(uuidSchema, connectionId);
    const input = validateProviderInput(updatePoolMemberInputSchema, rawInput);

    try {
      const updated = await runInTransaction(this.prisma, async (tx) => {
        const context = await requireActiveOrgMembership(
          tx,
          this.membershipRepo,
          actor,
          organizationId,
          PERMISSIONS.POOL_UPDATE,
        );

        const existing = await tx.storagePoolMember.findFirst({
          where: {
            organizationId: context.organizationId,
            poolId: validPoolId,
            providerConnectionId: validConnId,
          },
        });
        if (!existing) {
          throw new NotFoundError("Pool member not found");
        }

        await tx.storagePoolMember.update({
          where: { id: existing.id },
          data: {
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            ...(input.weight !== undefined ? { weight: input.weight } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
          },
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "pool.member_updated",
          targetType: "storage_pool",
          targetId: validPoolId,
          metadata: {
            providerConnectionId: validConnId,
            status: input.status ?? existing.status,
            priority: input.priority ?? existing.priority,
          },
        });

        const full = await this.fetchPoolWithMembers(tx, context.organizationId, validPoolId);
        return full!;
      });

      return toSanitizedPool(updated);
    } catch (error) {
      if (isPrismaRecordNotFound(error)) {
        throw new NotFoundError("Pool member not found");
      }
      throw error;
    }
  }

  async removeMember(
    actor: AuthenticatedActor,
    organizationId: string,
    poolId: string,
    connectionId: string,
  ): Promise<SanitizedStoragePool> {
    const validPoolId = validateInput(uuidSchema, poolId);
    const validConnId = validateInput(uuidSchema, connectionId);

    const updated = await runInTransaction(this.prisma, async (tx) => {
      const context = await requireActiveOrgMembership(
        tx,
        this.membershipRepo,
        actor,
        organizationId,
        PERMISSIONS.POOL_UPDATE,
      );

      const existing = await tx.storagePoolMember.findFirst({
        where: {
          organizationId: context.organizationId,
          poolId: validPoolId,
          providerConnectionId: validConnId,
        },
      });
      if (!existing) {
        throw new NotFoundError("Pool member not found");
      }

      const activeReservations = await tx.quotaReservation.count({
        where: {
          organizationId: context.organizationId,
          poolId: validPoolId,
          providerConnectionId: validConnId,
          status: "ACTIVE",
        },
      });
      if (activeReservations > 0) {
        throw new ConflictError("Cannot remove member while active quota reservations exist");
      }

      await tx.storagePoolMember.delete({ where: { id: existing.id } });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "pool.member_removed",
        targetType: "storage_pool",
        targetId: validPoolId,
        metadata: { providerConnectionId: validConnId },
      });

      const full = await this.fetchPoolWithMembers(tx, context.organizationId, validPoolId);
      return full!;
    });

    return toSanitizedPool(updated);
  }

  /**
   * Atomically reserves estimated capacity from a Drive pool according to its allocation policy.
   * Uses row-level locks in PostgreSQL to prevent concurrent over-allocation races.
   */
  async allocate(
    actor: AuthenticatedActor,
    organizationId: string,
    poolId: string,
    rawInput: unknown,
    now = new Date(),
  ): Promise<AllocationDecision> {
    const validPoolId = validateInput(uuidSchema, poolId);
    const input = validateProviderInput(allocateFromPoolInputSchema, rawInput);

    return runInTransaction(this.prisma, async (tx) => {
      const context = await requireActiveOrgMembership(
        tx,
        this.membershipRepo,
        actor,
        organizationId,
        PERMISSIONS.POOL_UPDATE,
      );

      await lockPoolAndConnections(tx, context.organizationId, validPoolId);

      const pool = await this.fetchPoolWithMembers(tx, context.organizationId, validPoolId);
      if (!pool) {
        throw new NotFoundError("Storage pool not found");
      }
      if (pool.status !== "ACTIVE") {
        throw new PoolAllocationError("POOL_PAUSED", "Storage pool is currently paused");
      }
      if (pool.members.length === 0) {
        throw new PoolAllocationError(
          "POOL_EMPTY",
          "Storage pool has no configured Drive accounts",
        );
      }

      const exclusionCounts: Record<string, number> = {};
      const eligibleCandidates: Array<{
        member: PoolMemberWithConnection;
        index: number;
        effectiveAvailable: bigint;
        confidence: QuotaConfidence;
        isStale: boolean;
      }> = [];

      // Stable base ordering for deterministic round-robin and tie-breaking
      const stableMembers = [...pool.members].sort((a, b) => {
        const timeDiff = a.createdAt.getTime() - b.createdAt.getTime();
        if (timeDiff !== 0) return timeDiff;
        return a.id.localeCompare(b.id);
      });

      for (let i = 0; i < stableMembers.length; i++) {
        const member = stableMembers[i]!;
        const check = classifyMemberEligibility(
          pool,
          member,
          input.requiredBytes,
          input.allowStaleQuota,
          now,
        );
        if (check.eligible && check.effectiveAvailable !== null) {
          eligibleCandidates.push({
            member,
            index: i,
            effectiveAvailable: check.effectiveAvailable,
            confidence: check.confidence,
            isStale: check.isStale,
          });
        } else if (check.reason) {
          exclusionCounts[check.reason] = (exclusionCounts[check.reason] ?? 0) + 1;
        }
      }

      if (eligibleCandidates.length === 0) {
        const staleOnly = (exclusionCounts.STALE_QUOTA ?? 0) > 0 && !input.allowStaleQuota;
        throw new PoolAllocationError(
          staleOnly ? "POOL_QUOTA_STALE" : "POOL_EXHAUSTED",
          staleOnly
            ? "Pool accounts have stale quota observations; refresh quota before allocating"
            : "No eligible Google Drive account in the pool has sufficient estimated capacity",
          exclusionCounts,
        );
      }

      let chosen = eligibleCandidates[0]!;
      let nextCursor = pool.roundRobinCursor;

      if (pool.allocationPolicy === "MOST_AVAILABLE") {
        eligibleCandidates.sort((a, b) => {
          if (b.effectiveAvailable > a.effectiveAvailable) return 1;
          if (b.effectiveAvailable < a.effectiveAvailable) return -1;
          if (a.member.priority !== b.member.priority) {
            return a.member.priority - b.member.priority;
          }
          return a.member.id.localeCompare(b.member.id);
        });
        chosen = eligibleCandidates[0]!;
      } else if (pool.allocationPolicy === "PRIORITY") {
        eligibleCandidates.sort((a, b) => {
          if (a.member.priority !== b.member.priority) {
            return a.member.priority - b.member.priority;
          }
          if (b.effectiveAvailable > a.effectiveAvailable) return 1;
          if (b.effectiveAvailable < a.effectiveAvailable) return -1;
          return a.member.id.localeCompare(b.member.id);
        });
        chosen = eligibleCandidates[0]!;
      } else {
        // ROUND_ROBIN: select first eligible candidate starting from roundRobinCursor
        const n = stableMembers.length;
        const startOffset = ((pool.roundRobinCursor % n) + n) % n;
        let bestOffset = Number.MAX_SAFE_INTEGER;
        for (const candidate of eligibleCandidates) {
          const offset = (candidate.index - startOffset + n) % n;
          if (offset < bestOffset) {
            bestOffset = offset;
            chosen = candidate;
          }
        }
        nextCursor = (chosen.index + 1) % n;
      }

      const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000);
      const conn = chosen.member.providerConnection;

      const updatedConn = await tx.storageProviderConnection.update({
        where: { id_organizationId: { id: conn.id, organizationId: context.organizationId } },
        data: {
          reservedBytes: conn.reservedBytes + input.requiredBytes,
        },
      });

      await tx.storagePoolMember.update({
        where: { id: chosen.member.id },
        data: { lastAllocatedAt: now },
      });

      if (nextCursor !== pool.roundRobinCursor) {
        await tx.storagePool.update({
          where: { id_organizationId: { id: pool.id, organizationId: context.organizationId } },
          data: { roundRobinCursor: nextCursor },
        });
      }

      const reservation = await tx.quotaReservation.create({
        data: {
          organizationId: context.organizationId,
          poolId: pool.id,
          providerConnectionId: conn.id,
          reservedBytes: input.requiredBytes,
          status: "ACTIVE",
          purpose: input.purpose,
          expiresAt,
        },
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "pool.allocation_reserved",
        targetType: "storage_pool",
        targetId: pool.id,
        metadata: {
          reservationId: reservation.id,
          providerConnectionId: conn.id,
          reservedBytes: input.requiredBytes.toString(),
          policy: pool.allocationPolicy,
          quotaConfidence: chosen.confidence,
          usedStaleQuota: chosen.isStale,
        },
      });

      return {
        reservation: toSanitizedReservation(reservation),
        selectedConnection: toSanitizedConnection(updatedConn, pool.quotaStaleAfterSeconds, now),
        policyApplied: pool.allocationPolicy,
        usedStaleQuota: chosen.isStale,
        quotaConfidenceAtAllocation: chosen.confidence,
        isCapacityGuaranteed: false,
        disclaimer: PERSONAL_DRIVE_CAPACITY_DISCLAIMER,
      };
    });
  }

  async releaseReservation(
    actor: AuthenticatedActor,
    organizationId: string,
    poolId: string,
    reservationId: string,
    now = new Date(),
  ): Promise<SanitizedQuotaReservation> {
    const validPoolId = validateInput(uuidSchema, poolId);
    const validReservationId = validateInput(uuidSchema, reservationId);

    return runInTransaction(this.prisma, async (tx) => {
      const context = await requireActiveOrgMembership(
        tx,
        this.membershipRepo,
        actor,
        organizationId,
        PERMISSIONS.POOL_UPDATE,
      );

      await lockPoolAndConnections(tx, context.organizationId, validPoolId);

      const reservation = await tx.quotaReservation.findFirst({
        where: {
          id: validReservationId,
          poolId: validPoolId,
          organizationId: context.organizationId,
        },
      });
      if (!reservation) {
        throw new NotFoundError("Quota reservation not found");
      }

      if (reservation.status !== "ACTIVE") {
        return toSanitizedReservation(reservation);
      }

      const updatedCount = await tx.quotaReservation.updateMany({
        where: { id: reservation.id, status: "ACTIVE" },
        data: { status: "RELEASED", releasedAt: now },
      });

      if (updatedCount.count > 0) {
        const conn = await this.connectionRepo.findById(
          tx,
          context.organizationId,
          reservation.providerConnectionId,
        );
        if (conn) {
          const nextReserved =
            conn.reservedBytes > reservation.reservedBytes
              ? conn.reservedBytes - reservation.reservedBytes
              : 0n;
          await this.connectionRepo.update(tx, context.organizationId, conn.id, {
            reservedBytes: nextReserved,
          });
        }

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "pool.allocation_released",
          targetType: "quota_reservation",
          targetId: reservation.id,
          metadata: {
            poolId: validPoolId,
            providerConnectionId: reservation.providerConnectionId,
            releasedBytes: reservation.reservedBytes.toString(),
          },
        });
      }

      const reloaded = await tx.quotaReservation.findUnique({ where: { id: reservation.id } });
      return toSanitizedReservation(
        reloaded ?? { ...reservation, status: "RELEASED", releasedAt: now },
      );
    });
  }

  /**
   * Reclaims expired ACTIVE reservations across all organizations (used by scheduled Inngest cron).
   */
  async reclaimExpiredReservations(
    now = new Date(),
    limit = 100,
  ): Promise<{ reclaimedCount: number }> {
    const expired = await this.prisma.quotaReservation.findMany({
      where: {
        status: "ACTIVE",
        expiresAt: { lte: now },
      },
      take: limit,
      orderBy: { expiresAt: "asc" },
    });

    let reclaimedCount = 0;
    for (const item of expired) {
      const didReclaim = await runInTransaction(this.prisma, async (tx) => {
        await lockPoolAndConnections(tx, item.organizationId, item.poolId);
        const claimed = await tx.quotaReservation.updateMany({
          where: { id: item.id, status: "ACTIVE", expiresAt: { lte: now } },
          data: { status: "EXPIRED", releasedAt: now },
        });
        if (claimed.count === 0) {
          return false;
        }

        const conn = await this.connectionRepo.findById(
          tx,
          item.organizationId,
          item.providerConnectionId,
        );
        if (conn) {
          const nextReserved =
            conn.reservedBytes > item.reservedBytes ? conn.reservedBytes - item.reservedBytes : 0n;
          await this.connectionRepo.update(tx, item.organizationId, conn.id, {
            reservedBytes: nextReserved,
          });
        }
        return true;
      });
      if (didReclaim) {
        reclaimedCount += 1;
      }
    }

    return { reclaimedCount };
  }
}
