import { randomUUID } from "node:crypto";
import {
  PERMISSIONS,
  Prisma,
  type BuckItPrismaClient,
  type OrganizationUsageState,
  type ProviderType,
  type UsageEvent,
  type UsageEventType,
  type UsageGranularity,
  type UsageRequestClass,
} from "@buckit/db";
import {
  AuditEventRepository,
  MembershipRepository,
  auditActorFields,
  requireActiveOrgMembership,
  runInTransaction,
  validateInput,
  type AuthenticatedActor,
  type DbClient,
} from "@buckit/identity";
import { PlanQuotaExceededError } from "./errors.js";
import {
  PlanService,
  toSanitizedEffectivePlan,
  type SanitizedEffectivePlan,
} from "./plan-service.js";
import {
  listUsageAggregatesQuerySchema,
  listUsageEventsQuerySchema,
  reconcileUsageInputSchema,
} from "./schemas.js";

export interface UsageEventInput {
  organizationId: string;
  bucketId?: string | null | undefined;
  providerConnectionId?: string | null | undefined;
  providerType?: ProviderType | null | undefined;
  eventType: UsageEventType;
  requestClass?: UsageRequestClass | null | undefined;
  operation: string;
  quantity: bigint;
  idempotencyKey: string;
  metadata?: Record<string, unknown> | undefined;
  occurredAt?: Date | undefined;
}

export interface CommittedSegmentDeltaInput {
  providerConnectionId: string;
  providerType: ProviderType;
  sizeBytes: bigint;
}

export interface ReconciliationDriftItem {
  scope: "logical_storage" | "reserved_bytes" | "provider_storage" | "aggregate_totals";
  metric: string;
  expected: string;
  actual: string;
  providerConnectionId?: string | undefined;
}

export interface ReconciliationReport {
  organizationId: string;
  granularity: UsageGranularity;
  checkedAt: Date;
  healthy: boolean;
  repaired: boolean;
  manifestLogicalStoredBytes: string;
  eventsLogicalStoredBytes: string;
  aggregateLogicalStoredBytes: string;
  stateLogicalStoredBytes: string;
  manifestReservedBytes: string;
  stateReservedBytes: string;
  providerComparisons: Array<{
    providerConnectionId: string;
    providerType: ProviderType;
    manifestStoredBytes: string;
    eventsStoredBytes: string;
    aggregateStoredBytes: string;
  }>;
  drifts: ReconciliationDriftItem[];
}

export function getUtcPeriodBounds(
  granularity: UsageGranularity,
  at: Date,
): { periodStart: Date; periodEnd: Date } {
  const year = at.getUTCFullYear();
  const month = at.getUTCMonth();
  const day = at.getUTCDate();
  const hour = at.getUTCHours();

  if (granularity === "HOURLY") {
    const start = new Date(Date.UTC(year, month, day, hour, 0, 0, 0));
    const end = new Date(Date.UTC(year, month, day, hour + 1, 0, 0, 0));
    return { periodStart: start, periodEnd: end };
  }
  if (granularity === "DAILY") {
    const start = new Date(Date.UTC(year, month, day, 0, 0, 0, 0));
    const end = new Date(Date.UTC(year, month, day + 1, 0, 0, 0, 0));
    return { periodStart: start, periodEnd: end };
  }

  const start = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0));
  return { periodStart: start, periodEnd: end };
}

async function lockUsageStateRow(tx: DbClient, organizationId: string): Promise<void> {
  if (typeof (tx as { $executeRaw?: unknown }).$executeRaw === "function") {
    await tx.$executeRaw(
      Prisma.sql`SELECT organization_id FROM organization_usage_states WHERE organization_id = ${organizationId} FOR UPDATE`,
    );
  }
}

export function classifyS3Operation(operation: string): UsageRequestClass {
  switch (operation) {
    case "GetObject":
    case "HeadObject":
    case "HeadBucket":
    case "GetBucketLocation":
    case "GetBucketCors":
    case "GetBucketPolicy":
    case "GetBucketVersioning":
    case "GetBucketLifecycleConfiguration":
    case "GetObjectTagging":
      return "READ";
    case "ListBuckets":
    case "ListObjects":
    case "ListObjectsV2":
    case "ListObjectVersions":
    case "ListParts":
      return "LIST";
    case "PutObject":
    case "CreateBucket":
    case "CreateMultipartUpload":
    case "UploadPart":
    case "CompleteMultipartUpload":
    case "PutBucketCors":
    case "PutBucketPolicy":
    case "PutBucketVersioning":
    case "PutBucketLifecycleConfiguration":
    case "PutObjectTagging":
      return "WRITE";
    case "DeleteObject":
    case "DeleteBucket":
    case "AbortMultipartUpload":
    case "DeleteBucketCors":
    case "DeleteBucketPolicy":
    case "DeleteBucketLifecycleConfiguration":
    case "DeleteObjectTagging":
      return "DELETE";
    default:
      return "OTHER";
  }
}

export class UsageMeteringService {
  private readonly prisma: BuckItPrismaClient;
  private readonly planService: PlanService;
  private readonly membershipRepo: MembershipRepository;
  private readonly auditRepo: AuditEventRepository;

  constructor(deps: {
    prisma: BuckItPrismaClient;
    planService?: PlanService | undefined;
    membershipRepo?: MembershipRepository | undefined;
    auditRepo?: AuditEventRepository | undefined;
  }) {
    this.prisma = deps.prisma;
    this.planService = deps.planService ?? new PlanService({ prisma: deps.prisma });
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
  }

