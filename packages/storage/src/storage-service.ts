import {
  PERMISSIONS,
  Prisma,
  type Bucket,
  type BuckItPrismaClient,
  type ObjectSegment,
  type QuotaConfidence,
  type StorageObject,
  type StorageProviderConnection,
  type StorageReservation,
  type UploadOperation,
  type UploadOperationStatus,
} from "@buckit/db";
import {
  AuditEventRepository,
  ConflictError,
  MembershipRepository,
  NotFoundError,
  ProjectRepository,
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
import { ProviderConnectionRepository, type SanitizedProviderConnection } from "@buckit/providers";
import type { UsageMeteringService } from "@buckit/metering";
import { InvalidUploadStateTransitionError, ObjectPreconditionFailedError } from "./errors.js";
import {
  claimIdempotentOperation,
  computeCanonicalRequestHash,
  finalizeIdempotentOperation,
} from "./idempotency.js";
import { StoragePolicyService, type PlacementReservationResult } from "./placement-service.js";
import {
  bucketNameSchema,
  commitUploadInputSchema,
  createBucketInputSchema,
  initiateUploadInputSchema,
  listObjectsQuerySchema,
  markProviderStoredInputSchema,
  objectKeySchema,
  reserveUploadInputSchema,
  resolveReconciliationInputSchema,
  rollbackUploadInputSchema,
  updateBucketInputSchema,
} from "./schemas.js";

export const ALLOWED_UPLOAD_TRANSITIONS: Record<
  UploadOperationStatus,
  readonly UploadOperationStatus[]
> = {
  INITIATED: ["RESERVED", "FAILED"],
  RESERVED: ["UPLOADING", "FAILED"],
  UPLOADING: ["PROVIDER_STORED", "FAILED", "RECONCILIATION_REQUIRED", "ABORTED"],
  PROVIDER_STORED: ["COMMITTING", "FAILED", "RECONCILIATION_REQUIRED"],
  COMMITTING: ["COMPLETED", "FAILED", "RECONCILIATION_REQUIRED"],
  COMPLETED: [],
  FAILED: [],
  RECONCILIATION_REQUIRED: ["FAILED", "COMPLETED"],
  ABORTED: [],
};

export function assertValidUploadTransition(
  fromStatus: UploadOperationStatus,
  toStatus: UploadOperationStatus,
): void {
  const allowed = ALLOWED_UPLOAD_TRANSITIONS[fromStatus];
  if (!allowed.includes(toStatus)) {
    throw new InvalidUploadStateTransitionError(fromStatus, toStatus);
  }
}

export interface SanitizedBucket {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  defaultStoragePolicyId: string | null;
  status: Bucket["status"];
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SanitizedObjectSegment {
  id: string;
  organizationId: string;
  bucketId: string;
  objectId: string | null;
  uploadOperationId: string;
  storageReservationId: string | null;
  providerConnectionId: string;
  segmentIndex: number;
  byteOffset: string;
  sizeBytes: string;
  remoteObjectKey: string | null;
  remoteFileId: string | null;
  remoteEtag: string | null;
  checksumSha256: string | null;
  version: string | null;
  isCurrent: boolean;
  status: ObjectSegment["status"];
  supersededAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface SanitizedStorageObject {
  id: string;
  organizationId: string;
  bucketId: string;
  key: string;
  currentVersion: string;
  sizeBytes: string;
  contentType: string;
  etag: string | null;
  checksumSha256: string | null;
  metadata: Record<string, unknown>;
  status: StorageObject["status"];
  latestUploadOperationId: string | null;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
  segments?: SanitizedObjectSegment[] | undefined;
}

export interface SanitizedStorageReservation {
  id: string;
  organizationId: string;
  bucketId: string;
  uploadOperationId: string;
  storagePolicyId: string | null;
  poolId: string | null;
  providerConnectionId: string;
  reservedBytes: string;
  status: StorageReservation["status"];
  expiresAt: Date;
  committedAt: Date | null;
  releasedAt: Date | null;
  createdAt: Date;
}

export interface SanitizedUploadOperation {
  id: string;
  organizationId: string;
  bucketId: string;
  key: string;
  storagePolicyId: string | null;
  expectedBytes: string;
  actualBytes: string | null;
  contentType: string;
  metadata: Record<string, unknown>;
  expectedVersion: string | null;
  ifNoneMatch: boolean;
  targetVersion: string | null;
  status: UploadOperationStatus;
  failureCode: string | null;
  failureMessage: string | null;
  idempotencyKey: string | null;
  createdById: string | null;
  completedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  segments?: SanitizedObjectSegment[] | undefined;
  reservations?: SanitizedStorageReservation[] | undefined;
}

export interface ListObjectsPageResult {
  objects: SanitizedStorageObject[];
  nextCursor: string | null;
  isTruncated: boolean;
}

export interface ReserveUploadResult {
  upload: SanitizedUploadOperation;
  reservation: SanitizedStorageReservation;
  segment: SanitizedObjectSegment;
  selectedConnection: SanitizedProviderConnection;
  usedFallback: boolean;
  usedStaleQuota: boolean;
  quotaConfidenceAtPlacement: QuotaConfidence;
  isCapacityGuaranteed: boolean;
  disclaimer: string | null;
  replayed?: boolean | undefined;
}

export interface CommitUploadResult {
  upload: SanitizedUploadOperation;
  object: SanitizedStorageObject;
  replayed?: boolean | undefined;
}

function toSanitizedBucket(b: Bucket): SanitizedBucket {
  return {
    id: b.id,
    organizationId: b.organizationId,
    projectId: b.projectId,
    name: b.name,
    defaultStoragePolicyId: b.defaultStoragePolicyId,
    status: b.status,
    createdById: b.createdById,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
  };
}

function toSanitizedSegment(s: ObjectSegment): SanitizedObjectSegment {
  return {
    id: s.id,
    organizationId: s.organizationId,
    bucketId: s.bucketId,
    objectId: s.objectId,
    uploadOperationId: s.uploadOperationId,
    storageReservationId: s.storageReservationId,
    providerConnectionId: s.providerConnectionId,
    segmentIndex: s.segmentIndex,
    byteOffset: s.byteOffset.toString(),
    sizeBytes: s.sizeBytes.toString(),
    remoteObjectKey: s.remoteObjectKey,
    remoteFileId: s.remoteFileId,
    remoteEtag: s.remoteEtag,
    checksumSha256: s.checksumSha256,
    version: s.version !== null ? s.version.toString() : null,
    isCurrent: s.isCurrent,
    status: s.status,
    supersededAt: s.supersededAt,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function toSanitizedObject(o: StorageObject, segments?: ObjectSegment[]): SanitizedStorageObject {
  return {
    id: o.id,
    organizationId: o.organizationId,
    bucketId: o.bucketId,
    key: o.key,
    currentVersion: o.currentVersion.toString(),
    sizeBytes: o.sizeBytes.toString(),
    contentType: o.contentType,
    etag: o.etag,
    checksumSha256: o.checksumSha256,
    metadata: (o.metadata as Record<string, unknown> | null) ?? {},
    status: o.status,
    latestUploadOperationId: o.latestUploadOperationId,
    createdById: o.createdById,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    ...(segments ? { segments: segments.map(toSanitizedSegment) } : {}),
  };
}

function toSanitizedReservation(r: StorageReservation): SanitizedStorageReservation {
  return {
    id: r.id,
    organizationId: r.organizationId,
    bucketId: r.bucketId,
    uploadOperationId: r.uploadOperationId,
    storagePolicyId: r.storagePolicyId,
    poolId: r.poolId,
    providerConnectionId: r.providerConnectionId,
    reservedBytes: r.reservedBytes.toString(),
    status: r.status,
    expiresAt: r.expiresAt,
    committedAt: r.committedAt,
    releasedAt: r.releasedAt,
    createdAt: r.createdAt,
  };
}

function toSanitizedUpload(
  u: UploadOperation & { segments?: ObjectSegment[]; storageReservations?: StorageReservation[] },
): SanitizedUploadOperation {
  return {
    id: u.id,
    organizationId: u.organizationId,
    bucketId: u.bucketId,
    key: u.key,
    storagePolicyId: u.storagePolicyId,
    expectedBytes: u.expectedBytes.toString(),
    actualBytes: u.actualBytes !== null ? u.actualBytes.toString() : null,
    contentType: u.contentType,
    metadata: (u.metadata as Record<string, unknown> | null) ?? {},
    expectedVersion: u.expectedVersion !== null ? u.expectedVersion.toString() : null,
    ifNoneMatch: u.ifNoneMatch,
    targetVersion: u.targetVersion !== null ? u.targetVersion.toString() : null,
    status: u.status,
    failureCode: u.failureCode,
    failureMessage: u.failureMessage,
    idempotencyKey: u.idempotencyKey,
    createdById: u.createdById,
    completedAt: u.completedAt,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    ...(u.segments ? { segments: u.segments.map(toSanitizedSegment) } : {}),
    ...(u.storageReservations
      ? { reservations: u.storageReservations.map(toSanitizedReservation) }
      : {}),
  };
}

async function lockRow(tx: DbClient, table: string, sql: Prisma.Sql): Promise<void> {
  void table;
  if (typeof tx.$executeRaw !== "function") {
    return;
  }
  await tx.$executeRaw(sql);
}

export class BucketStorageService {
  private readonly prisma: BuckItPrismaClient;
  private readonly membershipRepo: MembershipRepository;
  private readonly projectRepo: ProjectRepository;
  private readonly connectionRepo: ProviderConnectionRepository;
  private readonly auditRepo: AuditEventRepository;
  private readonly policyService: StoragePolicyService;
  private readonly metering: UsageMeteringService | undefined;

  constructor(deps: {
    prisma: BuckItPrismaClient;
    membershipRepo?: MembershipRepository | undefined;
    projectRepo?: ProjectRepository | undefined;
    connectionRepo?: ProviderConnectionRepository | undefined;
    auditRepo?: AuditEventRepository | undefined;
    policyService?: StoragePolicyService | undefined;
    metering?: UsageMeteringService | undefined;
  }) {
    this.prisma = deps.prisma;
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.projectRepo = deps.projectRepo ?? new ProjectRepository();
    this.connectionRepo = deps.connectionRepo ?? new ProviderConnectionRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
    this.metering = deps.metering;
    this.policyService =
      deps.policyService ??
      new StoragePolicyService({
        prisma: deps.prisma,
        membershipRepo: this.membershipRepo,
        projectRepo: this.projectRepo,
        connectionRepo: this.connectionRepo,
        auditRepo: this.auditRepo,
      });
  }

  // ── Buckets ─────────────────────────────────────────────────────────────────

  async listBuckets(
    actor: AuthenticatedActor,
    organizationId: string,
    projectId?: string,
  ): Promise<SanitizedBucket[]> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.BUCKET_READ,
    );
    const validProjectId = projectId ? validateInput(uuidSchema, projectId) : undefined;
    const rows = await this.prisma.bucket.findMany({
      where: {
        organizationId: context.organizationId,
        status: "ACTIVE",
        ...(validProjectId ? { projectId: validProjectId } : {}),
      },
      orderBy: { name: "asc" },
    });
    return rows.map(toSanitizedBucket);
  }

  async getBucket(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
  ): Promise<SanitizedBucket> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.BUCKET_READ,
    );
    const bucket = await this.prisma.bucket.findFirst({
      where: {
        id: validBucketId,
        organizationId: context.organizationId,
        status: "ACTIVE",
      },
    });
    if (!bucket) {
      throw new NotFoundError("Bucket not found");
    }
    return toSanitizedBucket(bucket);
  }

  async getBucketByName(
    actor: AuthenticatedActor,
    organizationId: string,
    name: string,
  ): Promise<SanitizedBucket> {
    const validName = validateInput(bucketNameSchema, name);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.BUCKET_READ,
    );
    const bucket = await this.prisma.bucket.findUnique({
      where: { organizationId_name: { organizationId: context.organizationId, name: validName } },
    });
    if (!bucket || bucket.status !== "ACTIVE") {
      throw new NotFoundError("Bucket not found");
    }
    return toSanitizedBucket(bucket);
  }

  async createBucket(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<SanitizedBucket> {
    const input = validateInput(createBucketInputSchema, rawInput);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.BUCKET_CREATE,
    );

    const project = await this.projectRepo.findById(
      this.prisma,
      context.organizationId,
      input.projectId,
    );
    if (!project) {
      throw new NotFoundError("Project not found in organization");
    }

    await this.metering?.enforceResourceCountLimit({
      organizationId: context.organizationId,
      resource: "MAX_BUCKETS",
    });

    try {
      const created = await runInTransaction(this.prisma, async (tx) => {
        if (input.defaultStoragePolicyId) {
          const policy = await tx.storagePolicy.findUnique({
            where: {
              id_organizationId: {
                id: input.defaultStoragePolicyId,
                organizationId: context.organizationId,
              },
            },
          });
          if (!policy) {
            throw new NotFoundError("Default storage policy not found in organization");
          }
        }

        const bucket = await tx.bucket.create({
          data: {
            organizationId: context.organizationId,
            projectId: project.id,
            name: input.name,
            defaultStoragePolicyId: input.defaultStoragePolicyId ?? null,
            status: "ACTIVE",
            createdById: actor.userId,
          },
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "bucket.created",
          targetType: "bucket",
          targetId: bucket.id,
          metadata: {
            name: bucket.name,
            projectId: bucket.projectId,
            defaultStoragePolicyId: bucket.defaultStoragePolicyId,
          },
        });

        return bucket;
      });
      return toSanitizedBucket(created);
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("BucketAlreadyExists: a bucket with this name already exists");
      }
      throw error;
    }
  }

  async updateBucket(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    rawInput: unknown,
  ): Promise<SanitizedBucket> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const input = validateInput(updateBucketInputSchema, rawInput);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.BUCKET_UPDATE,
    );

    const updated = await runInTransaction(this.prisma, async (tx) => {
      const bucket = await tx.bucket.findFirst({
        where: { id: validBucketId, organizationId: context.organizationId, status: "ACTIVE" },
      });
      if (!bucket) {
        throw new NotFoundError("Bucket not found");
      }

      if (input.defaultStoragePolicyId) {
        const policy = await tx.storagePolicy.findUnique({
          where: {
            id_organizationId: {
              id: input.defaultStoragePolicyId,
              organizationId: context.organizationId,
            },
          },
        });
        if (!policy) {
          throw new NotFoundError("Default storage policy not found in organization");
        }
      }

      const saved = await tx.bucket.update({
        where: { id_organizationId: { id: bucket.id, organizationId: context.organizationId } },
        data: {
          ...(input.defaultStoragePolicyId !== undefined
            ? { defaultStoragePolicyId: input.defaultStoragePolicyId }
            : {}),
        },
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "bucket.updated",
        targetType: "bucket",
        targetId: bucket.id,
        metadata: { defaultStoragePolicyId: saved.defaultStoragePolicyId },
      });

      return saved;
    });

    return toSanitizedBucket(updated);
  }

  async deleteBucket(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
  ): Promise<void> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.BUCKET_DELETE,
    );

    await runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "buckets",
        Prisma.sql`SELECT id FROM buckets WHERE id = ${validBucketId} AND organization_id = ${context.organizationId} FOR UPDATE`,
      );

      const bucket = await tx.bucket.findUnique({
        where: { id_organizationId: { id: validBucketId, organizationId: context.organizationId } },
      });
      if (!bucket || bucket.status !== "ACTIVE") {
        throw new NotFoundError("Bucket not found");
      }

      const activeObject = await tx.storageObject.findFirst({
        where: { bucketId: bucket.id, organizationId: context.organizationId, status: "ACTIVE" },
      });
      if (activeObject) {
        throw new ConflictError("BucketNotEmpty: bucket still contains active objects");
      }

      const activeUpload = await tx.uploadOperation.findFirst({
        where: {
          bucketId: bucket.id,
          organizationId: context.organizationId,
          status: { in: ["INITIATED", "RESERVED", "UPLOADING", "PROVIDER_STORED", "COMMITTING"] },
        },
      });
      if (activeUpload) {
        throw new ConflictError("BucketBusy: bucket has active upload operations in progress");
      }

      try {
        await tx.bucket.delete({
          where: { id_organizationId: { id: bucket.id, organizationId: context.organizationId } },
        });
      } catch (error) {
        if (isPrismaRecordNotFound(error)) {
          throw new NotFoundError("Bucket not found");
        }
        throw error;
      }

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "bucket.deleted",
        targetType: "bucket",
        targetId: bucket.id,
        metadata: { name: bucket.name },
      });
    });
  }

  // ── Objects ─────────────────────────────────────────────────────────────────

  async listObjects(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    rawQuery?: unknown,
  ): Promise<SanitizedStorageObject[]> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const query = validateInput(listObjectsQuerySchema, rawQuery ?? {});
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_READ,
    );

    const bucket = await this.prisma.bucket.findFirst({
      where: { id: validBucketId, organizationId: context.organizationId, status: "ACTIVE" },
    });
    if (!bucket) {
      throw new NotFoundError("Bucket not found");
    }

    const objects = await this.prisma.storageObject.findMany({
      where: {
        bucketId: bucket.id,
        organizationId: context.organizationId,
        status: "ACTIVE",
        ...(query.prefix || query.cursor
          ? {
              AND: [
                ...(query.prefix ? [{ key: { startsWith: query.prefix } }] : []),
                ...(query.cursor ? [{ key: { gt: query.cursor } }] : []),
              ],
            }
          : {}),
      },
      take: query.limit,
      orderBy: { key: "asc" },
    });

    return objects.map((obj) => toSanitizedObject(obj));
  }

  async listObjectsPage(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    rawQuery?: unknown,
  ): Promise<ListObjectsPageResult> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const query = validateInput(listObjectsQuerySchema, rawQuery ?? {});
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_READ,
    );

    const bucket = await this.prisma.bucket.findFirst({
      where: { id: validBucketId, organizationId: context.organizationId, status: "ACTIVE" },
    });
    if (!bucket) {
      throw new NotFoundError("Bucket not found");
    }

    const rows = await this.prisma.storageObject.findMany({
      where: {
        bucketId: bucket.id,
        organizationId: context.organizationId,
        status: "ACTIVE",
        ...(query.prefix || query.cursor
          ? {
              AND: [
                ...(query.prefix ? [{ key: { startsWith: query.prefix } }] : []),
                ...(query.cursor ? [{ key: { gt: query.cursor } }] : []),
              ],
            }
          : {}),
      },
      take: query.limit + 1,
      orderBy: { key: "asc" },
    });

    const isTruncated = rows.length > query.limit;
    const sliced = isTruncated ? rows.slice(0, query.limit) : rows;
    const last = sliced[sliced.length - 1];

    return {
      objects: sliced.map((obj) => toSanitizedObject(obj)),
      isTruncated,
      nextCursor: isTruncated && last ? last.key : null,
    };
  }

  async getObject(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    rawKey: string,
  ): Promise<SanitizedStorageObject> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const validKey = validateInput(objectKeySchema, rawKey);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_READ,
    );

    const obj = await this.prisma.storageObject.findUnique({
      where: { bucketId_key: { bucketId: validBucketId, key: validKey } },
      include: {
        segments: {
          where: { isCurrent: true },
          orderBy: { segmentIndex: "asc" },
        },
      },
    });

    if (!obj || obj.organizationId !== context.organizationId || obj.status !== "ACTIVE") {
      throw new NotFoundError("Object not found");
    }

    return toSanitizedObject(obj, obj.segments);
  }

  async deleteObject(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    rawKey: string,
    now = new Date(),
  ): Promise<SanitizedStorageObject> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const validKey = validateInput(objectKeySchema, rawKey);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_DELETE,
    );

    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "buckets",
        Prisma.sql`SELECT id FROM buckets WHERE id = ${validBucketId} AND organization_id = ${context.organizationId} FOR UPDATE`,
      );
      await lockRow(
        tx,
        "objects",
        Prisma.sql`SELECT id FROM objects WHERE bucket_id = ${validBucketId} AND key = ${validKey} FOR UPDATE`,
      );

      const obj = await tx.storageObject.findUnique({
        where: { bucketId_key: { bucketId: validBucketId, key: validKey } },
        include: {
          segments: {
            where: { isCurrent: true },
            orderBy: { segmentIndex: "asc" },
            include: { providerConnection: true },
          },
        },
      });

      if (!obj || obj.organizationId !== context.organizationId || obj.status !== "ACTIVE") {
        throw new NotFoundError("Object not found");
      }

      const deleted = await tx.storageObject.update({
        where: { id_organizationId: { id: obj.id, organizationId: context.organizationId } },
        data: { status: "DELETED" },
      });

      await tx.objectSegment.updateMany({
        where: { objectId: obj.id, isCurrent: true },
        data: { status: "ORPHANED", isCurrent: false, supersededAt: now },
      });

      await this.metering?.recordObjectDeletionInTx(tx, {
        organizationId: context.organizationId,
        bucketId: validBucketId,
        deletionId: `${obj.id}:${obj.currentVersion.toString()}`,
        deletedObjectBytes: obj.sizeBytes,
        deletedSegments: obj.segments.map((seg) => ({
          providerConnectionId: seg.providerConnectionId,
          providerType: seg.providerConnection.providerType,
          sizeBytes: seg.sizeBytes,
        })),
        occurredAt: now,
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "object.deleted",
        targetType: "storage_object",
        targetId: obj.id,
        metadata: {
          bucketId: validBucketId,
          key: obj.key,
          version: obj.currentVersion.toString(),
        },
      });

      return toSanitizedObject(deleted);
    });
  }

  // ── Upload Operations & Explicit State Machine ──────────────────────────────

  async getUploadOperation(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    uploadOperationId: string,
  ): Promise<SanitizedUploadOperation> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const validUploadId = validateInput(uuidSchema, uploadOperationId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_READ,
    );

    const op = await this.prisma.uploadOperation.findUnique({
      where: {
        id_organizationId: { id: validUploadId, organizationId: context.organizationId },
      },
      include: {
        segments: { orderBy: { segmentIndex: "asc" } },
        storageReservations: { orderBy: { createdAt: "asc" } },
      },
    });
    if (!op || op.bucketId !== validBucketId) {
      throw new NotFoundError("Upload operation not found");
    }

    return toSanitizedUpload(op);
  }

  /**
   * Step 1: INITIATED
   */
  async initiateUpload(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    rawInput: unknown,
    now = new Date(),
  ): Promise<{ upload: SanitizedUploadOperation; replayed: boolean }> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const input = validateInput(initiateUploadInputSchema, rawInput);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_WRITE,
    );

    return runInTransaction(this.prisma, async (tx) => {
      let idempotencyRecordId: string | null = null;
      if (input.idempotencyKey) {
        const claim = await claimIdempotentOperation(tx, {
          organizationId: context.organizationId,
          operationType: "upload.initiate",
          scopeKey: validBucketId,
          idempotencyKey: input.idempotencyKey,
          requestHash: computeCanonicalRequestHash({
            bucketId: validBucketId,
            key: input.key,
            expectedBytes: input.expectedBytes,
            contentType: input.contentType,
            metadata: input.metadata,
            storagePolicyId: input.storagePolicyId ?? null,
            expectedVersion: input.expectedVersion ?? null,
            ifNoneMatch: input.ifNoneMatch,
          }),
          now,
        });
        if (claim.replay) {
          const cached = claim.record.responseBody as { upload?: SanitizedUploadOperation } | null;
          if (cached?.upload) {
            return { upload: cached.upload, replayed: true };
          }
          if (claim.record.uploadOperationId) {
            const existing = await tx.uploadOperation.findUnique({
              where: { id: claim.record.uploadOperationId },
            });
            if (existing) {
              return { upload: toSanitizedUpload(existing), replayed: true };
            }
          }
        }
        idempotencyRecordId = claim.record.id;
      }

      const bucket = await tx.bucket.findFirst({
        where: { id: validBucketId, organizationId: context.organizationId, status: "ACTIVE" },
      });
      if (!bucket) {
        throw new NotFoundError("Bucket not found");
      }

      if (input.storagePolicyId) {
        const policy = await tx.storagePolicy.findUnique({
          where: {
            id_organizationId: {
              id: input.storagePolicyId,
              organizationId: context.organizationId,
            },
          },
        });
        if (!policy) {
          throw new NotFoundError("Storage policy not found in organization");
        }
      }

      const op = await tx.uploadOperation.create({
        data: {
          organizationId: context.organizationId,
          bucketId: bucket.id,
          key: input.key,
          storagePolicyId: input.storagePolicyId ?? bucket.defaultStoragePolicyId ?? null,
          expectedBytes: input.expectedBytes,
          contentType: input.contentType,
          metadata: input.metadata,
          expectedVersion: input.expectedVersion ?? null,
          ifNoneMatch: input.ifNoneMatch,
          status: "INITIATED",
          idempotencyKey: input.idempotencyKey ?? null,
          createdById: actor.userId,
        },
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "upload.initiated",
        targetType: "upload_operation",
        targetId: op.id,
        metadata: {
          bucketId: bucket.id,
          key: op.key,
          expectedBytes: op.expectedBytes.toString(),
          ifNoneMatch: op.ifNoneMatch,
          expectedVersion: op.expectedVersion?.toString() ?? null,
        },
      });

      const sanitized = toSanitizedUpload(op);
      if (idempotencyRecordId) {
        await finalizeIdempotentOperation(tx, idempotencyRecordId, {
          status: "COMPLETED",
          statusCode: 201,
          responseBody: { upload: sanitized },
          uploadOperationId: op.id,
        });
      }

      return { upload: sanitized, replayed: false };
    });
  }

  /**
   * Step 2: INITIATED -> RESERVED (transactional placement + PostgreSQL FOR UPDATE capacity lock)
   */
  async reserveUploadPlacement(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    uploadOperationId: string,
    rawInput?: unknown,
    now = new Date(),
  ): Promise<ReserveUploadResult> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const validUploadId = validateInput(uuidSchema, uploadOperationId);
    const input = validateInput(reserveUploadInputSchema, rawInput ?? {});
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_WRITE,
    );

    return runInTransaction(this.prisma, async (tx) => {
      let idempotencyRecordId: string | null = null;
      if (input.idempotencyKey) {
        const claim = await claimIdempotentOperation(tx, {
          organizationId: context.organizationId,
          operationType: "upload.reserve",
          scopeKey: validUploadId,
          idempotencyKey: input.idempotencyKey,
          requestHash: computeCanonicalRequestHash({
            uploadOperationId: validUploadId,
            storagePolicyId: input.storagePolicyId ?? null,
            ttlSeconds: input.ttlSeconds,
            allowStaleQuota: input.allowStaleQuota ?? null,
          }),
          now,
        });
        if (claim.replay && claim.record.responseBody) {
          return {
            ...(claim.record.responseBody as unknown as ReserveUploadResult),
            replayed: true,
          };
        }
        idempotencyRecordId = claim.record.id;
      }

      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${validUploadId} AND organization_id = ${context.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: { id: validUploadId, organizationId: context.organizationId },
        },
      });
      if (!op || op.bucketId !== validBucketId) {
        throw new NotFoundError("Upload operation not found");
      }

      assertValidUploadTransition(op.status, "RESERVED");

      const bucket = await tx.bucket.findUnique({
        where: { id_organizationId: { id: validBucketId, organizationId: context.organizationId } },
      });
      if (!bucket || bucket.status !== "ACTIVE") {
        throw new NotFoundError("Bucket not found");
      }

      await this.policyService.prepareAndLockPolicyInTx(tx, {
        organizationId: context.organizationId,
        projectId: bucket.projectId,
        explicitPolicyId: input.storagePolicyId ?? op.storagePolicyId ?? null,
        bucketDefaultPolicyId: bucket.defaultStoragePolicyId,
      });

      await this.metering?.enforceAndReserveUploadQuotaInTx(tx, {
        organizationId: context.organizationId,
        requiredBytes: op.expectedBytes,
        now,
      });

      const placement: PlacementReservationResult = await this.policyService.selectAndReserveInTx(
        tx,
        {
          organizationId: context.organizationId,
          bucketId: bucket.id,
          projectId: bucket.projectId,
          uploadOperationId: op.id,
          explicitPolicyId: input.storagePolicyId ?? op.storagePolicyId ?? null,
          bucketDefaultPolicyId: bucket.defaultStoragePolicyId,
          requiredBytes: op.expectedBytes,
          ttlSeconds: input.ttlSeconds,
          allowStaleQuotaOverride: input.allowStaleQuota,
          now,
        },
      );

      const updatedOp = await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: context.organizationId } },
        data: {
          status: "RESERVED",
          storagePolicyId: placement.policy.id,
        },
        include: {
          segments: { orderBy: { segmentIndex: "asc" } },
          storageReservations: { orderBy: { createdAt: "asc" } },
        },
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "upload.reserved",
        targetType: "upload_operation",
        targetId: op.id,
        metadata: {
          bucketId: bucket.id,
          key: op.key,
          storagePolicyId: placement.policy.id,
          reservationId: placement.reservation.id,
          providerConnectionId: placement.selectedConnection.id,
          reservedBytes: placement.reservation.reservedBytes.toString(),
        },
      });

      const result: ReserveUploadResult = {
        upload: toSanitizedUpload(updatedOp),
        reservation: toSanitizedReservation(placement.reservation),
        segment: toSanitizedSegment(placement.segment),
        selectedConnection: placement.selectedConnection,
        usedFallback: placement.usedFallback,
        usedStaleQuota: placement.usedStaleQuota,
        quotaConfidenceAtPlacement: placement.quotaConfidenceAtPlacement,
        isCapacityGuaranteed: false,
        disclaimer: placement.disclaimer,
      };

      if (idempotencyRecordId) {
        await finalizeIdempotentOperation(tx, idempotencyRecordId, {
          status: "COMPLETED",
          statusCode: 200,
          responseBody: result,
          uploadOperationId: op.id,
        });
      }

      return result;
    });
  }

  /**
   * Convenience transactional flow combining INITIATED -> RESERVED atomically.
   */
  async initiateAndReserveUpload(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    rawInput: unknown,
    now = new Date(),
  ): Promise<ReserveUploadResult> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const input = validateInput(initiateUploadInputSchema, rawInput);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_WRITE,
    );

    return runInTransaction(this.prisma, async (tx) => {
      let idempotencyRecordId: string | null = null;
      if (input.idempotencyKey) {
        const claim = await claimIdempotentOperation(tx, {
          organizationId: context.organizationId,
          operationType: "upload.initiate_and_reserve",
          scopeKey: validBucketId,
          idempotencyKey: input.idempotencyKey,
          requestHash: computeCanonicalRequestHash({
            bucketId: validBucketId,
            key: input.key,
            expectedBytes: input.expectedBytes,
            contentType: input.contentType,
            metadata: input.metadata,
            storagePolicyId: input.storagePolicyId ?? null,
            expectedVersion: input.expectedVersion ?? null,
            ifNoneMatch: input.ifNoneMatch,
          }),
          now,
        });
        if (claim.replay && claim.record.responseBody) {
          return {
            ...(claim.record.responseBody as unknown as ReserveUploadResult),
            replayed: true,
          };
        }
        idempotencyRecordId = claim.record.id;
      }

      const bucket = await tx.bucket.findFirst({
        where: { id: validBucketId, organizationId: context.organizationId, status: "ACTIVE" },
      });
      if (!bucket) {
        throw new NotFoundError("Bucket not found");
      }

      // Acquire FOR UPDATE locks on the policy graph BEFORE inserting upload_operations
      // so concurrent requests never hit FK FOR KEY SHARE -> FOR UPDATE lock-upgrade deadlocks.
      const resolvedPolicyId = await this.policyService.prepareAndLockPolicyInTx(tx, {
        organizationId: context.organizationId,
        projectId: bucket.projectId,
        explicitPolicyId: input.storagePolicyId ?? null,
        bucketDefaultPolicyId: bucket.defaultStoragePolicyId,
      });

      const op = await tx.uploadOperation.create({
        data: {
          organizationId: context.organizationId,
          bucketId: bucket.id,
          key: input.key,
          storagePolicyId: resolvedPolicyId,
          expectedBytes: input.expectedBytes,
          contentType: input.contentType,
          metadata: input.metadata,
          expectedVersion: input.expectedVersion ?? null,
          ifNoneMatch: input.ifNoneMatch,
          status: "INITIATED",
          idempotencyKey: input.idempotencyKey ?? null,
          createdById: actor.userId,
        },
      });

      await this.metering?.enforceAndReserveUploadQuotaInTx(tx, {
        organizationId: context.organizationId,
        requiredBytes: op.expectedBytes,
        now,
      });

      const placement = await this.policyService.selectAndReserveInTx(tx, {
        organizationId: context.organizationId,
        bucketId: bucket.id,
        projectId: bucket.projectId,
        uploadOperationId: op.id,
        explicitPolicyId: resolvedPolicyId,
        bucketDefaultPolicyId: bucket.defaultStoragePolicyId,
        requiredBytes: op.expectedBytes,
        ttlSeconds: 900,
        now,
      });

      const reservedOp = await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: context.organizationId } },
        data: {
          status: "RESERVED",
          storagePolicyId: placement.policy.id,
        },
        include: {
          segments: { orderBy: { segmentIndex: "asc" } },
          storageReservations: { orderBy: { createdAt: "asc" } },
        },
      });

      const result: ReserveUploadResult = {
        upload: toSanitizedUpload(reservedOp),
        reservation: toSanitizedReservation(placement.reservation),
        segment: toSanitizedSegment(placement.segment),
        selectedConnection: placement.selectedConnection,
        usedFallback: placement.usedFallback,
        usedStaleQuota: placement.usedStaleQuota,
        quotaConfidenceAtPlacement: placement.quotaConfidenceAtPlacement,
        isCapacityGuaranteed: false,
        disclaimer: placement.disclaimer,
      };

      if (idempotencyRecordId) {
        await finalizeIdempotentOperation(tx, idempotencyRecordId, {
          status: "COMPLETED",
          statusCode: 201,
          responseBody: result,
          uploadOperationId: op.id,
        });
      }

      return result;
    });
  }

  /**
   * Step 3: RESERVED -> UPLOADING
   */
  async markUploadUploading(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    uploadOperationId: string,
  ): Promise<SanitizedUploadOperation> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const validUploadId = validateInput(uuidSchema, uploadOperationId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_WRITE,
    );

    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${validUploadId} AND organization_id = ${context.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: { id: validUploadId, organizationId: context.organizationId },
        },
      });
      if (!op || op.bucketId !== validBucketId) {
        throw new NotFoundError("Upload operation not found");
      }

      assertValidUploadTransition(op.status, "UPLOADING");

      const updated = await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: context.organizationId } },
        data: { status: "UPLOADING" },
        include: {
          segments: { orderBy: { segmentIndex: "asc" } },
          storageReservations: { orderBy: { createdAt: "asc" } },
        },
      });
      return toSanitizedUpload(updated);
    });
  }

  /**
   * Step 4: UPLOADING -> PROVIDER_STORED
   */
  async markProviderStored(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    uploadOperationId: string,
    rawInput: unknown,
  ): Promise<SanitizedUploadOperation> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const validUploadId = validateInput(uuidSchema, uploadOperationId);
    const input = validateInput(markProviderStoredInputSchema, rawInput);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_WRITE,
    );

    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${validUploadId} AND organization_id = ${context.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: { id: validUploadId, organizationId: context.organizationId },
        },
        include: { segments: { orderBy: { segmentIndex: "asc" } } },
      });
      if (!op || op.bucketId !== validBucketId) {
        throw new NotFoundError("Upload operation not found");
      }

      assertValidUploadTransition(op.status, "PROVIDER_STORED");

      const reports = input.segments ?? [
        {
          segmentIndex: 0,
          remoteObjectKey: input.remoteObjectKey,
          remoteFileId: input.remoteFileId,
          remoteEtag: input.remoteEtag,
          checksumSha256: input.checksumSha256,
          sizeBytes: input.actualBytes,
        },
      ];

      let totalActualBytes = 0n;
      for (const report of reports) {
        const seg = op.segments.find((s) => s.segmentIndex === report.segmentIndex);
        if (!seg) {
          throw new NotFoundError(
            `Object segment with index ${report.segmentIndex} not found for upload operation`,
          );
        }
        const segBytes = report.sizeBytes ?? seg.sizeBytes;
        totalActualBytes += segBytes;

        await tx.objectSegment.update({
          where: { id: seg.id },
          data: {
            status: "UPLOADED",
            sizeBytes: segBytes,
            ...(report.remoteObjectKey !== undefined
              ? { remoteObjectKey: report.remoteObjectKey }
              : {}),
            ...(report.remoteFileId !== undefined ? { remoteFileId: report.remoteFileId } : {}),
            ...(report.remoteEtag !== undefined ? { remoteEtag: report.remoteEtag } : {}),
            ...(report.checksumSha256 !== undefined
              ? { checksumSha256: report.checksumSha256 }
              : {}),
          },
        });
      }

      const updated = await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: context.organizationId } },
        data: {
          status: "PROVIDER_STORED",
          actualBytes: input.actualBytes ?? totalActualBytes,
        },
        include: {
          segments: { orderBy: { segmentIndex: "asc" } },
          storageReservations: { orderBy: { createdAt: "asc" } },
        },
      });
      return toSanitizedUpload(updated);
    });
  }

  /**
   * Step 5a (optional explicit transition): PROVIDER_STORED -> COMMITTING
   */
  async markCommitting(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    uploadOperationId: string,
  ): Promise<SanitizedUploadOperation> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const validUploadId = validateInput(uuidSchema, uploadOperationId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_WRITE,
    );

    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${validUploadId} AND organization_id = ${context.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: { id: validUploadId, organizationId: context.organizationId },
        },
      });
      if (!op || op.bucketId !== validBucketId) {
        throw new NotFoundError("Upload operation not found");
      }

      assertValidUploadTransition(op.status, "COMMITTING");

      const updated = await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: context.organizationId } },
        data: { status: "COMMITTING" },
        include: {
          segments: { orderBy: { segmentIndex: "asc" } },
          storageReservations: { orderBy: { createdAt: "asc" } },
        },
      });
      return toSanitizedUpload(updated);
    });
  }

  /**
   * Step 5b: PROVIDER_STORED | COMMITTING -> COMMITTING -> COMPLETED
   * Atomically commits object version & segments under PostgreSQL FOR UPDATE locks
   * (protecting unique (bucketId, key) and safe overwrite semantics).
   */
  async commitUpload(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    uploadOperationId: string,
    rawInput?: unknown,
    now = new Date(),
  ): Promise<CommitUploadResult> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const validUploadId = validateInput(uuidSchema, uploadOperationId);
    const input = validateInput(commitUploadInputSchema, rawInput ?? {});
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_WRITE,
    );

    const outcome = await runInTransaction(this.prisma, async (tx) => {
      let idempotencyRecordId: string | null = null;
      if (input.idempotencyKey) {
        const claim = await claimIdempotentOperation(tx, {
          organizationId: context.organizationId,
          operationType: "upload.commit",
          scopeKey: validUploadId,
          idempotencyKey: input.idempotencyKey,
          requestHash: computeCanonicalRequestHash({
            uploadOperationId: validUploadId,
            actualBytes: input.actualBytes ?? null,
            etag: input.etag ?? null,
            checksumSha256: input.checksumSha256 ?? null,
          }),
          now,
        });
        if (claim.replay && claim.record.responseBody) {
          return {
            kind: "ok" as const,
            result: {
              ...(claim.record.responseBody as unknown as CommitUploadResult),
              replayed: true,
            },
          };
        }
        idempotencyRecordId = claim.record.id;
      }

      // Lock Bucket first to serialize brand-new (bucketId, key) inserts & overwrites consistently,
      // then lock UploadOperation and StorageObject.
      await lockRow(
        tx,
        "buckets",
        Prisma.sql`SELECT id FROM buckets WHERE id = ${validBucketId} AND organization_id = ${context.organizationId} FOR UPDATE`,
      );
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${validUploadId} AND organization_id = ${context.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: { id: validUploadId, organizationId: context.organizationId },
        },
        include: {
          segments: {
            orderBy: { segmentIndex: "asc" },
            include: { providerConnection: true },
          },
          storageReservations: { orderBy: { id: "asc" } },
        },
      });
      if (!op || op.bucketId !== validBucketId) {
        throw new NotFoundError("Upload operation not found");
      }

      if (op.status === "PROVIDER_STORED") {
        assertValidUploadTransition("PROVIDER_STORED", "COMMITTING");
        await tx.uploadOperation.update({
          where: { id_organizationId: { id: op.id, organizationId: context.organizationId } },
          data: { status: "COMMITTING" },
        });
      } else {
        assertValidUploadTransition(op.status, "COMPLETED");
      }

      await lockRow(
        tx,
        "objects",
        Prisma.sql`SELECT id FROM objects WHERE bucket_id = ${validBucketId} AND key = ${op.key} FOR UPDATE`,
      );

      const existingObj = await tx.storageObject.findUnique({
        where: { bucketId_key: { bucketId: validBucketId, key: op.key } },
      });
      const activeExisting = existingObj && existingObj.status === "ACTIVE" ? existingObj : null;

      // Verify overwrite preconditions; if violated, persist RECONCILIATION_REQUIRED in DB!
      let preconditionError: ObjectPreconditionFailedError | null = null;
      if (op.ifNoneMatch && activeExisting !== null) {
        preconditionError = new ObjectPreconditionFailedError(
          "PRECONDITION_IF_NONE_MATCH",
          `Object '${op.key}' already exists and If-None-Match precondition failed`,
          op.id,
        );
      } else if (
        op.expectedVersion !== null &&
        (activeExisting === null || activeExisting.currentVersion !== op.expectedVersion)
      ) {
        preconditionError = new ObjectPreconditionFailedError(
          "PRECONDITION_VERSION_MISMATCH",
          `Expected object version ${op.expectedVersion.toString()} does not match current state`,
          op.id,
        );
      }

      if (preconditionError) {
        await tx.uploadOperation.update({
          where: { id_organizationId: { id: op.id, organizationId: context.organizationId } },
          data: {
            status: "RECONCILIATION_REQUIRED",
            failureCode: preconditionError.code,
            failureMessage: preconditionError.message,
          },
        });
        await tx.objectSegment.updateMany({
          where: { uploadOperationId: op.id },
          data: { status: "ORPHANED", isCurrent: false },
        });
        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "upload.reconciliation_required",
          targetType: "upload_operation",
          targetId: op.id,
          metadata: {
            bucketId: validBucketId,
            key: op.key,
            code: preconditionError.code,
          },
        });
        if (idempotencyRecordId) {
          await finalizeIdempotentOperation(tx, idempotencyRecordId, {
            status: "FAILED",
            statusCode: 412,
            responseBody: {
              error: preconditionError.code,
              message: preconditionError.message,
              uploadOperationId: op.id,
            },
            uploadOperationId: op.id,
          });
        }
        return { kind: "precondition_failed" as const, error: preconditionError };
      }

      const nextVersion = existingObj ? existingObj.currentVersion + 1n : 1n;
      const committedBytes = input.actualBytes ?? op.actualBytes ?? op.expectedBytes;
      const replacedObjectBytes = activeExisting ? activeExisting.sizeBytes : 0n;
      const supersededSegments =
        this.metering && activeExisting
          ? await tx.objectSegment.findMany({
              where: { objectId: activeExisting.id, isCurrent: true },
              include: { providerConnection: true },
            })
          : [];

      if (existingObj) {
        await tx.objectSegment.updateMany({
          where: { objectId: existingObj.id, isCurrent: true },
          data: {
            status: "SUPERSEDED",
            isCurrent: false,
            supersededAt: now,
          },
        });
      }

      const firstSegment = op.segments[0];
      const derivedEtag = input.etag ?? firstSegment?.remoteEtag ?? null;
      const derivedSha = input.checksumSha256 ?? firstSegment?.checksumSha256 ?? null;

      const committedObj = existingObj
        ? await tx.storageObject.update({
            where: {
              id_organizationId: { id: existingObj.id, organizationId: context.organizationId },
            },
            data: {
              currentVersion: nextVersion,
              sizeBytes: committedBytes,
              contentType: op.contentType,
              etag: derivedEtag,
              checksumSha256: derivedSha,
              metadata: op.metadata ?? {},
              status: "ACTIVE",
              latestUploadOperationId: op.id,
            },
          })
        : await tx.storageObject.create({
            data: {
              organizationId: context.organizationId,
              bucketId: validBucketId,
              key: op.key,
              currentVersion: nextVersion,
              sizeBytes: committedBytes,
              contentType: op.contentType,
              etag: derivedEtag,
              checksumSha256: derivedSha,
              metadata: op.metadata ?? {},
              status: "ACTIVE",
              latestUploadOperationId: op.id,
              createdById: actor.userId,
            },
          });

      await tx.objectSegment.updateMany({
        where: { uploadOperationId: op.id },
        data: {
          objectId: committedObj.id,
          version: nextVersion,
          isCurrent: true,
          status: "COMMITTED",
        },
      });

      // Transition ACTIVE storage reservations -> COMMITTED and update connection accounting
      const connIds = [
        ...new Set(op.storageReservations.map((r) => r.providerConnectionId)),
      ].sort();
      for (const connId of connIds) {
        await lockRow(
          tx,
          "storage_provider_connections",
          Prisma.sql`SELECT id FROM storage_provider_connections WHERE id = ${connId} AND organization_id = ${context.organizationId} FOR UPDATE`,
        );
      }

      const reservedBytesToRelease = op.storageReservations
        .filter((r) => r.status === "ACTIVE")
        .reduce((sum, r) => sum + r.reservedBytes, 0n);

      for (const resv of op.storageReservations) {
        if (resv.status !== "ACTIVE") {
          continue;
        }
        const claimed = await tx.storageReservation.updateMany({
          where: { id: resv.id, status: "ACTIVE" },
          data: { status: "COMMITTED", committedAt: now },
        });
        if (claimed.count > 0) {
          const conn = await this.connectionRepo.findById(
            tx,
            context.organizationId,
            resv.providerConnectionId,
          );
          if (conn) {
            const resvSegments = op.segments.filter((s) => s.storageReservationId === resv.id);
            const resvActualBytes =
              resvSegments.length > 0
                ? resvSegments.reduce((sum, s) => sum + s.sizeBytes, 0n)
                : committedBytes;
            const nextReserved =
              conn.reservedBytes > resv.reservedBytes
                ? conn.reservedBytes - resv.reservedBytes
                : 0n;
            const updateData: Prisma.StorageProviderConnectionUncheckedUpdateInput = {
              reservedBytes: nextReserved,
            };
            if (conn.providerType === "GOOGLE_DRIVE" && conn.quotaAvailableBytes !== null) {
              const nextAvail =
                conn.quotaAvailableBytes > resvActualBytes
                  ? conn.quotaAvailableBytes - resvActualBytes
                  : 0n;
              updateData.quotaAvailableBytes = nextAvail;
              updateData.quotaUsedBytes = (conn.quotaUsedBytes ?? 0n) + resvActualBytes;
            }
            await this.connectionRepo.update(tx, context.organizationId, conn.id, updateData);
          }
        }
      }

      await this.metering?.commitStorageUploadInTx(tx, {
        organizationId: context.organizationId,
        bucketId: validBucketId,
        uploadOperationId: op.id,
        operation: "ControlPlaneCommitUpload",
        actualBytes: committedBytes,
        replacedObjectBytes,
        reservedBytesToRelease,
        committedSegments: op.segments.map((seg) => ({
          providerConnectionId: seg.providerConnectionId,
          providerType: seg.providerConnection.providerType,
          sizeBytes: seg.sizeBytes > 0n ? seg.sizeBytes : committedBytes,
        })),
        supersededSegments: supersededSegments.map((seg) => ({
          providerConnectionId: seg.providerConnectionId,
          providerType: seg.providerConnection.providerType,
          sizeBytes: seg.sizeBytes,
        })),
        occurredAt: now,
      });

      const finalUpload = await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: context.organizationId } },
        data: {
          status: "COMPLETED",
          actualBytes: committedBytes,
          targetVersion: nextVersion,
          completedAt: now,
        },
        include: {
          segments: { orderBy: { segmentIndex: "asc" } },
          storageReservations: { orderBy: { createdAt: "asc" } },
        },
      });

      const currentSegments = await tx.objectSegment.findMany({
        where: { objectId: committedObj.id, isCurrent: true },
        orderBy: { segmentIndex: "asc" },
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: existingObj ? "object.overwritten" : "object.committed",
        targetType: "storage_object",
        targetId: committedObj.id,
        metadata: {
          bucketId: validBucketId,
          key: committedObj.key,
          version: nextVersion.toString(),
          uploadOperationId: op.id,
          sizeBytes: committedBytes.toString(),
        },
      });

      const result: CommitUploadResult = {
        upload: toSanitizedUpload(finalUpload),
        object: toSanitizedObject(committedObj, currentSegments),
      };

      if (idempotencyRecordId) {
        await finalizeIdempotentOperation(tx, idempotencyRecordId, {
          status: "COMPLETED",
          statusCode: 200,
          responseBody: result,
          uploadOperationId: op.id,
        });
      }

      return { kind: "ok" as const, result };
    });

    if (outcome.kind === "precondition_failed") {
      throw outcome.error;
    }
    return outcome.result;
  }

  /**
   * Explicitly rolls back or marks failure on an upload operation.
   * Never mutates an existing committed StorageObject.
   * Transitions to RECONCILIATION_REQUIRED if remote provider writes occurred without confirmed cleanup.
   */
  async failOrRollbackUpload(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    uploadOperationId: string,
    rawInput?: unknown,
    now = new Date(),
  ): Promise<SanitizedUploadOperation> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const validUploadId = validateInput(uuidSchema, uploadOperationId);
    const input = validateInput(rollbackUploadInputSchema, rawInput ?? {});
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_WRITE,
    );

    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${validUploadId} AND organization_id = ${context.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: { id: validUploadId, organizationId: context.organizationId },
        },
        include: {
          storageReservations: { orderBy: { id: "asc" } },
        },
      });
      if (!op || op.bucketId !== validBucketId) {
        throw new NotFoundError("Upload operation not found");
      }

      const needsReconciliation =
        !input.remoteCleanedUp &&
        (op.status === "PROVIDER_STORED" ||
          op.status === "COMMITTING" ||
          (op.status === "UPLOADING" && input.remoteWriteOccurred));

      const targetStatus: UploadOperationStatus = needsReconciliation
        ? "RECONCILIATION_REQUIRED"
        : "FAILED";
      assertValidUploadTransition(op.status, targetStatus);

      await tx.objectSegment.updateMany({
        where: { uploadOperationId: op.id },
        data: {
          status: needsReconciliation ? "ORPHANED" : "FAILED",
          isCurrent: false,
        },
      });

      // Release ACTIVE reservations cleanly when moving to FAILED (or keep until reconciliation cleans remote state)
      if (!needsReconciliation) {
        await this.releaseReservationsInTx(tx, context.organizationId, op.storageReservations, now);
      }

      const updated = await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: context.organizationId } },
        data: {
          status: targetStatus,
          failureCode: input.reasonCode,
          failureMessage: input.reasonMessage,
        },
        include: {
          segments: { orderBy: { segmentIndex: "asc" } },
          storageReservations: { orderBy: { createdAt: "asc" } },
        },
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: needsReconciliation ? "upload.reconciliation_required" : "upload.failed",
        targetType: "upload_operation",
        targetId: op.id,
        metadata: {
          bucketId: validBucketId,
          key: op.key,
          fromStatus: op.status,
          toStatus: targetStatus,
          reasonCode: input.reasonCode,
        },
      });

      return toSanitizedUpload(updated);
    });
  }

  /**
   * Resolves a RECONCILIATION_REQUIRED upload once an operator or worker confirms
   * remote cleanup (transition -> FAILED + release reservation) or completes commit.
   */
  async resolveReconciliation(
    actor: AuthenticatedActor,
    organizationId: string,
    bucketId: string,
    uploadOperationId: string,
    rawInput: unknown,
    now = new Date(),
  ): Promise<{ upload: SanitizedUploadOperation; object?: SanitizedStorageObject | undefined }> {
    const validBucketId = validateInput(uuidSchema, bucketId);
    const validUploadId = validateInput(uuidSchema, uploadOperationId);
    const input = validateInput(resolveReconciliationInputSchema, rawInput);

    if (input.resolution === "COMPLETE_COMMIT") {
      const committed = await this.commitUpload(
        actor,
        organizationId,
        validBucketId,
        validUploadId,
        {
          ...(input.actualBytes !== undefined ? { actualBytes: input.actualBytes } : {}),
          ...(input.etag !== undefined ? { etag: input.etag } : {}),
          ...(input.checksumSha256 !== undefined ? { checksumSha256: input.checksumSha256 } : {}),
        },
        now,
      );
      return { upload: committed.upload, object: committed.object };
    }

    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.OBJECT_WRITE,
    );

    const upload = await runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${validUploadId} AND organization_id = ${context.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: { id: validUploadId, organizationId: context.organizationId },
        },
        include: { storageReservations: { orderBy: { id: "asc" } } },
      });
      if (!op || op.bucketId !== validBucketId) {
        throw new NotFoundError("Upload operation not found");
      }
      if (op.status !== "RECONCILIATION_REQUIRED") {
        throw new InvalidUploadStateTransitionError(op.status, "FAILED");
      }

      await this.releaseReservationsInTx(tx, context.organizationId, op.storageReservations, now);

      await tx.objectSegment.updateMany({
        where: { uploadOperationId: op.id },
        data: { status: "FAILED", isCurrent: false },
      });

      const updated = await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: context.organizationId } },
        data: {
          status: "FAILED",
          failureCode: "RECONCILED_CLEANUP_CONFIRMED",
          failureMessage: input.reasonMessage ?? op.failureMessage ?? "Remote upload cleaned up",
        },
        include: {
          segments: { orderBy: { segmentIndex: "asc" } },
          storageReservations: { orderBy: { createdAt: "asc" } },
        },
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "upload.reconciled",
        targetType: "upload_operation",
        targetId: op.id,
        metadata: { resolution: input.resolution },
      });

      return toSanitizedUpload(updated);
    });

    return { upload };
  }

  private async releaseReservationsInTx(
    tx: DbClient,
    organizationId: string,
    reservations: StorageReservation[],
    now: Date,
    targetStatus: "RELEASED" | "EXPIRED" = "RELEASED",
  ): Promise<void> {
    const connIds = [...new Set(reservations.map((r) => r.providerConnectionId))].sort();
    for (const connId of connIds) {
      await lockRow(
        tx,
        "storage_provider_connections",
        Prisma.sql`SELECT id FROM storage_provider_connections WHERE id = ${connId} AND organization_id = ${organizationId} FOR UPDATE`,
      );
    }

    let releasedTotal = 0n;
    for (const resv of reservations) {
      if (resv.status !== "ACTIVE") {
        continue;
      }
      const claimed = await tx.storageReservation.updateMany({
        where: { id: resv.id, status: "ACTIVE" },
        data: { status: targetStatus, releasedAt: now },
      });
      if (claimed.count > 0) {
        releasedTotal += resv.reservedBytes;
        const conn = await this.connectionRepo.findById(
          tx,
          organizationId,
          resv.providerConnectionId,
        );
        if (conn) {
          const nextReserved =
            conn.reservedBytes > resv.reservedBytes ? conn.reservedBytes - resv.reservedBytes : 0n;
          await this.connectionRepo.update(tx, organizationId, conn.id, {
            reservedBytes: nextReserved,
          });
        }
      }
    }

    if (releasedTotal > 0n) {
      await this.metering?.adjustReservationBytesInTx(tx, organizationId, -releasedTotal, now);
    }
  }

  /**
   * Reclaims expired ACTIVE StorageReservations and transitions their stalled uploads cleanly.
   */
  async reclaimExpiredStorageReservations(
    now = new Date(),
    limit = 100,
  ): Promise<{ reclaimedCount: number }> {
    const expired = await this.prisma.storageReservation.findMany({
      where: {
        status: "ACTIVE",
        expiresAt: { lte: now },
      },
      take: limit,
      orderBy: { expiresAt: "asc" },
    });

    let reclaimedCount = 0;
    for (const item of expired) {
      const reclaimed = await runInTransaction(this.prisma, async (tx) => {
        await lockRow(
          tx,
          "upload_operations",
          Prisma.sql`SELECT id FROM upload_operations WHERE id = ${item.uploadOperationId} AND organization_id = ${item.organizationId} FOR UPDATE`,
        );
        await lockRow(
          tx,
          "storage_provider_connections",
          Prisma.sql`SELECT id FROM storage_provider_connections WHERE id = ${item.providerConnectionId} AND organization_id = ${item.organizationId} FOR UPDATE`,
        );

        const claimed = await tx.storageReservation.updateMany({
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

        await this.metering?.adjustReservationBytesInTx(
          tx,
          item.organizationId,
          -item.reservedBytes,
          now,
        );

        const upload = await tx.uploadOperation.findUnique({
          where: { id: item.uploadOperationId },
        });
        if (upload) {
          if (upload.status === "RESERVED") {
            await tx.uploadOperation.update({
              where: { id: upload.id },
              data: {
                status: "FAILED",
                failureCode: "RESERVATION_EXPIRED",
                failureMessage: "Storage reservation expired before upload started",
              },
            });
            await tx.objectSegment.updateMany({
              where: { uploadOperationId: upload.id },
              data: { status: "FAILED" },
            });
          } else if (
            upload.status === "UPLOADING" ||
            upload.status === "PROVIDER_STORED" ||
            upload.status === "COMMITTING"
          ) {
            await tx.uploadOperation.update({
              where: { id: upload.id },
              data: {
                status: "RECONCILIATION_REQUIRED",
                failureCode: "RESERVATION_EXPIRED_IN_FLIGHT",
                failureMessage:
                  "Storage reservation expired while upload had potentially written to remote provider",
              },
            });
            await tx.objectSegment.updateMany({
              where: { uploadOperationId: upload.id },
              data: { status: "ORPHANED" },
            });
          }
        }
        return true;
      });

      if (reclaimed) {
        reclaimedCount += 1;
      }
    }

    return { reclaimedCount };
  }
}

export type { StorageProviderConnection };