  async ensureAndLockUsageStateInTx(
    tx: DbClient,
    organizationId: string,
    now = new Date(),
  ): Promise<OrganizationUsageState> {
    const monthStart = getUtcPeriodBounds("MONTHLY", now).periodStart;

    let state = await tx.organizationUsageState.findUnique({ where: { organizationId } });
    if (!state) {
      await tx.organizationUsageState.createMany({
        data: [{ organizationId, monthPeriodStart: monthStart }],
        skipDuplicates: true,
      });
    }

    await lockUsageStateRow(tx, organizationId);
    state = (await tx.organizationUsageState.findUnique({ where: { organizationId } }))!;

    if (state.monthPeriodStart.getTime() < monthStart.getTime()) {
      state = await tx.organizationUsageState.update({
        where: { organizationId },
        data: {
          monthPeriodStart: monthStart,
          monthIngressBytes: 0n,
          monthEgressBytes: 0n,
          monthRequestCount: 0n,
        },
      });
    }

    return state;
  }

  async enforceAndReserveUploadQuotaInTx(
    tx: DbClient,
    params: {
      organizationId: string;
      requiredBytes: bigint;
      quotaCheckBytes?: bigint | undefined;
      now?: Date | undefined;
    },
  ): Promise<void> {
    const now = params.now ?? new Date();
    const state = await this.ensureAndLockUsageStateInTx(tx, params.organizationId, now);
    const plan = await this.planService.getOrganizationEffectivePlanInTx(tx, params.organizationId);
    const checkBytes =
      params.quotaCheckBytes !== undefined && params.quotaCheckBytes > params.requiredBytes
        ? params.quotaCheckBytes
        : params.requiredBytes;

    if (plan.hardQuotaEnforcement) {
      if (
        plan.maxStorageBytes !== null &&
        state.logicalStoredBytes + state.reservedBytes + checkBytes > plan.maxStorageBytes
      ) {
        throw new PlanQuotaExceededError({
          resourceType: "STORAGE_BYTES",
          limit: plan.maxStorageBytes,
          current: state.logicalStoredBytes + state.reservedBytes,
          requested: checkBytes,
        });
      }

      if (
        plan.maxMonthlyIngressBytes !== null &&
        state.monthIngressBytes + checkBytes > plan.maxMonthlyIngressBytes
      ) {
        throw new PlanQuotaExceededError({
          resourceType: "MONTHLY_INGRESS_BYTES",
          limit: plan.maxMonthlyIngressBytes,
          current: state.monthIngressBytes,
          requested: checkBytes,
        });
      }

      if (
        plan.maxMonthlyRequests !== null &&
        state.monthRequestCount + 1n > plan.maxMonthlyRequests
      ) {
        throw new PlanQuotaExceededError({
          resourceType: "MONTHLY_REQUESTS",
          limit: plan.maxMonthlyRequests,
          current: state.monthRequestCount,
          requested: 1n,
        });
      }
    }

    await tx.organizationUsageState.update({
      where: { organizationId: params.organizationId },
      data: {
        reservedBytes: state.reservedBytes + params.requiredBytes,
      },
    });
  }

  async enforceResourceCountLimit(params: {
    organizationId: string;
    resource: "MAX_BUCKETS" | "MAX_PROVIDER_CONNECTIONS" | "MAX_ACCESS_KEYS";
    now?: Date | undefined;
  }): Promise<void> {
    const plan = await this.planService.getOrganizationEffectivePlanInTx(
      this.prisma,
      params.organizationId,
    );
    if (!plan.hardQuotaEnforcement) {
      return;
    }

    if (params.resource === "MAX_BUCKETS" && plan.maxBuckets !== null) {
      const count = await this.prisma.bucket.count({
        where: { organizationId: params.organizationId, status: "ACTIVE" },
      });
      if (count >= plan.maxBuckets) {
        throw new PlanQuotaExceededError({
          resourceType: "MAX_BUCKETS",
          limit: BigInt(plan.maxBuckets),
          current: BigInt(count),
          requested: 1n,
        });
      }
    }

    if (params.resource === "MAX_PROVIDER_CONNECTIONS" && plan.maxProviderConnections !== null) {
      const count = await this.prisma.storageProviderConnection.count({
        where: {
          organizationId: params.organizationId,
          status: { not: "DISCONNECTED" },
        },
      });
      if (count >= plan.maxProviderConnections) {
        throw new PlanQuotaExceededError({
          resourceType: "MAX_PROVIDER_CONNECTIONS",
          limit: BigInt(plan.maxProviderConnections),
          current: BigInt(count),
          requested: 1n,
        });
      }
    }

    if (params.resource === "MAX_ACCESS_KEYS" && plan.maxAccessKeys !== null) {
      const count = await this.prisma.s3AccessKey.count({
        where: { organizationId: params.organizationId, status: "ACTIVE" },
      });
      if (count >= plan.maxAccessKeys) {
        throw new PlanQuotaExceededError({
          resourceType: "MAX_ACCESS_KEYS",
          limit: BigInt(plan.maxAccessKeys),
          current: BigInt(count),
          requested: 1n,
        });
      }
    }
  }

  async enforceMonthlyRateAndEgressLimits(params: {
    organizationId: string;
    additionalEgressBytes?: bigint | undefined;
    additionalRequests?: bigint | undefined;
    now?: Date | undefined;
  }): Promise<void> {
    const now = params.now ?? new Date();
    const plan = await this.planService.getOrganizationEffectivePlanInTx(
      this.prisma,
      params.organizationId,
    );
    if (!plan.hardQuotaEnforcement) {
      return;
    }
    if (plan.maxMonthlyRequests === null && plan.maxMonthlyEgressBytes === null) {
      return;
    }

    const monthStart = getUtcPeriodBounds("MONTHLY", now).periodStart;
    const state = await this.prisma.organizationUsageState.findUnique({
      where: { organizationId: params.organizationId },
    });
    const sameMonth = state && state.monthPeriodStart.getTime() >= monthStart.getTime();
    const currentReq = sameMonth ? state.monthRequestCount : 0n;
    const currentEgress = sameMonth ? state.monthEgressBytes : 0n;

    const reqInc = params.additionalRequests ?? 1n;
    if (plan.maxMonthlyRequests !== null && currentReq + reqInc > plan.maxMonthlyRequests) {
      throw new PlanQuotaExceededError({
        resourceType: "MONTHLY_REQUESTS",
        limit: plan.maxMonthlyRequests,
        current: currentReq,
        requested: reqInc,
      });
    }

    const egressInc = params.additionalEgressBytes ?? 0n;
    if (
      egressInc > 0n &&
      plan.maxMonthlyEgressBytes !== null &&
      currentEgress + egressInc > plan.maxMonthlyEgressBytes
    ) {
      throw new PlanQuotaExceededError({
        resourceType: "MONTHLY_EGRESS_BYTES",
        limit: plan.maxMonthlyEgressBytes,
        current: currentEgress,
        requested: egressInc,
      });
    }
  }

  async adjustReservationBytesInTx(
    tx: DbClient,
    organizationId: string,
    deltaBytes: bigint,
    now = new Date(),
  ): Promise<void> {
    if (deltaBytes === 0n) return;
    const state = await this.ensureAndLockUsageStateInTx(tx, organizationId, now);
    const nextReserved = state.reservedBytes + deltaBytes;
    await tx.organizationUsageState.update({
      where: { organizationId },
      data: {
        reservedBytes: nextReserved > 0n ? nextReserved : 0n,
      },
    });
  }

  async recordEventsInTx(tx: DbClient, inputs: readonly UsageEventInput[]): Promise<number> {
    if (inputs.length === 0) return 0;

    const insertedRows = await tx.usageEvent.createManyAndReturn({
      data: inputs.map((ev) => ({
        organizationId: ev.organizationId,
        bucketId: ev.bucketId ?? null,
        providerConnectionId: ev.providerConnectionId ?? null,
        providerType: ev.providerType ?? null,
        eventType: ev.eventType,
        requestClass: ev.requestClass ?? null,
        operation: ev.operation,
        quantity: ev.quantity,
        idempotencyKey: ev.idempotencyKey,
        metadata: (ev.metadata ?? {}) as Prisma.InputJsonValue,
        occurredAt: ev.occurredAt ?? new Date(),
      })),
      skipDuplicates: true,
    });

    const deltaByOrg = new Map<
      string,
      { ingress: bigint; egress: bigint; requests: bigint; latestAt: Date }
    >();

    for (const row of insertedRows) {
      const entry = deltaByOrg.get(row.organizationId) ?? {
        ingress: 0n,
        egress: 0n,
        requests: 0n,
        latestAt: row.occurredAt,
      };
      if (row.eventType === "INGRESS_BYTES") entry.ingress += row.quantity;
      if (row.eventType === "EGRESS_BYTES") entry.egress += row.quantity;
      if (row.eventType === "REQUEST") entry.requests += row.quantity;
      if (row.occurredAt.getTime() > entry.latestAt.getTime()) entry.latestAt = row.occurredAt;
      deltaByOrg.set(row.organizationId, entry);
    }

    for (const [orgId, d] of deltaByOrg.entries()) {
      if (d.ingress === 0n && d.egress === 0n && d.requests === 0n) continue;
      const state = await this.ensureAndLockUsageStateInTx(tx, orgId, d.latestAt);
      await tx.organizationUsageState.update({
        where: { organizationId: orgId },
        data: {
          monthIngressBytes: state.monthIngressBytes + d.ingress,
          monthEgressBytes: state.monthEgressBytes + d.egress,
          monthRequestCount: state.monthRequestCount + d.requests,
        },
      });
    }

    return insertedRows.length;
  }

  async recordEvents(inputs: readonly UsageEventInput[]): Promise<number> {
    if (inputs.length === 0) return 0;
    return runInTransaction(this.prisma, async (tx) => this.recordEventsInTx(tx, inputs));
  }

  async commitStorageUploadInTx(
    tx: DbClient,
    params: {
      organizationId: string;
      bucketId: string;
      uploadOperationId: string;
      operation: string;
      actualBytes: bigint;
      replacedObjectBytes: bigint;
      reservedBytesToRelease: bigint;
      committedSegments: readonly CommittedSegmentDeltaInput[];
      supersededSegments?: readonly CommittedSegmentDeltaInput[] | undefined;
      occurredAt?: Date | undefined;
    },
  ): Promise<void> {
    const occurredAt = params.occurredAt ?? new Date();
    const state = await this.ensureAndLockUsageStateInTx(tx, params.organizationId, occurredAt);

    const netLogicalDelta = params.actualBytes - params.replacedObjectBytes;
    const nextLogical =
      state.logicalStoredBytes + netLogicalDelta > 0n
        ? state.logicalStoredBytes + netLogicalDelta
        : 0n;
    const nextReserved =
      state.reservedBytes > params.reservedBytesToRelease
        ? state.reservedBytes - params.reservedBytesToRelease
        : 0n;

    await tx.organizationUsageState.update({
      where: { organizationId: params.organizationId },
      data: {
        logicalStoredBytes: nextLogical,
        reservedBytes: nextReserved,
      },
    });

    const events: UsageEventInput[] = [
      {
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        eventType: "STORAGE_DELTA",
        operation: params.operation,
        quantity: netLogicalDelta,
        idempotencyKey: `storage-delta:${params.uploadOperationId}`,
        metadata: {
          uploadOperationId: params.uploadOperationId,
          actualBytes: params.actualBytes.toString(),
          replacedObjectBytes: params.replacedObjectBytes.toString(),
        },
        occurredAt,
      },
      {
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        eventType: "INGRESS_BYTES",
        operation: params.operation,
        quantity: params.actualBytes,
        idempotencyKey: `ingress:${params.uploadOperationId}`,
        metadata: { uploadOperationId: params.uploadOperationId },
        occurredAt,
      },
    ];

    const committedByConn = new Map<string, { providerType: ProviderType; bytes: bigint }>();
    for (const seg of params.committedSegments) {
      const existing = committedByConn.get(seg.providerConnectionId) ?? {
        providerType: seg.providerType,
        bytes: 0n,
      };
      existing.bytes += seg.sizeBytes;
      committedByConn.set(seg.providerConnectionId, existing);
    }

    for (const [connId, info] of committedByConn.entries()) {
      events.push({
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        providerConnectionId: connId,
        providerType: info.providerType,
        eventType: "PROVIDER_STORAGE_DELTA",
        operation: params.operation,
        quantity: info.bytes,
        idempotencyKey: `provider-storage-add:${params.uploadOperationId}:${connId}`,
        occurredAt,
      });
      events.push({
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        providerConnectionId: connId,
        providerType: info.providerType,
        eventType: "PROVIDER_INGRESS_BYTES",
        operation: params.operation,
        quantity: info.bytes,
        idempotencyKey: `provider-ingress:${params.uploadOperationId}:${connId}`,
        occurredAt,
      });
    }

    if (params.supersededSegments && params.supersededSegments.length > 0) {
      const supByConn = new Map<string, { providerType: ProviderType; bytes: bigint }>();
      for (const seg of params.supersededSegments) {
        const existing = supByConn.get(seg.providerConnectionId) ?? {
          providerType: seg.providerType,
          bytes: 0n,
        };
        existing.bytes += seg.sizeBytes;
        supByConn.set(seg.providerConnectionId, existing);
      }
      for (const [connId, info] of supByConn.entries()) {
        events.push({
          organizationId: params.organizationId,
          bucketId: params.bucketId,
          providerConnectionId: connId,
          providerType: info.providerType,
          eventType: "PROVIDER_STORAGE_DELTA",
          operation: `${params.operation}:supersede`,
          quantity: -info.bytes,
          idempotencyKey: `provider-storage-sup:${params.uploadOperationId}:${connId}`,
          occurredAt,
        });
      }
    }

    await this.recordEventsInTx(tx, events);
  }

  async recordObjectDeletionInTx(
    tx: DbClient,
    params: {
      organizationId: string;
      bucketId: string;
      deletionId: string;
      deletedObjectBytes: bigint;
      deletedSegments: readonly CommittedSegmentDeltaInput[];
      occurredAt?: Date | undefined;
    },
  ): Promise<void> {
    const occurredAt = params.occurredAt ?? new Date();
    const state = await this.ensureAndLockUsageStateInTx(tx, params.organizationId, occurredAt);
    const nextLogical =
      state.logicalStoredBytes > params.deletedObjectBytes
        ? state.logicalStoredBytes - params.deletedObjectBytes
        : 0n;

    await tx.organizationUsageState.update({
      where: { organizationId: params.organizationId },
      data: { logicalStoredBytes: nextLogical },
    });

    const events: UsageEventInput[] = [
      {
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        eventType: "STORAGE_DELTA",
        operation: "DeleteObject",
        quantity: -params.deletedObjectBytes,
        idempotencyKey: `delete-storage:${params.deletionId}`,
        occurredAt,
      },
    ];

    const byConn = new Map<string, { providerType: ProviderType; bytes: bigint }>();
    for (const seg of params.deletedSegments) {
      const entry = byConn.get(seg.providerConnectionId) ?? {
        providerType: seg.providerType,
        bytes: 0n,
      };
      entry.bytes += seg.sizeBytes;
      byConn.set(seg.providerConnectionId, entry);
    }

    for (const [connId, info] of byConn.entries()) {
      events.push({
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        providerConnectionId: connId,
        providerType: info.providerType,
        eventType: "PROVIDER_STORAGE_DELTA",
        operation: "DeleteObject",
        quantity: -info.bytes,
        idempotencyKey: `delete-provider-storage:${params.deletionId}:${connId}`,
        occurredAt,
      });
    }

    await this.recordEventsInTx(tx, events);
  }

  async aggregatePendingEvents(options?: {
    organizationId?: string | undefined;
    granularities?: readonly UsageGranularity[] | undefined;
    batchSize?: number | undefined;
  }): Promise<{ processedEvents: number; markersCreated: number }> {
    const granularities: readonly UsageGranularity[] = options?.granularities ?? [
      "HOURLY",
      "DAILY",
      "MONTHLY",
    ];
    const batchSize = options?.batchSize ?? 500;
    let totalMarkers = 0;
    let processedEvents = 0;

    for (const granularity of granularities) {
      const pendingEvents: UsageEvent[] = await this.prisma.usageEvent.findMany({
        where: {
          ...(options?.organizationId ? { organizationId: options.organizationId } : {}),
          rollupMarkers: {
            none: { granularity },
          },
        },
        orderBy: [{ occurredAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        take: batchSize,
      });

      if (pendingEvents.length === 0) {
        continue;
      }

      await runInTransaction(this.prisma, async (tx) => {
        for (const ev of pendingEvents) {
          const { periodStart, periodEnd } = getUtcPeriodBounds(granularity, ev.occurredAt);
          const claimedMarker = await tx.usageEventRollupMarker.createMany({
            data: [
              {
                organizationId: ev.organizationId,
                usageEventId: ev.id,
                granularity,
                periodStart,
              },
            ],
            skipDuplicates: true,
          });
          if (claimedMarker.count === 0) {
            continue;
          }
          totalMarkers += 1;
          processedEvents += 1;

          // Upsert org-level aggregate bucket idempotently
          const existingAgg = await tx.usageAggregate.findUnique({
            where: {
              organizationId_granularity_periodStart: {
                organizationId: ev.organizationId,
                granularity,
                periodStart,
              },
            },
          });

          const isLogicalDelta = ev.eventType === "STORAGE_DELTA";
          const isIngress = ev.eventType === "INGRESS_BYTES";
          const isEgress = ev.eventType === "EGRESS_BYTES";
          const isRequest = ev.eventType === "REQUEST";

          const deltaLogical = isLogicalDelta ? ev.quantity : 0n;
          const deltaIngress = isIngress ? ev.quantity : 0n;
          const deltaEgress = isEgress ? ev.quantity : 0n;
          const deltaReq = isRequest ? ev.quantity : 0n;
          const deltaRead = isRequest && ev.requestClass === "READ" ? ev.quantity : 0n;
          const deltaWrite = isRequest && ev.requestClass === "WRITE" ? ev.quantity : 0n;
          const deltaList = isRequest && ev.requestClass === "LIST" ? ev.quantity : 0n;
          const deltaDelete = isRequest && ev.requestClass === "DELETE" ? ev.quantity : 0n;

          if (!existingAgg) {
            const prevPeriod = await tx.usageAggregate.findFirst({
              where: {
                organizationId: ev.organizationId,
                granularity,
                periodStart: { lt: periodStart },
              },
              orderBy: { periodStart: "desc" },
            });
            const baseLogicalEnd = prevPeriod?.logicalStoredBytesEnd ?? 0n;
            await tx.usageAggregate.create({
              data: {
                organizationId: ev.organizationId,
                granularity,
                periodStart,
                periodEnd,
                logicalStoredDeltaBytes: deltaLogical,
                logicalStoredBytesEnd: baseLogicalEnd + deltaLogical,
                ingressBytes: deltaIngress,
                egressBytes: deltaEgress,
                requestCount: deltaReq,
                readRequestCount: deltaRead,
                writeRequestCount: deltaWrite,
                listRequestCount: deltaList,
                deleteRequestCount: deltaDelete,
                eventCount: 1,
                lastAggregatedAt: new Date(),
              },
            });
          } else {
            await tx.usageAggregate.update({
              where: { id: existingAgg.id },
              data: {
                logicalStoredDeltaBytes: existingAgg.logicalStoredDeltaBytes + deltaLogical,
                logicalStoredBytesEnd: existingAgg.logicalStoredBytesEnd + deltaLogical,
                ingressBytes: existingAgg.ingressBytes + deltaIngress,
                egressBytes: existingAgg.egressBytes + deltaEgress,
                requestCount: existingAgg.requestCount + deltaReq,
                readRequestCount: existingAgg.readRequestCount + deltaRead,
                writeRequestCount: existingAgg.writeRequestCount + deltaWrite,
                listRequestCount: existingAgg.listRequestCount + deltaList,
                deleteRequestCount: existingAgg.deleteRequestCount + deltaDelete,
                eventCount: existingAgg.eventCount + 1,
                lastAggregatedAt: new Date(),
              },
            });
          }

          // Provider-level aggregate breakdown when event references a provider connection
          if (ev.providerConnectionId && ev.providerType) {
            const existingProvAgg = await tx.providerUsageAggregate.findUnique({
              where: {
                organizationId_providerConnectionId_granularity_periodStart: {
                  organizationId: ev.organizationId,
                  providerConnectionId: ev.providerConnectionId,
                  granularity,
                  periodStart,
                },
              },
            });

            const pDeltaStorage = ev.eventType === "PROVIDER_STORAGE_DELTA" ? ev.quantity : 0n;
            const pIngress = ev.eventType === "PROVIDER_INGRESS_BYTES" ? ev.quantity : 0n;
            const pEgress = ev.eventType === "PROVIDER_EGRESS_BYTES" ? ev.quantity : 0n;
            const pReq = isRequest ? ev.quantity : 0n;

            if (!existingProvAgg) {
              const prevProv = await tx.providerUsageAggregate.findFirst({
                where: {
                  organizationId: ev.organizationId,
                  providerConnectionId: ev.providerConnectionId,
                  granularity,
                  periodStart: { lt: periodStart },
                },
                orderBy: { periodStart: "desc" },
              });
              const baseProvEnd = prevProv?.storedBytesEnd ?? 0n;
              await tx.providerUsageAggregate.create({
                data: {
                  organizationId: ev.organizationId,
                  providerConnectionId: ev.providerConnectionId,
                  providerType: ev.providerType,
                  granularity,
                  periodStart,
                  periodEnd,
                  storedBytesDelta: pDeltaStorage,
                  storedBytesEnd: baseProvEnd + pDeltaStorage,
                  ingressBytes: pIngress,
                  egressBytes: pEgress,
                  requestCount: pReq,
                  eventCount: 1,
                  lastAggregatedAt: new Date(),
                },
              });
            } else {
              await tx.providerUsageAggregate.update({
                where: { id: existingProvAgg.id },
                data: {
                  storedBytesDelta: existingProvAgg.storedBytesDelta + pDeltaStorage,
                  storedBytesEnd: existingProvAgg.storedBytesEnd + pDeltaStorage,
                  ingressBytes: existingProvAgg.ingressBytes + pIngress,
                  egressBytes: existingProvAgg.egressBytes + pEgress,
                  requestCount: existingProvAgg.requestCount + pReq,
                  eventCount: existingProvAgg.eventCount + 1,
                  lastAggregatedAt: new Date(),
                },
              });
            }
          }
        }
      });
    }

    return { processedEvents, markersCreated: totalMarkers };
  }

  async reconcileOrganization(
    actor: AuthenticatedActor | null,
    organizationId: string,
    rawInput?: unknown,
  ): Promise<ReconciliationReport> {
    if (actor) {
      await requireActiveOrgMembership(
        this.prisma,
        this.membershipRepo,
        actor,
        organizationId,
        PERMISSIONS.USAGE_RECONCILE,
      );
    }

    const input = validateInput(reconcileUsageInputSchema, rawInput ?? {});
    const checkedAt = new Date();

    // Flush pending events so aggregates reflect the latest append-only ledger before comparing
    await this.aggregatePendingEvents({
      organizationId,
      granularities: [input.granularity],
      batchSize: 5000,
    });

    const computeReport = async (): Promise<{
      report: ReconciliationReport;
      providerDeltaDiffs: Map<string, { providerType: ProviderType; diff: bigint }>;
      logicalDiff: bigint;
      manifestLogicalStoredBytes: bigint;
      manifestReservedBytes: bigint;
    }> => {
      const [objects, segments, reservations, events, orgAggs, provAggs, usageState] =
        await Promise.all([
          this.prisma.storageObject.findMany({
            where: { organizationId, status: "ACTIVE" },
            select: { sizeBytes: true },
          }),
          this.prisma.objectSegment.findMany({
            where: { organizationId, status: "COMMITTED", isCurrent: true },
            include: {
              providerConnection: { select: { id: true, providerType: true } },
            },
          }),
          this.prisma.storageReservation.findMany({
            where: { organizationId, status: "ACTIVE" },
            select: { reservedBytes: true },
          }),
          this.prisma.usageEvent.findMany({
            where: { organizationId },
          }),
          this.prisma.usageAggregate.findMany({
            where: { organizationId, granularity: input.granularity },
          }),
          this.prisma.providerUsageAggregate.findMany({
            where: { organizationId, granularity: input.granularity },
          }),
          this.prisma.organizationUsageState.findUnique({
            where: { organizationId },
          }),
        ]);

      const manifestLogical = objects.reduce((acc, o) => acc + o.sizeBytes, 0n);
      const manifestReserved = reservations.reduce((acc, r) => acc + r.reservedBytes, 0n);

      const manifestByProvider = new Map<string, { providerType: ProviderType; bytes: bigint }>();
      for (const seg of segments) {
        const cur = manifestByProvider.get(seg.providerConnectionId) ?? {
          providerType: seg.providerConnection.providerType,
          bytes: 0n,
        };
        cur.bytes += seg.sizeBytes;
        manifestByProvider.set(seg.providerConnectionId, cur);
      }

      let eventsLogical = 0n;
      let eventsIngress = 0n;
      let eventsEgress = 0n;
      let eventsRequests = 0n;
      const eventsByProvider = new Map<string, { providerType: ProviderType; bytes: bigint }>();

      for (const ev of events) {
        if (ev.eventType === "STORAGE_DELTA") eventsLogical += ev.quantity;
        if (ev.eventType === "INGRESS_BYTES") eventsIngress += ev.quantity;
        if (ev.eventType === "EGRESS_BYTES") eventsEgress += ev.quantity;
        if (ev.eventType === "REQUEST") eventsRequests += ev.quantity;
        if (
          ev.eventType === "PROVIDER_STORAGE_DELTA" &&
          ev.providerConnectionId &&
          ev.providerType
        ) {
          const cur = eventsByProvider.get(ev.providerConnectionId) ?? {
            providerType: ev.providerType,
            bytes: 0n,
          };
          cur.bytes += ev.quantity;
          eventsByProvider.set(ev.providerConnectionId, cur);
        }
      }

      const aggLogical = orgAggs.reduce((acc, a) => acc + a.logicalStoredDeltaBytes, 0n);
      const aggIngress = orgAggs.reduce((acc, a) => acc + a.ingressBytes, 0n);
      const aggEgress = orgAggs.reduce((acc, a) => acc + a.egressBytes, 0n);
      const aggRequests = orgAggs.reduce((acc, a) => acc + a.requestCount, 0n);

      const aggByProvider = new Map<string, { providerType: ProviderType; bytes: bigint }>();
      for (const pa of provAggs) {
        const cur = aggByProvider.get(pa.providerConnectionId) ?? {
          providerType: pa.providerType,
          bytes: 0n,
        };
        cur.bytes += pa.storedBytesDelta;
        aggByProvider.set(pa.providerConnectionId, cur);
      }

      const stateLogical = usageState?.logicalStoredBytes ?? 0n;
      const stateReserved = usageState?.reservedBytes ?? 0n;

      const drifts: ReconciliationDriftItem[] = [];
      if (manifestLogical !== eventsLogical) {
        drifts.push({
          scope: "logical_storage",
          metric: "manifest_vs_events_logical_stored_bytes",
          expected: manifestLogical.toString(),
          actual: eventsLogical.toString(),
        });
      }
      if (manifestLogical !== aggLogical) {
        drifts.push({
          scope: "aggregate_totals",
          metric: "manifest_vs_aggregate_logical_stored_bytes",
          expected: manifestLogical.toString(),
          actual: aggLogical.toString(),
        });
      }
      if (manifestLogical !== stateLogical) {
        drifts.push({
          scope: "logical_storage",
          metric: "manifest_vs_state_logical_stored_bytes",
          expected: manifestLogical.toString(),
          actual: stateLogical.toString(),
        });
      }
      if (manifestReserved !== stateReserved) {
        drifts.push({
          scope: "reserved_bytes",
          metric: "active_reservations_vs_state_reserved_bytes",
          expected: manifestReserved.toString(),
          actual: stateReserved.toString(),
        });
      }
      if (eventsIngress !== aggIngress) {
        drifts.push({
          scope: "aggregate_totals",
          metric: "events_vs_aggregate_ingress_bytes",
          expected: eventsIngress.toString(),
          actual: aggIngress.toString(),
        });
      }
      if (eventsEgress !== aggEgress) {
        drifts.push({
          scope: "aggregate_totals",
          metric: "events_vs_aggregate_egress_bytes",
          expected: eventsEgress.toString(),
          actual: aggEgress.toString(),
        });
      }
      if (eventsRequests !== aggRequests) {
        drifts.push({
          scope: "aggregate_totals",
          metric: "events_vs_aggregate_request_count",
          expected: eventsRequests.toString(),
          actual: aggRequests.toString(),
        });
      }

      const allConnIds = new Set<string>([
        ...manifestByProvider.keys(),
        ...eventsByProvider.keys(),
        ...aggByProvider.keys(),
      ]);
      const providerComparisons: ReconciliationReport["providerComparisons"] = [];
      const providerDeltaDiffs = new Map<string, { providerType: ProviderType; diff: bigint }>();

      for (const connId of [...allConnIds].sort()) {
        const man = manifestByProvider.get(connId);
        const evp = eventsByProvider.get(connId);
        const agp = aggByProvider.get(connId);
        const pType = (man ?? evp ?? agp)!.providerType;
        const mBytes = man?.bytes ?? 0n;
        const eBytes = evp?.bytes ?? 0n;
        const aBytes = agp?.bytes ?? 0n;

        providerComparisons.push({
          providerConnectionId: connId,
          providerType: pType,
          manifestStoredBytes: mBytes.toString(),
          eventsStoredBytes: eBytes.toString(),
          aggregateStoredBytes: aBytes.toString(),
        });

        if (mBytes !== eBytes || mBytes !== aBytes) {
          drifts.push({
            scope: "provider_storage",
            metric: "provider_stored_bytes_mismatch",
            expected: mBytes.toString(),
            actual: `events=${eBytes.toString()},aggregates=${aBytes.toString()}`,
            providerConnectionId: connId,
          });
        }
        if (mBytes !== eBytes) {
          providerDeltaDiffs.set(connId, { providerType: pType, diff: mBytes - eBytes });
        }
      }

      return {
        report: {
          organizationId,
          granularity: input.granularity,
          checkedAt,
          healthy: drifts.length === 0,
          repaired: false,
          manifestLogicalStoredBytes: manifestLogical.toString(),
          eventsLogicalStoredBytes: eventsLogical.toString(),
          aggregateLogicalStoredBytes: aggLogical.toString(),
          stateLogicalStoredBytes: stateLogical.toString(),
          manifestReservedBytes: manifestReserved.toString(),
          stateReservedBytes: stateReserved.toString(),
          providerComparisons,
          drifts,
        },
        providerDeltaDiffs,
        logicalDiff: manifestLogical - eventsLogical,
        manifestLogicalStoredBytes: manifestLogical,
        manifestReservedBytes: manifestReserved,
      };
    };

    const initial = await computeReport();
    if (initial.report.healthy || !input.autoRepair) {
      return initial.report;
    }

    // Apply idempotent reconciliation repair events + update UsageState
    const repairId = randomUUID();
    const adjustEvents: UsageEventInput[] = [];
    if (initial.logicalDiff !== 0n) {
      adjustEvents.push({
        organizationId,
        eventType: "STORAGE_DELTA",
        operation: "ReconcileAdjustment",
        quantity: initial.logicalDiff,
        idempotencyKey: `reconcile-logical:${repairId}`,
        metadata: { reason: "manifest_reconciliation_repair" },
        occurredAt: checkedAt,
      });
    }
    for (const [connId, info] of initial.providerDeltaDiffs.entries()) {
      adjustEvents.push({
        organizationId,
        providerConnectionId: connId,
        providerType: info.providerType,
        eventType: "PROVIDER_STORAGE_DELTA",
        operation: "ReconcileAdjustment",
        quantity: info.diff,
        idempotencyKey: `reconcile-provider:${repairId}:${connId}`,
        metadata: { reason: "manifest_reconciliation_repair" },
        occurredAt: checkedAt,
      });
    }

    await runInTransaction(this.prisma, async (tx) => {
      if (adjustEvents.length > 0) {
        await this.recordEventsInTx(tx, adjustEvents);
      }
      const state = await this.ensureAndLockUsageStateInTx(tx, organizationId, checkedAt);
      await tx.organizationUsageState.update({
        where: { organizationId: state.organizationId },
        data: {
          logicalStoredBytes: initial.manifestLogicalStoredBytes,
          reservedBytes: initial.manifestReservedBytes,
          lastReconciledAt: checkedAt,
        },
      });
      await this.auditRepo.record(tx, {
        ...(actor ? auditActorFields(actor) : {}),
        organizationId,
        action: "usage.reconciled",
        targetType: "organization_usage_state",
        targetId: organizationId,
        metadata: {
          repaired: true,
          driftCount: initial.report.drifts.length,
        },
      });
    });

    await this.aggregatePendingEvents({
      organizationId,
      granularities: ["HOURLY", "DAILY", "MONTHLY"],
      batchSize: 5000,
    });

    const verified = await computeReport();
    return {
      ...verified.report,
      repaired: true,
    };
  }

  async getOrganizationUsageSummary(
    actor: AuthenticatedActor,
    organizationId: string,
    now = new Date(),
  ): Promise<{
    plan: SanitizedEffectivePlan;
    usageState: {
      logicalStoredBytes: string;
      reservedBytes: string;
      monthPeriodStart: Date;
      monthIngressBytes: string;
      monthEgressBytes: string;
      monthRequestCount: string;
      lastReconciledAt: Date | null;
    };
    counts: {
      buckets: number;
      providerConnections: number;
      accessKeys: number;
    };
  }> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.USAGE_READ,
    );

    const monthStart = getUtcPeriodBounds("MONTHLY", now).periodStart;
    const [plan, rawState, bucketsCount, providersCount, keysCount] = await Promise.all([
      this.planService.getOrganizationEffectivePlanInTx(this.prisma, context.organizationId),
      this.prisma.organizationUsageState.findUnique({
        where: { organizationId: context.organizationId },
      }),
      this.prisma.bucket.count({
        where: { organizationId: context.organizationId, status: "ACTIVE" },
      }),
      this.prisma.storageProviderConnection.count({
        where: { organizationId: context.organizationId, status: { not: "DISCONNECTED" } },
      }),
      this.prisma.s3AccessKey.count({
        where: { organizationId: context.organizationId, status: "ACTIVE" },
      }),
    ]);

    const sameMonth = rawState && rawState.monthPeriodStart.getTime() >= monthStart.getTime();
    return {
      plan: toSanitizedEffectivePlan(plan),
      usageState: {
        logicalStoredBytes: (rawState?.logicalStoredBytes ?? 0n).toString(),
        reservedBytes: (rawState?.reservedBytes ?? 0n).toString(),
        monthPeriodStart: sameMonth ? rawState.monthPeriodStart : monthStart,
        monthIngressBytes: (sameMonth ? rawState.monthIngressBytes : 0n).toString(),
        monthEgressBytes: (sameMonth ? rawState.monthEgressBytes : 0n).toString(),
        monthRequestCount: (sameMonth ? rawState.monthRequestCount : 0n).toString(),
        lastReconciledAt: rawState?.lastReconciledAt ?? null,
      },
      counts: {
        buckets: bucketsCount,
        providerConnections: providersCount,
        accessKeys: keysCount,
      },
    };
  }

  async listOrganizationUsageEvents(
    actor: AuthenticatedActor,
    organizationId: string,
    rawQuery?: unknown,
  ) {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.USAGE_READ,
    );
    const query = validateInput(listUsageEventsQuerySchema, rawQuery ?? {});

    const events = await this.prisma.usageEvent.findMany({
      where: {
        organizationId: context.organizationId,
        ...(query.eventType ? { eventType: query.eventType } : {}),
        ...(query.providerConnectionId ? { providerConnectionId: query.providerConnectionId } : {}),
      },
      orderBy: { occurredAt: "desc" },
      take: query.limit,
    });

    return events.map((ev) => ({
      ...ev,
      quantity: ev.quantity.toString(),
    }));
  }

  async listOrganizationUsageAggregates(
    actor: AuthenticatedActor,
    organizationId: string,
    rawQuery?: unknown,
  ) {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.USAGE_READ,
    );
    const query = validateInput(listUsageAggregatesQuerySchema, rawQuery ?? {});

    const [aggregates, providerAggregates] = await Promise.all([
      this.prisma.usageAggregate.findMany({
        where: {
          organizationId: context.organizationId,
          granularity: query.granularity,
        },
        orderBy: { periodStart: "desc" },
        take: query.limit,
      }),
      this.prisma.providerUsageAggregate.findMany({
        where: {
          organizationId: context.organizationId,
          granularity: query.granularity,
        },
        orderBy: [{ periodStart: "desc" }, { providerConnectionId: "asc" }],
        take: query.limit * 20,
      }),
    ]);

    return {
      granularity: query.granularity,
      aggregates: aggregates.map((a) => ({
        ...a,
        logicalStoredDeltaBytes: a.logicalStoredDeltaBytes.toString(),
        logicalStoredBytesEnd: a.logicalStoredBytesEnd.toString(),
        ingressBytes: a.ingressBytes.toString(),
        egressBytes: a.egressBytes.toString(),
        requestCount: a.requestCount.toString(),
        readRequestCount: a.readRequestCount.toString(),
        writeRequestCount: a.writeRequestCount.toString(),
        listRequestCount: a.listRequestCount.toString(),
        deleteRequestCount: a.deleteRequestCount.toString(),
      })),
      providerAggregates: providerAggregates.map((pa) => ({
        ...pa,
        storedBytesDelta: pa.storedBytesDelta.toString(),
        storedBytesEnd: pa.storedBytesEnd.toString(),
        ingressBytes: pa.ingressBytes.toString(),
        egressBytes: pa.egressBytes.toString(),
        requestCount: pa.requestCount.toString(),
      })),
    };
  }
}
