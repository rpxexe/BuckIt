import { createHash, randomUUID } from "node:crypto";
import {
  Prisma,
  type BucketVersioningStatus,
  type BuckItPrismaClient,
  type MultipartUploadPart,
  type ObjectSegment,
  type ObjectVersion,
  type StorageObject,
  type StorageProviderConnection,
  type StorageReservation,
  type UploadOperation,
  type UploadOperationStatus,
} from "@buckit/db";
import {
  AuditEventRepository,
  NotFoundError,
  runInTransaction,
  validateInput,
  type DbClient,
} from "@buckit/identity";
import { ProviderConnectionRepository } from "@buckit/providers";
import type { UsageMeteringService } from "@buckit/metering";
import { MultipartUploadError, ObjectPreconditionFailedError, PlacementError } from "./errors.js";
import type { StoragePolicyService } from "./placement-service.js";
import { objectKeySchema } from "./schemas.js";

function normalizeEtagHex(raw: string): string {
  return raw
    .trim()
    .replace(/^"+|"+$/g, "")
    .toLowerCase();
}

function computeMultipartEtagFromParts(partHexMd5s: readonly string[]): string {
  const concat = Buffer.concat(partHexMd5s.map((hex) => Buffer.from(normalizeEtagHex(hex), "hex")));
  return `${createHash("md5").update(concat).digest("hex")}-${partHexMd5s.length}`;
}

function computeCompositeSha256FromParts(partHexSha256s: readonly string[]): string {
  const concat = Buffer.concat(
    partHexSha256s.map((hex) => Buffer.from(hex.trim().toLowerCase(), "hex")),
  );
  return `${createHash("sha256").update(concat).digest("hex")}-${partHexSha256s.length}`;
}

function verifyContiguousUploadedSegments(
  segments: readonly ObjectSegment[],
  expectedTotalBytes: bigint,
  contextLabel = "object",
): void {
  if (segments.length === 0) {
    throw new PlacementError(
      "SEGMENT_VERIFICATION_FAILED",
      `Cannot commit ${contextLabel} without at least one verified segment`,
    );
  }
  let expectedOffset = 0n;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg.segmentIndex !== i) {
      throw new PlacementError(
        "SEGMENT_VERIFICATION_FAILED",
        `Segment manifest gap detected at index ${i}`,
      );
    }
    if (seg.status !== "UPLOADED") {
      throw new PlacementError(
        "SEGMENT_VERIFICATION_FAILED",
        `Segment ${i} is in unverified state ${seg.status}`,
      );
    }
    if (!seg.remoteFileId && !seg.remoteObjectKey) {
      throw new PlacementError(
        "SEGMENT_VERIFICATION_FAILED",
        `Segment ${i} lacks remote provider location`,
      );
    }
    if (seg.byteOffset !== expectedOffset) {
      throw new PlacementError(
        "SEGMENT_VERIFICATION_FAILED",
        `Segment ${i} byteOffset ${seg.byteOffset.toString()} does not match expected ${expectedOffset.toString()}`,
      );
    }
    expectedOffset += seg.sizeBytes;
  }
  if (expectedOffset !== expectedTotalBytes) {
    throw new PlacementError(
      "SEGMENT_VERIFICATION_FAILED",
      `Verified segment byte sum ${expectedOffset.toString()} does not match stream total ${expectedTotalBytes.toString()}`,
    );
  }
}

async function lockRow(tx: DbClient, _table: string, sql: Prisma.Sql): Promise<void> {
  await tx.$executeRaw(sql);
}

export interface StreamingUploadInitiationResult {
  upload: UploadOperation;
  segment: ObjectSegment;
  reservation: StorageReservation;
  connectionRow: StorageProviderConnection;
  storagePolicyId: string;
}

export interface StreamingSegmentReservationResult {
  segment: ObjectSegment;
  reservation: StorageReservation;
  connectionRow: StorageProviderConnection;
}

export interface ObjectSegmentWithConnection extends ObjectSegment {
  providerConnection: StorageProviderConnection;
}

function hasObjectVersionDelegate(tx: DbClient | BuckItPrismaClient): boolean {
  const delegate = (tx as { objectVersion?: unknown }).objectVersion;
  return typeof delegate === "object" && delegate !== null;
}

function asTagsRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

export interface ObjectManifestForRead {
  object: StorageObject;
  segments: ObjectSegmentWithConnection[];
  versionId?: string | null | undefined;
  isDeleteMarker?: boolean | undefined;
  tags: Record<string, string>;
}

export interface ObjectDeleteResult {
  deleted: boolean;
  isDeleteMarker: boolean;
  versionId: string | null;
  segments: ObjectSegmentWithConnection[];
}

export interface ObjectVersionListResult {
  versions: ObjectVersion[];
  isTruncated: boolean;
}

export interface MultipartUploadInitiationResult {
  upload: UploadOperation;
  storagePolicyId: string;
}

export interface MultipartPartAttemptInitiationResult {
  upload: UploadOperation;
  part: MultipartUploadPart;
  segment: ObjectSegment;
  reservation: StorageReservation;
  connectionRow: StorageProviderConnection;
  storagePolicyId: string;
}

export interface MultipartPartCommitResult {
  part: MultipartUploadPart;
  supersededSegments: ObjectSegmentWithConnection[];
}

export interface MultipartPartsPageResult {
  upload: UploadOperation;
  parts: MultipartUploadPart[];
  isTruncated: boolean;
  nextPartNumberMarker?: number | undefined;
}

export interface MultipartUploadCompletionResult {
  object: StorageObject;
  segments: ObjectSegment[];
  cleanupSegments: ObjectSegmentWithConnection[];
  versionId: string | null;
}

export interface MultipartUploadAbortResult {
  upload: UploadOperation;
  cleanupSegments: ObjectSegmentWithConnection[];
}

export class ObjectDataPlaneService {
  private readonly prisma: BuckItPrismaClient;
  private readonly policyService: StoragePolicyService;
  private readonly connectionRepo: ProviderConnectionRepository;
  private readonly auditRepo: AuditEventRepository;
  private readonly metering: UsageMeteringService | undefined;

  constructor(deps: {
    prisma: BuckItPrismaClient;
    policyService: StoragePolicyService;
    connectionRepo?: ProviderConnectionRepository | undefined;
    auditRepo?: AuditEventRepository | undefined;
    metering?: UsageMeteringService | undefined;
  }) {
    this.prisma = deps.prisma;
    this.policyService = deps.policyService;
    this.connectionRepo = deps.connectionRepo ?? new ProviderConnectionRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
    this.metering = deps.metering;
  }

  async initiateStreamingUpload(
    params: {
      organizationId: string;
      bucketId: string;
      key: string;
      initialReserveBytes: bigint;
      expectedBytes?: bigint | undefined;
      contentType: string;
      metadata: Record<string, string>;
      storagePolicyId?: string | null | undefined;
      ifNoneMatch?: boolean | undefined;
      accessKeyId: string;
      requestId?: string | undefined;
    },
    now = new Date(),
  ): Promise<StreamingUploadInitiationResult> {
    const validKey = validateInput(objectKeySchema, params.key);

    return runInTransaction(this.prisma, async (tx) => {
      const bucket = await tx.bucket.findUnique({
        where: {
          id_organizationId: { id: params.bucketId, organizationId: params.organizationId },
        },
      });
      if (!bucket || bucket.status !== "ACTIVE") {
        throw new NotFoundError("Bucket not found");
      }

      if (params.ifNoneMatch) {
        const existing = await tx.storageObject.findUnique({
          where: { bucketId_key: { bucketId: bucket.id, key: validKey } },
        });
        if (existing && existing.status === "ACTIVE") {
          throw new ObjectPreconditionFailedError(
            "PRECONDITION_IF_NONE_MATCH",
            `Object '${validKey}' already exists and If-None-Match precondition failed`,
            "precheck",
          );
        }
      }

      const resolvedPolicyId = await this.policyService.prepareAndLockPolicyInTx(tx, {
        organizationId: params.organizationId,
        projectId: bucket.projectId,
        explicitPolicyId: params.storagePolicyId ?? null,
        bucketDefaultPolicyId: bucket.defaultStoragePolicyId,
      });

      const op = await tx.uploadOperation.create({
        data: {
          organizationId: params.organizationId,
          bucketId: bucket.id,
          key: validKey,
          storagePolicyId: resolvedPolicyId,
          expectedBytes: params.expectedBytes ?? params.initialReserveBytes,
          contentType: params.contentType,
          metadata: params.metadata,
          ifNoneMatch: params.ifNoneMatch ?? false,
          status: "UPLOADING",
        },
      });

      await this.metering?.enforceAndReserveUploadQuotaInTx(tx, {
        organizationId: params.organizationId,
        requiredBytes: params.initialReserveBytes,
        quotaCheckBytes: params.expectedBytes ?? params.initialReserveBytes,
        now,
      });

      const placement = await this.policyService.selectAndReserveInTx(tx, {
        organizationId: params.organizationId,
        bucketId: bucket.id,
        projectId: bucket.projectId,
        uploadOperationId: op.id,
        explicitPolicyId: resolvedPolicyId,
        bucketDefaultPolicyId: bucket.defaultStoragePolicyId,
        requiredBytes: params.initialReserveBytes,
        ttlSeconds: 900,
        segmentIndex: 0,
        byteOffset: 0n,
        now,
      });

      await this.auditRepo.record(tx, {
        organizationId: params.organizationId,
        requestId: params.requestId ?? null,
        action: "upload.initiated",
        targetType: "upload_operation",
        targetId: op.id,
        metadata: {
          via: "s3-gateway",
          accessKeyId: params.accessKeyId,
          bucketId: bucket.id,
          key: validKey,
          providerConnectionId: placement.connectionRow.id,
        },
      });

      return {
        upload: op,
        segment: placement.segment,
        reservation: placement.reservation,
        connectionRow: placement.connectionRow,
        storagePolicyId: resolvedPolicyId,
      };
    });
  }

  private async reserveAdditionalSegmentInternal(
    params: {
      organizationId: string;
      bucketId: string;
      projectId: string;
      uploadOperationId: string;
      storagePolicyId: string;
      segmentIndex: number;
      byteOffset: bigint;
      requiredBytes: bigint;
      multipartUploadPartId?: string | undefined;
      partNumber?: number | undefined;
    },
    now = new Date(),
  ): Promise<StreamingSegmentReservationResult> {
    return runInTransaction(this.prisma, async (tx) => {
      await this.policyService.prepareAndLockPolicyInTx(tx, {
        organizationId: params.organizationId,
        projectId: params.projectId,
        explicitPolicyId: params.storagePolicyId,
        bucketDefaultPolicyId: null,
      });

      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${params.uploadOperationId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: {
            id: params.uploadOperationId,
            organizationId: params.organizationId,
          },
        },
      });
      if (!op || op.bucketId !== params.bucketId || op.status !== "UPLOADING") {
        throw new NotFoundError("Active upload operation not found");
      }

      await this.metering?.enforceAndReserveUploadQuotaInTx(tx, {
        organizationId: params.organizationId,
        requiredBytes: params.requiredBytes,
        now,
      });

      const placement = await this.policyService.selectAndReserveInTx(tx, {
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        projectId: params.projectId,
        uploadOperationId: op.id,
        explicitPolicyId: params.storagePolicyId,
        bucketDefaultPolicyId: null,
        requiredBytes: params.requiredBytes,
        ttlSeconds: 900,
        segmentIndex: params.segmentIndex,
        byteOffset: params.byteOffset,
        multipartUploadPartId: params.multipartUploadPartId,
        partNumber: params.partNumber,
        providerTypeFilter: "GOOGLE_DRIVE",
        now,
      });

      return {
        segment: placement.segment,
        reservation: placement.reservation,
        connectionRow: placement.connectionRow,
      };
    });
  }

  async reserveAdditionalSegment(
    params: {
      organizationId: string;
      bucketId: string;
      projectId: string;
      uploadOperationId: string;
      storagePolicyId: string;
      segmentIndex: number;
      byteOffset: bigint;
      requiredBytes: bigint;
    },
    now = new Date(),
  ): Promise<StreamingSegmentReservationResult> {
    return this.reserveAdditionalSegmentInternal(params, now);
  }

  async reserveAdditionalPartSegment(
    params: {
      organizationId: string;
      bucketId: string;
      projectId: string;
      uploadOperationId: string;
      multipartUploadPartId: string;
      partNumber: number;
      storagePolicyId: string;
      segmentIndex: number;
      byteOffset: bigint;
      requiredBytes: bigint;
    },
    now = new Date(),
  ): Promise<StreamingSegmentReservationResult> {
    return this.reserveAdditionalSegmentInternal(params, now);
  }

  private async releaseReservationsInTx(
    tx: DbClient,
    organizationId: string,
    reservations: readonly StorageReservation[],
    targetStatus: "RELEASED" | "EXPIRED",
    now: Date,
  ): Promise<void> {
    const active = reservations.filter((r) => r.status === "ACTIVE");
    if (active.length === 0) return;

    const connIds = [...new Set(active.map((r) => r.providerConnectionId))].sort();
    for (const connId of connIds) {
      await lockRow(
        tx,
        "storage_provider_connections",
        Prisma.sql`SELECT id FROM storage_provider_connections WHERE id = ${connId} AND organization_id = ${organizationId} FOR UPDATE`,
      );
    }

    let releasedTotal = 0n;
    for (const resv of active) {
      const released = await tx.storageReservation.updateMany({
        where: { id: resv.id, status: "ACTIVE" },
        data: { status: targetStatus, releasedAt: now },
      });
      if (released.count > 0) {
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

  private async commitReservationsInTx(
    tx: DbClient,
    organizationId: string,
    reservations: readonly StorageReservation[],
    committedSegments: readonly ObjectSegment[],
    now: Date,
  ): Promise<void> {
    const connIds = [...new Set(reservations.map((r) => r.providerConnectionId))].sort();
    for (const connId of connIds) {
      await lockRow(
        tx,
        "storage_provider_connections",
        Prisma.sql`SELECT id FROM storage_provider_connections WHERE id = ${connId} AND organization_id = ${organizationId} FOR UPDATE`,
      );
    }

    for (const resv of reservations) {
      if (resv.status !== "ACTIVE") {
        continue;
      }
      const claimed = await tx.storageReservation.updateMany({
        where: { id: resv.id, status: "ACTIVE" },
        data: { status: "COMMITTED", committedAt: now },
      });
      if (claimed.count > 0) {
        const resvSegments = committedSegments.filter((s) => s.storageReservationId === resv.id);
        const resvActualBytes = resvSegments.reduce((sum, s) => sum + s.sizeBytes, 0n);
        const conn = await this.connectionRepo.findById(
          tx,
          organizationId,
          resv.providerConnectionId,
        );
        if (conn) {
          const nextReserved =
            conn.reservedBytes > resv.reservedBytes ? conn.reservedBytes - resv.reservedBytes : 0n;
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
          await this.connectionRepo.update(tx, organizationId, conn.id, updateData);
        }
      }
    }
  }

  async recordVerifiedSegmentUpload(params: {
    organizationId: string;
    uploadOperationId: string;
    segmentId: string;
    reservationId: string;
    providerConnectionId: string;
    actualBytes: bigint;
    remoteFileId?: string | undefined;
    remoteObjectKey?: string | undefined;
    remoteEtag?: string | undefined;
    checksumSha256: string;
  }): Promise<ObjectSegment> {
    if (!params.remoteFileId && !params.remoteObjectKey) {
      throw new PlacementError(
        "SEGMENT_VERIFICATION_FAILED",
        "Segment upload did not produce a remote file ID or object key",
      );
    }

    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${params.uploadOperationId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );

      const resv = await tx.storageReservation.findUnique({
        where: {
          id_organizationId: {
            id: params.reservationId,
            organizationId: params.organizationId,
          },
        },
      });

      if (resv && resv.status === "ACTIVE" && resv.reservedBytes !== params.actualBytes) {
        await lockRow(
          tx,
          "storage_provider_connections",
          Prisma.sql`SELECT id FROM storage_provider_connections WHERE id = ${params.providerConnectionId} AND organization_id = ${params.organizationId} FOR UPDATE`,
        );
        const conn = await this.connectionRepo.findById(
          tx,
          params.organizationId,
          params.providerConnectionId,
        );
        const delta = params.actualBytes - resv.reservedBytes;
        if (conn) {
          const nextReserved = conn.reservedBytes + delta > 0n ? conn.reservedBytes + delta : 0n;
          await this.connectionRepo.update(tx, params.organizationId, conn.id, {
            reservedBytes: nextReserved,
          });
        }
        await tx.storageReservation.update({
          where: { id: resv.id },
          data: { reservedBytes: params.actualBytes },
        });
        if (delta !== 0n) {
          await this.metering?.adjustReservationBytesInTx(tx, params.organizationId, delta);
        }
      }

      return tx.objectSegment.update({
        where: { id: params.segmentId },
        data: {
          status: "UPLOADED",
          sizeBytes: params.actualBytes,
          checksumSha256: params.checksumSha256,
          ...(params.remoteFileId !== undefined ? { remoteFileId: params.remoteFileId } : {}),
          ...(params.remoteObjectKey !== undefined
            ? { remoteObjectKey: params.remoteObjectKey }
            : {}),
          ...(params.remoteEtag !== undefined ? { remoteEtag: params.remoteEtag } : {}),
        },
      });
    });
  }

  private async prepareVersioningForCommitInTx(
    tx: DbClient,
    params: {
      organizationId: string;
      bucketId: string;
      bucketVersioningStatus: BucketVersioningStatus;
      existingObj: StorageObject | null;
      activeExisting: StorageObject | null;
      nextVersion: bigint;
    },
    now: Date,
  ): Promise<{
    s3VersionId: string | null;
    replacedObjectBytes: bigint;
    supersededSegments: ObjectSegmentWithConnection[];
    cleanupSegments: ObjectSegmentWithConnection[];
  }> {
    const {
      organizationId,
      bucketId,
      bucketVersioningStatus,
      existingObj,
      activeExisting,
      nextVersion,
    } = params;

    if (bucketVersioningStatus === "DISABLED" || !hasObjectVersionDelegate(tx)) {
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
      return {
        s3VersionId: null,
        replacedObjectBytes: activeExisting ? activeExisting.sizeBytes : 0n,
        supersededSegments,
        cleanupSegments: [],
      };
    }

    if (existingObj) {
      const existingVersionCount = await tx.objectVersion.count({
        where: { objectId: existingObj.id },
      });
      if (existingVersionCount === 0) {
        await tx.objectVersion.create({
          data: {
            organizationId,
            bucketId,
            objectId: existingObj.id,
            key: existingObj.key,
            versionNumber: existingObj.currentVersion,
            s3VersionId: "null",
            isDeleteMarker: existingObj.status === "DELETED",
            isLatest: false,
            sizeBytes: existingObj.sizeBytes,
            contentType: existingObj.contentType,
            etag: existingObj.etag,
            checksumSha256: existingObj.checksumSha256,
            metadata: (existingObj.metadata ?? {}),
            tags: (existingObj.tags ?? {}),
            uploadOperationId: existingObj.latestUploadOperationId,
            createdAt: existingObj.createdAt,
          },
        });
      }

      await tx.objectVersion.updateMany({
        where: { objectId: existingObj.id, isLatest: true },
        data: { isLatest: false },
      });
      await tx.objectSegment.updateMany({
        where: { objectId: existingObj.id, isCurrent: true },
        data: { isCurrent: false },
      });
    }

    if (bucketVersioningStatus === "ENABLED") {
      return {
        s3VersionId: randomUUID(),
        replacedObjectBytes: 0n,
        supersededSegments: [],
        cleanupSegments: [],
      };
    }

    let replacedNullBytes = 0n;
    let replacedNullSegments: ObjectSegmentWithConnection[] = [];
    if (existingObj) {
      const existingNull = await tx.objectVersion.findUnique({
        where: {
          bucketId_key_s3VersionId: {
            bucketId,
            key: existingObj.key,
            s3VersionId: "null",
          },
        },
      });
      if (existingNull) {
        if (!existingNull.isDeleteMarker) {
          replacedNullBytes = existingNull.sizeBytes;
          replacedNullSegments = await tx.objectSegment.findMany({
            where: {
              objectId: existingObj.id,
              version: existingNull.versionNumber,
              status: "COMMITTED",
            },
            include: { providerConnection: true },
          });
          if (replacedNullSegments.length > 0) {
            await tx.objectSegment.updateMany({
              where: { id: { in: replacedNullSegments.map((s) => s.id) } },
              data: { status: "SUPERSEDED", isCurrent: false, supersededAt: now },
            });
          }
        }
        await tx.objectVersion.delete({ where: { id: existingNull.id } });
      }
    }

    void nextVersion;
    return {
      s3VersionId: "null",
      replacedObjectBytes: replacedNullBytes,
      supersededSegments: replacedNullSegments,
      cleanupSegments: replacedNullSegments,
    };
  }

  async verifyAndCommitStreamingUpload(
    params: {
      organizationId: string;
      bucketId: string;
      uploadOperationId: string;
      actualTotalBytes: bigint;
      etag: string;
      checksumSha256: string;
      tags?: Record<string, string> | undefined;
      accessKeyId: string;
      requestId?: string | undefined;
    },
    now = new Date(),
  ): Promise<{
    object: StorageObject;
    segments: ObjectSegment[];
    versionId: string | null;
    cleanupSegments: ObjectSegmentWithConnection[];
  }> {
    const outcome = await runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "buckets",
        Prisma.sql`SELECT id FROM buckets WHERE id = ${params.bucketId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${params.uploadOperationId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );

      const bucket = await tx.bucket.findUnique({
        where: {
          id_organizationId: { id: params.bucketId, organizationId: params.organizationId },
        },
      });
      if (!bucket || bucket.status !== "ACTIVE") {
        throw new NotFoundError("Bucket not found");
      }

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: {
            id: params.uploadOperationId,
            organizationId: params.organizationId,
          },
        },
        include: {
          segments: {
            orderBy: { segmentIndex: "asc" },
            include: { providerConnection: true },
          },
          storageReservations: { orderBy: { id: "asc" } },
        },
      });
      if (!op || op.bucketId !== params.bucketId) {
        throw new NotFoundError("Upload operation not found");
      }
      if (op.status !== "UPLOADING" && op.status !== "PROVIDER_STORED") {
        throw new PlacementError(
          "INVALID_UPLOAD_STATE",
          `Cannot commit upload operation in state ${op.status}`,
        );
      }

      // Verify complete, contiguous, provider-stored segment manifest before committing object metadata
      verifyContiguousUploadedSegments(op.segments, params.actualTotalBytes, "object");

      await lockRow(
        tx,
        "objects",
        Prisma.sql`SELECT id FROM objects WHERE bucket_id = ${params.bucketId} AND key = ${op.key} FOR UPDATE`,
      );

      const existingObj = await tx.storageObject.findUnique({
        where: { bucketId_key: { bucketId: params.bucketId, key: op.key } },
      });
      const activeExisting = existingObj && existingObj.status === "ACTIVE" ? existingObj : null;

      if (op.ifNoneMatch && activeExisting !== null) {
        const preconditionError = new ObjectPreconditionFailedError(
          "PRECONDITION_IF_NONE_MATCH",
          `Object '${op.key}' already exists and If-None-Match precondition failed`,
          op.id,
        );
        await tx.uploadOperation.update({
          where: { id_organizationId: { id: op.id, organizationId: params.organizationId } },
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
        return { kind: "precondition_failed" as const, error: preconditionError };
      }

      const nextVersion = existingObj ? existingObj.currentVersion + 1n : 1n;
      const bucketVersioningStatus = bucket.versioningStatus ?? "DISABLED";
      const verPrep = await this.prepareVersioningForCommitInTx(
        tx,
        {
          organizationId: params.organizationId,
          bucketId: params.bucketId,
          bucketVersioningStatus,
          existingObj,
          activeExisting,
          nextVersion,
        },
        now,
      );

      const tagsJson = (params.tags ?? {}) as Prisma.InputJsonValue;

      const committedObj = existingObj
        ? await tx.storageObject.update({
            where: {
              id_organizationId: { id: existingObj.id, organizationId: params.organizationId },
            },
            data: {
              currentVersion: nextVersion,
              latestVersionId: verPrep.s3VersionId,
              sizeBytes: params.actualTotalBytes,
              contentType: op.contentType,
              etag: params.etag,
              checksumSha256: params.checksumSha256,
              metadata: op.metadata ?? {},
              tags: tagsJson,
              status: "ACTIVE",
              latestUploadOperationId: op.id,
            },
          })
        : await tx.storageObject.create({
            data: {
              organizationId: params.organizationId,
              bucketId: params.bucketId,
              key: op.key,
              currentVersion: nextVersion,
              latestVersionId: verPrep.s3VersionId,
              sizeBytes: params.actualTotalBytes,
              contentType: op.contentType,
              etag: params.etag,
              checksumSha256: params.checksumSha256,
              metadata: op.metadata ?? {},
              tags: tagsJson,
              status: "ACTIVE",
              latestUploadOperationId: op.id,
            },
          });

      if (verPrep.s3VersionId !== null && hasObjectVersionDelegate(tx)) {
        await tx.objectVersion.create({
          data: {
            organizationId: params.organizationId,
            bucketId: params.bucketId,
            objectId: committedObj.id,
            key: committedObj.key,
            versionNumber: nextVersion,
            s3VersionId: verPrep.s3VersionId,
            isDeleteMarker: false,
            isLatest: true,
            sizeBytes: params.actualTotalBytes,
            contentType: op.contentType,
            etag: params.etag,
            checksumSha256: params.checksumSha256,
            metadata: (op.metadata ?? {}),
            tags: tagsJson,
            uploadOperationId: op.id,
            createdAt: now,
          },
        });
      }

      await tx.objectSegment.updateMany({
        where: { uploadOperationId: op.id },
        data: {
          objectId: committedObj.id,
          version: nextVersion,
          isCurrent: true,
          status: "COMMITTED",
        },
      });

      const reservedBytesToRelease = op.storageReservations
        .filter((r) => r.status === "ACTIVE")
        .reduce((sum, r) => sum + r.reservedBytes, 0n);

      await this.commitReservationsInTx(
        tx,
        params.organizationId,
        op.storageReservations,
        op.segments,
        now,
      );

      await this.metering?.commitStorageUploadInTx(tx, {
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        uploadOperationId: op.id,
        operation: "PutObject",
        actualBytes: params.actualTotalBytes,
        replacedObjectBytes: verPrep.replacedObjectBytes,
        reservedBytesToRelease,
        committedSegments: op.segments.map((seg) => ({
          providerConnectionId: seg.providerConnectionId,
          providerType: seg.providerConnection.providerType,
          sizeBytes: seg.sizeBytes,
        })),
        supersededSegments: verPrep.supersededSegments.map((seg) => ({
          providerConnectionId: seg.providerConnectionId,
          providerType: seg.providerConnection.providerType,
          sizeBytes: seg.sizeBytes,
        })),
        occurredAt: now,
      });

      await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: params.organizationId } },
        data: {
          status: "COMPLETED",
          actualBytes: params.actualTotalBytes,
          targetVersion: nextVersion,
          completedAt: now,
        },
      });

      const committedSegments = await tx.objectSegment.findMany({
        where: { objectId: committedObj.id, isCurrent: true },
        orderBy: { segmentIndex: "asc" },
      });

      await this.auditRepo.record(tx, {
        organizationId: params.organizationId,
        requestId: params.requestId ?? null,
        action: existingObj ? "object.overwritten" : "object.committed",
        targetType: "storage_object",
        targetId: committedObj.id,
        metadata: {
          via: "s3-gateway",
          accessKeyId: params.accessKeyId,
          bucketId: params.bucketId,
          key: committedObj.key,
          version: nextVersion.toString(),
          versionId: verPrep.s3VersionId,
          segmentCount: committedSegments.length,
          sizeBytes: params.actualTotalBytes.toString(),
        },
      });

      return {
        kind: "ok" as const,
        object: committedObj,
        segments: committedSegments,
        versionId: verPrep.s3VersionId,
        cleanupSegments: verPrep.cleanupSegments,
      };
    });

    if (outcome.kind === "precondition_failed") {
      throw outcome.error;
    }

    return {
      object: outcome.object,
      segments: outcome.segments,
      versionId: outcome.versionId,
      cleanupSegments: outcome.cleanupSegments,
    };
  }

  async rollbackStreamingUpload(
    params: {
      organizationId: string;
      bucketId: string;
      uploadOperationId: string;
      failureCode: string;
      failureMessage: string;
      remoteCleanedUp: boolean;
      hadRemoteWrites: boolean;
      accessKeyId: string;
      requestId?: string | undefined;
    },
    now = new Date(),
  ): Promise<UploadOperation> {
    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${params.uploadOperationId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: {
            id: params.uploadOperationId,
            organizationId: params.organizationId,
          },
        },
        include: { storageReservations: { orderBy: { id: "asc" } } },
      });
      if (!op || op.bucketId !== params.bucketId) {
        throw new NotFoundError("Upload operation not found");
      }

      if (op.status === "COMPLETED" || op.status === "FAILED") {
        return op;
      }

      const needsReconciliation = params.hadRemoteWrites && !params.remoteCleanedUp;
      const targetStatus: UploadOperationStatus = needsReconciliation
        ? "RECONCILIATION_REQUIRED"
        : "FAILED";

      await tx.objectSegment.updateMany({
        where: { uploadOperationId: op.id },
        data: {
          status: needsReconciliation ? "ORPHANED" : "FAILED",
          isCurrent: false,
        },
      });

      if (!needsReconciliation) {
        await this.releaseReservationsInTx(
          tx,
          params.organizationId,
          op.storageReservations,
          "RELEASED",
          now,
        );
      }

      const updated = await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: params.organizationId } },
        data: {
          status: targetStatus,
          failureCode: params.failureCode,
          failureMessage: params.failureMessage,
        },
      });

      await this.auditRepo.record(tx, {
        organizationId: params.organizationId,
        requestId: params.requestId ?? null,
        action: needsReconciliation ? "upload.reconciliation_required" : "upload.failed",
        targetType: "upload_operation",
        targetId: op.id,
        metadata: {
          via: "s3-gateway",
          accessKeyId: params.accessKeyId,
          bucketId: params.bucketId,
          key: op.key,
          failureCode: params.failureCode,
          remoteCleanedUp: params.remoteCleanedUp,
        },
      });

      return updated;
    });
  }

  async getObjectManifestForRead(
    organizationId: string,
    bucketId: string,
    rawKey: string,
    versionId?: string,
  ): Promise<ObjectManifestForRead | null> {
    const validKey = validateInput(objectKeySchema, rawKey);

    if (versionId !== undefined && hasObjectVersionDelegate(this.prisma)) {
      const ver = await this.prisma.objectVersion.findUnique({
        where: {
          bucketId_key_s3VersionId: {
            bucketId,
            key: validKey,
            s3VersionId: versionId,
          },
        },
      });
      if (!ver || ver.organizationId !== organizationId) {
        return null;
      }
      const parentObj = await this.prisma.storageObject.findUnique({
        where: { id_organizationId: { id: ver.objectId, organizationId } },
      });
      if (!parentObj) {
        return null;
      }
      if (ver.isDeleteMarker) {
        return {
          object: {
            ...parentObj,
            currentVersion: ver.versionNumber,
            latestVersionId: ver.s3VersionId,
            sizeBytes: 0n,
            updatedAt: ver.createdAt,
          },
          segments: [],
          versionId: ver.s3VersionId,
          isDeleteMarker: true,
          tags: {},
        };
      }
      const segs = await this.prisma.objectSegment.findMany({
        where: {
          objectId: ver.objectId,
          version: ver.versionNumber,
          status: "COMMITTED",
        },
        orderBy: { segmentIndex: "asc" },
        include: { providerConnection: true },
      });
      return {
        object: {
          ...parentObj,
          currentVersion: ver.versionNumber,
          latestVersionId: ver.s3VersionId,
          sizeBytes: ver.sizeBytes,
          contentType: ver.contentType,
          etag: ver.etag,
          checksumSha256: ver.checksumSha256,
          metadata: ver.metadata,
          tags: ver.tags,
          updatedAt: ver.createdAt,
        },
        segments: segs,
        versionId: ver.s3VersionId,
        isDeleteMarker: false,
        tags: asTagsRecord(ver.tags),
      };
    }

    const obj = await this.prisma.storageObject.findUnique({
      where: { bucketId_key: { bucketId, key: validKey } },
      include: {
        segments: {
          where: { isCurrent: true, status: "COMMITTED" },
          orderBy: { segmentIndex: "asc" },
          include: {
            providerConnection: true,
          },
        },
      },
    });

    if (!obj || obj.organizationId !== organizationId || obj.status !== "ACTIVE") {
      return null;
    }

    return {
      object: obj,
      segments: obj.segments,
      versionId: obj.latestVersionId ?? null,
      isDeleteMarker: false,
      tags: asTagsRecord(obj.tags),
    };
  }

  async deleteObjectWithManifest(
    params: {
      organizationId: string;
      bucketId: string;
      key: string;
      versionId?: string | undefined;
      accessKeyId: string;
      requestId?: string | undefined;
    },
    now = new Date(),
  ): Promise<ObjectDeleteResult | null> {
    const validKey = validateInput(objectKeySchema, params.key);

    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "buckets",
        Prisma.sql`SELECT id FROM buckets WHERE id = ${params.bucketId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );
      await lockRow(
        tx,
        "objects",
        Prisma.sql`SELECT id FROM objects WHERE bucket_id = ${params.bucketId} AND key = ${validKey} FOR UPDATE`,
      );

      const bucket = await tx.bucket.findUnique({
        where: {
          id_organizationId: { id: params.bucketId, organizationId: params.organizationId },
        },
      });
      if (!bucket || bucket.status !== "ACTIVE") {
        return null;
      }

      const versioningStatus = bucket.versioningStatus ?? "DISABLED";
      const obj = await tx.storageObject.findUnique({
        where: { bucketId_key: { bucketId: params.bucketId, key: validKey } },
        include: {
          segments: {
            where: { isCurrent: true },
            orderBy: { segmentIndex: "asc" },
            include: { providerConnection: true },
          },
        },
      });

      if (params.versionId !== undefined && hasObjectVersionDelegate(tx)) {
        const targetVer = await tx.objectVersion.findUnique({
          where: {
            bucketId_key_s3VersionId: {
              bucketId: params.bucketId,
              key: validKey,
              s3VersionId: params.versionId,
            },
          },
        });
        if (!targetVer || targetVer.organizationId !== params.organizationId) {
          return {
            deleted: false,
            isDeleteMarker: false,
            versionId: params.versionId,
            segments: [],
          };
        }

        let removedSegments: ObjectSegmentWithConnection[] = [];
        if (!targetVer.isDeleteMarker) {
          removedSegments = await tx.objectSegment.findMany({
            where: {
              objectId: targetVer.objectId,
              version: targetVer.versionNumber,
              status: "COMMITTED",
            },
            orderBy: { segmentIndex: "asc" },
            include: { providerConnection: true },
          });
          if (removedSegments.length > 0) {
            await tx.objectSegment.updateMany({
              where: { id: { in: removedSegments.map((s) => s.id) } },
              data: { status: "ORPHANED", isCurrent: false, supersededAt: now },
            });
          }
          await this.metering?.recordObjectDeletionInTx(tx, {
            organizationId: params.organizationId,
            bucketId: params.bucketId,
            deletionId: `${targetVer.objectId}:${targetVer.versionNumber.toString()}`,
            deletedObjectBytes: targetVer.sizeBytes,
            deletedSegments: removedSegments.map((seg) => ({
              providerConnectionId: seg.providerConnectionId,
              providerType: seg.providerConnection.providerType,
              sizeBytes: seg.sizeBytes,
            })),
            occurredAt: now,
          });
        }

        await tx.objectVersion.delete({ where: { id: targetVer.id } });

        if (targetVer.isLatest && obj) {
          const nextLatest = await tx.objectVersion.findFirst({
            where: { objectId: obj.id },
            orderBy: { versionNumber: "desc" },
          });
          if (nextLatest) {
            await tx.objectVersion.update({
              where: { id: nextLatest.id },
              data: { isLatest: true },
            });
            if (!nextLatest.isDeleteMarker) {
              await tx.objectSegment.updateMany({
                where: {
                  objectId: obj.id,
                  version: nextLatest.versionNumber,
                  status: "COMMITTED",
                },
                data: { isCurrent: true },
              });
              await tx.storageObject.update({
                where: { id_organizationId: { id: obj.id, organizationId: params.organizationId } },
                data: {
                  status: "ACTIVE",
                  currentVersion: nextLatest.versionNumber,
                  latestVersionId: nextLatest.s3VersionId,
                  sizeBytes: nextLatest.sizeBytes,
                  contentType: nextLatest.contentType,
                  etag: nextLatest.etag,
                  checksumSha256: nextLatest.checksumSha256,
                  metadata: (nextLatest.metadata ?? {}),
                  tags: (nextLatest.tags ?? {}),
                  latestUploadOperationId: nextLatest.uploadOperationId,
                },
              });
            } else {
              await tx.storageObject.update({
                where: { id_organizationId: { id: obj.id, organizationId: params.organizationId } },
                data: {
                  status: "DELETED",
                  currentVersion: nextLatest.versionNumber,
                  latestVersionId: nextLatest.s3VersionId,
                },
              });
            }
          } else {
            await tx.storageObject.update({
              where: { id_organizationId: { id: obj.id, organizationId: params.organizationId } },
              data: { status: "DELETED", latestVersionId: null },
            });
          }
        }

        await this.auditRepo.record(tx, {
          organizationId: params.organizationId,
          requestId: params.requestId ?? null,
          action: "object.version_deleted",
          targetType: "storage_object",
          targetId: targetVer.objectId,
          metadata: {
            via: "s3-gateway",
            accessKeyId: params.accessKeyId,
            bucketId: params.bucketId,
            key: validKey,
            versionId: targetVer.s3VersionId,
            isDeleteMarker: targetVer.isDeleteMarker,
          },
        });

        return {
          deleted: true,
          isDeleteMarker: targetVer.isDeleteMarker,
          versionId: targetVer.s3VersionId,
          segments: removedSegments,
        };
      }

      if (versioningStatus !== "DISABLED" && hasObjectVersionDelegate(tx)) {
        const markerVersionId = versioningStatus === "ENABLED" ? randomUUID() : "null";
        let parentObj: StorageObject | null = obj;
        let nextVersionNum = parentObj ? parentObj.currentVersion + 1n : 1n;

        if (!parentObj) {
          parentObj = await tx.storageObject.create({
            data: {
              organizationId: params.organizationId,
              bucketId: params.bucketId,
              key: validKey,
              currentVersion: 1n,
              latestVersionId: markerVersionId,
              sizeBytes: 0n,
              contentType: "application/octet-stream",
              status: "DELETED",
            },
          });
          nextVersionNum = 1n;
        } else {
          const existingCount = await tx.objectVersion.count({ where: { objectId: parentObj.id } });
          if (existingCount === 0 && parentObj.status === "ACTIVE") {
            await tx.objectVersion.create({
              data: {
                organizationId: params.organizationId,
                bucketId: params.bucketId,
                objectId: parentObj.id,
                key: parentObj.key,
                versionNumber: parentObj.currentVersion,
                s3VersionId: "null",
                isDeleteMarker: false,
                isLatest: false,
                sizeBytes: parentObj.sizeBytes,
                contentType: parentObj.contentType,
                etag: parentObj.etag,
                checksumSha256: parentObj.checksumSha256,
                metadata: (parentObj.metadata ?? {}),
                tags: (parentObj.tags ?? {}),
                uploadOperationId: parentObj.latestUploadOperationId,
                createdAt: parentObj.createdAt,
              },
            });
          }

          await tx.objectVersion.updateMany({
            where: { objectId: parentObj.id, isLatest: true },
            data: { isLatest: false },
          });
          await tx.objectSegment.updateMany({
            where: { objectId: parentObj.id, isCurrent: true },
            data: { isCurrent: false },
          });
          await tx.storageObject.update({
            where: {
              id_organizationId: { id: parentObj.id, organizationId: params.organizationId },
            },
            data: {
              status: "DELETED",
              currentVersion: nextVersionNum,
              latestVersionId: markerVersionId,
            },
          });
        }

        const resolvedParentObj = parentObj;

        let replacedNullSegments: ObjectSegmentWithConnection[] = [];
        if (versioningStatus === "SUSPENDED") {
          const existingNull = await tx.objectVersion.findUnique({
            where: {
              bucketId_key_s3VersionId: {
                bucketId: params.bucketId,
                key: validKey,
                s3VersionId: "null",
              },
            },
          });
          if (existingNull) {
            if (!existingNull.isDeleteMarker) {
              replacedNullSegments = await tx.objectSegment.findMany({
                where: {
                  objectId: resolvedParentObj.id,
                  version: existingNull.versionNumber,
                  status: "COMMITTED",
                },
                include: { providerConnection: true },
              });
              if (replacedNullSegments.length > 0) {
                await tx.objectSegment.updateMany({
                  where: { id: { in: replacedNullSegments.map((s) => s.id) } },
                  data: { status: "ORPHANED", isCurrent: false, supersededAt: now },
                });
              }
              await this.metering?.recordObjectDeletionInTx(tx, {
                organizationId: params.organizationId,
                bucketId: params.bucketId,
                deletionId: `${resolvedParentObj.id}:${existingNull.versionNumber.toString()}`,
                deletedObjectBytes: existingNull.sizeBytes,
                deletedSegments: replacedNullSegments.map((seg) => ({
                  providerConnectionId: seg.providerConnectionId,
                  providerType: seg.providerConnection.providerType,
                  sizeBytes: seg.sizeBytes,
                })),
                occurredAt: now,
              });
            }
            await tx.objectVersion.delete({ where: { id: existingNull.id } });
          }
        }

        await tx.objectVersion.create({
          data: {
            organizationId: params.organizationId,
            bucketId: params.bucketId,
            objectId: resolvedParentObj.id,
            key: validKey,
            versionNumber: nextVersionNum,
            s3VersionId: markerVersionId,
            isDeleteMarker: true,
            isLatest: true,
            sizeBytes: 0n,
            createdAt: now,
          },
        });

        await this.auditRepo.record(tx, {
          organizationId: params.organizationId,
          requestId: params.requestId ?? null,
          action: "object.delete_marker_created",
          targetType: "storage_object",
          targetId: resolvedParentObj.id,
          metadata: {
            via: "s3-gateway",
            accessKeyId: params.accessKeyId,
            bucketId: params.bucketId,
            key: validKey,
            versionId: markerVersionId,
          },
        });

        return {
          deleted: true,
          isDeleteMarker: true,
          versionId: markerVersionId,
          segments: replacedNullSegments,
        };
      }

      if (!obj || obj.organizationId !== params.organizationId || obj.status !== "ACTIVE") {
        return null;
      }

      await tx.storageObject.update({
        where: { id_organizationId: { id: obj.id, organizationId: params.organizationId } },
        data: { status: "DELETED" },
      });

      await tx.objectSegment.updateMany({
        where: { objectId: obj.id, isCurrent: true },
        data: { status: "ORPHANED", isCurrent: false, supersededAt: now },
      });

      await this.metering?.recordObjectDeletionInTx(tx, {
        organizationId: params.organizationId,
        bucketId: params.bucketId,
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
        organizationId: params.organizationId,
        requestId: params.requestId ?? null,
        action: "object.deleted",
        targetType: "storage_object",
        targetId: obj.id,
        metadata: {
          via: "s3-gateway",
          accessKeyId: params.accessKeyId,
          bucketId: params.bucketId,
          key: obj.key,
          version: obj.currentVersion.toString(),
          segmentCount: obj.segments.length,
        },
      });

      return {
        deleted: true,
        isDeleteMarker: false,
        versionId: null,
        segments: obj.segments,
      };
    });
  }

  async getObjectTags(params: {
    organizationId: string;
    bucketId: string;
    key: string;
    versionId?: string | undefined;
  }): Promise<{ tags: Record<string, string>; versionId: string | null } | null> {
    const manifest = await this.getObjectManifestForRead(
      params.organizationId,
      params.bucketId,
      params.key,
      params.versionId,
    );
    if (!manifest) return null;
    if (manifest.isDeleteMarker) {
      return { tags: {}, versionId: manifest.versionId ?? null };
    }
    return {
      tags: manifest.tags,
      versionId: manifest.versionId ?? null,
    };
  }

  async putObjectTags(
    params: {
      organizationId: string;
      bucketId: string;
      key: string;
      versionId?: string | undefined;
      tags: Record<string, string>;
      accessKeyId: string;
      requestId?: string | undefined;
    },
    now = new Date(),
  ): Promise<{ versionId: string | null; isDeleteMarker?: boolean | undefined } | null> {
    const validKey = validateInput(objectKeySchema, params.key);

    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "objects",
        Prisma.sql`SELECT id FROM objects WHERE bucket_id = ${params.bucketId} AND key = ${validKey} FOR UPDATE`,
      );

      if (params.versionId !== undefined && hasObjectVersionDelegate(tx)) {
        const ver = await tx.objectVersion.findUnique({
          where: {
            bucketId_key_s3VersionId: {
              bucketId: params.bucketId,
              key: validKey,
              s3VersionId: params.versionId,
            },
          },
        });
        if (!ver || ver.organizationId !== params.organizationId) {
          return null;
        }
        if (ver.isDeleteMarker) {
          return { versionId: ver.s3VersionId, isDeleteMarker: true };
        }
        await tx.objectVersion.update({
          where: { id: ver.id },
          data: { tags: params.tags },
        });
        if (ver.isLatest) {
          await tx.storageObject.update({
            where: {
              id_organizationId: { id: ver.objectId, organizationId: params.organizationId },
            },
            data: { tags: params.tags },
          });
        }
        return { versionId: ver.s3VersionId };
      }

      const obj = await tx.storageObject.findUnique({
        where: { bucketId_key: { bucketId: params.bucketId, key: validKey } },
      });
      if (!obj || obj.organizationId !== params.organizationId || obj.status !== "ACTIVE") {
        return null;
      }

      await tx.storageObject.update({
        where: { id_organizationId: { id: obj.id, organizationId: params.organizationId } },
        data: { tags: params.tags },
      });

      if (hasObjectVersionDelegate(tx)) {
        await tx.objectVersion.updateMany({
          where: { objectId: obj.id, isLatest: true, isDeleteMarker: false },
          data: { tags: params.tags },
        });
      }

      await this.auditRepo.record(tx, {
        organizationId: params.organizationId,
        requestId: params.requestId ?? null,
        action: "object.tags_updated",
        targetType: "storage_object",
        targetId: obj.id,
        metadata: {
          via: "s3-gateway",
          accessKeyId: params.accessKeyId,
          bucketId: params.bucketId,
          key: validKey,
          tagCount: Object.keys(params.tags).length,
          updatedAt: now.toISOString(),
        },
      });

      return { versionId: obj.latestVersionId ?? null };
    });
  }

  async listObjectVersions(params: {
    organizationId: string;
    bucketId: string;
    prefix: string;
  }): Promise<ObjectVersion[]> {
    if (!hasObjectVersionDelegate(this.prisma)) {
      const objs = await this.prisma.storageObject.findMany({
        where: {
          bucketId: params.bucketId,
          organizationId: params.organizationId,
          status: "ACTIVE",
          ...(params.prefix ? { key: { startsWith: params.prefix } } : {}),
        },
        orderBy: { key: "asc" },
      });
      return objs.map((obj) => ({
        id: obj.id,
        organizationId: obj.organizationId,
        bucketId: obj.bucketId,
        objectId: obj.id,
        key: obj.key,
        versionNumber: obj.currentVersion,
        s3VersionId: obj.latestVersionId ?? "null",
        isDeleteMarker: false,
        isLatest: true,
        sizeBytes: obj.sizeBytes,
        contentType: obj.contentType,
        etag: obj.etag,
        checksumSha256: obj.checksumSha256,
        metadata: obj.metadata,
        tags: obj.tags,
        uploadOperationId: obj.latestUploadOperationId,
        createdAt: obj.updatedAt,
      }));
    }

    const versionRows = await this.prisma.objectVersion.findMany({
      where: {
        bucketId: params.bucketId,
        organizationId: params.organizationId,
        ...(params.prefix ? { key: { startsWith: params.prefix } } : {}),
      },
      orderBy: [{ key: "asc" }, { versionNumber: "desc" }],
    });

    const versionedObjectIds = new Set(versionRows.map((v) => v.objectId));
    const unbackfilled = await this.prisma.storageObject.findMany({
      where: {
        bucketId: params.bucketId,
        organizationId: params.organizationId,
        status: "ACTIVE",
        ...(params.prefix ? { key: { startsWith: params.prefix } } : {}),
      },
      orderBy: { key: "asc" },
    });

    const extra: ObjectVersion[] = [];
    for (const obj of unbackfilled) {
      if (versionedObjectIds.has(obj.id)) continue;
      extra.push({
        id: obj.id,
        organizationId: obj.organizationId,
        bucketId: obj.bucketId,
        objectId: obj.id,
        key: obj.key,
        versionNumber: obj.currentVersion,
        s3VersionId: obj.latestVersionId ?? "null",
        isDeleteMarker: false,
        isLatest: true,
        sizeBytes: obj.sizeBytes,
        contentType: obj.contentType,
        etag: obj.etag,
        checksumSha256: obj.checksumSha256,
        metadata: obj.metadata,
        tags: obj.tags,
        uploadOperationId: obj.latestUploadOperationId,
        createdAt: obj.updatedAt,
      });
    }

    return [...versionRows, ...extra].sort((a, b) => {
      if (a.key < b.key) return -1;
      if (a.key > b.key) return 1;
      if (a.versionNumber > b.versionNumber) return -1;
      if (a.versionNumber < b.versionNumber) return 1;
      return 0;
    });
  }

  async reclaimDriveQuotaForDeletedSegments(
    organizationId: string,
    deletedSegments: ReadonlyArray<{ providerConnectionId: string; sizeBytes: bigint }>,
  ): Promise<void> {
    if (deletedSegments.length === 0) return;

    const bytesByConn = new Map<string, bigint>();
    for (const seg of deletedSegments) {
      bytesByConn.set(
        seg.providerConnectionId,
        (bytesByConn.get(seg.providerConnectionId) ?? 0n) + seg.sizeBytes,
      );
    }

    await runInTransaction(this.prisma, async (tx) => {
      const connIds = [...bytesByConn.keys()].sort();
      for (const connId of connIds) {
        await lockRow(
          tx,
          "storage_provider_connections",
          Prisma.sql`SELECT id FROM storage_provider_connections WHERE id = ${connId} AND organization_id = ${organizationId} FOR UPDATE`,
        );
        const conn = await this.connectionRepo.findById(tx, organizationId, connId);
        if (!conn || conn.providerType !== "GOOGLE_DRIVE") {
          continue;
        }
        const reclaimed = bytesByConn.get(connId) ?? 0n;
        const nextUsed =
          conn.quotaUsedBytes !== null
            ? conn.quotaUsedBytes > reclaimed
              ? conn.quotaUsedBytes - reclaimed
              : 0n
            : null;
        const nextAvail =
          conn.quotaAvailableBytes !== null ? conn.quotaAvailableBytes + reclaimed : null;
        await this.connectionRepo.update(tx, organizationId, conn.id, {
          ...(nextUsed !== null ? { quotaUsedBytes: nextUsed } : {}),
          ...(nextAvail !== null ? { quotaAvailableBytes: nextAvail } : {}),
        });
      }
    });
  }

  // ── Phase 8 Multipart Lifecycle & Logical Object Manifests ───────────────

  async initiateMultipartUpload(params: {
    organizationId: string;
    bucketId: string;
    key: string;
    contentType: string;
    metadata: Record<string, string>;
    storagePolicyId?: string | null | undefined;
    accessKeyId: string;
    requestId?: string | undefined;
  }): Promise<MultipartUploadInitiationResult> {
    const validKey = validateInput(objectKeySchema, params.key);

    return runInTransaction(this.prisma, async (tx) => {
      const bucket = await tx.bucket.findUnique({
        where: {
          id_organizationId: { id: params.bucketId, organizationId: params.organizationId },
        },
      });
      if (!bucket || bucket.status !== "ACTIVE") {
        throw new NotFoundError("Bucket not found");
      }

      const resolvedPolicyId = await this.policyService.prepareAndLockPolicyInTx(tx, {
        organizationId: params.organizationId,
        projectId: bucket.projectId,
        explicitPolicyId: params.storagePolicyId ?? null,
        bucketDefaultPolicyId: bucket.defaultStoragePolicyId,
      });

      const op = await tx.uploadOperation.create({
        data: {
          organizationId: params.organizationId,
          bucketId: bucket.id,
          key: validKey,
          storagePolicyId: resolvedPolicyId,
          expectedBytes: 0n,
          contentType: params.contentType,
          metadata: params.metadata,
          ifNoneMatch: false,
          status: "UPLOADING",
          uploadMode: "MULTIPART",
        },
      });

      await this.auditRepo.record(tx, {
        organizationId: params.organizationId,
        requestId: params.requestId ?? null,
        action: "multipart.initiated",
        targetType: "upload_operation",
        targetId: op.id,
        metadata: {
          via: "s3-gateway",
          accessKeyId: params.accessKeyId,
          bucketId: bucket.id,
          key: validKey,
          storagePolicyId: resolvedPolicyId,
        },
      });

      return {
        upload: op,
        storagePolicyId: resolvedPolicyId,
      };
    });
  }

  async beginMultipartPartAttempt(
    params: {
      organizationId: string;
      bucketId: string;
      key: string;
      uploadOperationId: string;
      partNumber: number;
      initialReserveBytes: bigint;
    },
    now = new Date(),
  ): Promise<MultipartPartAttemptInitiationResult> {
    if (
      !Number.isInteger(params.partNumber) ||
      params.partNumber < 1 ||
      params.partNumber > 10000
    ) {
      throw new MultipartUploadError(
        "INVALID_PART_NUMBER",
        "Part number must be an integer between 1 and 10000, inclusive",
      );
    }
    const validKey = validateInput(objectKeySchema, params.key);

    return runInTransaction(this.prisma, async (tx) => {
      const bucket = await tx.bucket.findUnique({
        where: {
          id_organizationId: { id: params.bucketId, organizationId: params.organizationId },
        },
      });
      if (!bucket || bucket.status !== "ACTIVE") {
        throw new NotFoundError("Bucket not found");
      }

      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${params.uploadOperationId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: {
            id: params.uploadOperationId,
            organizationId: params.organizationId,
          },
        },
      });
      if (
        !op ||
        op.bucketId !== bucket.id ||
        op.key !== validKey ||
        op.uploadMode !== "MULTIPART" ||
        op.status !== "UPLOADING"
      ) {
        throw new MultipartUploadError(
          "NO_SUCH_UPLOAD",
          "The specified upload does not exist. The upload ID may be invalid, or the upload may have been aborted or completed.",
        );
      }

      const part = await tx.multipartUploadPart.create({
        data: {
          organizationId: params.organizationId,
          bucketId: bucket.id,
          uploadOperationId: op.id,
          partNumber: params.partNumber,
          attemptId: randomUUID(),
          sizeBytes: 0n,
          etag: "",
          status: "UPLOADING",
        },
      });

      await this.policyService.prepareAndLockPolicyInTx(tx, {
        organizationId: params.organizationId,
        projectId: bucket.projectId,
        explicitPolicyId: op.storagePolicyId,
        bucketDefaultPolicyId: bucket.defaultStoragePolicyId,
      });

      await this.metering?.enforceAndReserveUploadQuotaInTx(tx, {
        organizationId: params.organizationId,
        requiredBytes: params.initialReserveBytes,
        now,
      });

      const placement = await this.policyService.selectAndReserveInTx(tx, {
        organizationId: params.organizationId,
        bucketId: bucket.id,
        projectId: bucket.projectId,
        uploadOperationId: op.id,
        explicitPolicyId: op.storagePolicyId,
        bucketDefaultPolicyId: bucket.defaultStoragePolicyId,
        requiredBytes: params.initialReserveBytes,
        ttlSeconds: 900,
        segmentIndex: 0,
        byteOffset: 0n,
        multipartUploadPartId: part.id,
        partNumber: params.partNumber,
        now,
      });

      return {
        upload: op,
        part,
        segment: placement.segment,
        reservation: placement.reservation,
        connectionRow: placement.connectionRow,
        storagePolicyId: placement.policy.id,
      };
    });
  }

  async commitMultipartPartAttempt(
    params: {
      organizationId: string;
      bucketId: string;
      uploadOperationId: string;
      multipartUploadPartId: string;
      partNumber: number;
      actualPartBytes: bigint;
      etag: string;
      checksumSha256: string;
    },
    now = new Date(),
  ): Promise<MultipartPartCommitResult> {
    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${params.uploadOperationId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: {
            id: params.uploadOperationId,
            organizationId: params.organizationId,
          },
        },
      });
      if (
        !op ||
        op.bucketId !== params.bucketId ||
        op.uploadMode !== "MULTIPART" ||
        op.status !== "UPLOADING"
      ) {
        throw new MultipartUploadError(
          "NO_SUCH_UPLOAD",
          "The specified upload does not exist. The upload ID may be invalid, or the upload may have been aborted or completed.",
        );
      }

      const partSegments = await tx.objectSegment.findMany({
        where: {
          multipartUploadPartId: params.multipartUploadPartId,
          organizationId: params.organizationId,
        },
        orderBy: { segmentIndex: "asc" },
      });
      verifyContiguousUploadedSegments(
        partSegments,
        params.actualPartBytes,
        `part ${params.partNumber}`,
      );

      // Supersede any previously UPLOADED attempt(s) for this (uploadOperationId, partNumber)
      const priorParts = await tx.multipartUploadPart.findMany({
        where: {
          uploadOperationId: params.uploadOperationId,
          organizationId: params.organizationId,
          partNumber: params.partNumber,
          status: "UPLOADED",
          id: { not: params.multipartUploadPartId },
        },
        include: {
          segments: {
            where: { status: "UPLOADED" },
            include: { providerConnection: true },
          },
        },
      });

      const supersededSegments: ObjectSegmentWithConnection[] = [];
      if (priorParts.length > 0) {
        const priorPartIds = priorParts.map((p) => p.id);
        await tx.multipartUploadPart.updateMany({
          where: { id: { in: priorPartIds }, organizationId: params.organizationId },
          data: { status: "SUPERSEDED" },
        });
        for (const prior of priorParts) {
          supersededSegments.push(...prior.segments);
        }
        const priorSegIds = supersededSegments.map((s) => s.id);
        if (priorSegIds.length > 0) {
          await tx.objectSegment.updateMany({
            where: { id: { in: priorSegIds }, organizationId: params.organizationId },
            data: { status: "SUPERSEDED", isCurrent: false, supersededAt: now },
          });
        }
        const priorResvIds = [
          ...new Set(
            supersededSegments
              .map((s) => s.storageReservationId)
              .filter((id): id is string => Boolean(id)),
          ),
        ];
        if (priorResvIds.length > 0) {
          const priorResvs = await tx.storageReservation.findMany({
            where: { id: { in: priorResvIds }, organizationId: params.organizationId },
          });
          await this.releaseReservationsInTx(
            tx,
            params.organizationId,
            priorResvs,
            "RELEASED",
            now,
          );
        }
      }

      const committedPart = await tx.multipartUploadPart.update({
        where: {
          id_organizationId: {
            id: params.multipartUploadPartId,
            organizationId: params.organizationId,
          },
        },
        data: {
          status: "UPLOADED",
          sizeBytes: params.actualPartBytes,
          etag: normalizeEtagHex(params.etag),
          checksumSha256: params.checksumSha256,
        },
      });

      return {
        part: committedPart,
        supersededSegments,
      };
    });
  }

  async failMultipartPartAttempt(
    params: {
      organizationId: string;
      multipartUploadPartId: string;
      remoteCleanedUp: boolean;
      hadRemoteWrites: boolean;
    },
    now = new Date(),
  ): Promise<void> {
    await runInTransaction(this.prisma, async (tx) => {
      const part = await tx.multipartUploadPart.findUnique({
        where: {
          id_organizationId: {
            id: params.multipartUploadPartId,
            organizationId: params.organizationId,
          },
        },
        include: { segments: true },
      });
      if (!part || part.status === "COMMITTED") {
        return;
      }

      const needsReconcile = params.hadRemoteWrites && !params.remoteCleanedUp;
      await tx.multipartUploadPart.update({
        where: {
          id_organizationId: {
            id: part.id,
            organizationId: params.organizationId,
          },
        },
        data: { status: "FAILED" },
      });

      await tx.objectSegment.updateMany({
        where: { multipartUploadPartId: part.id, organizationId: params.organizationId },
        data: { status: needsReconcile ? "ORPHANED" : "FAILED", isCurrent: false },
      });

      if (!needsReconcile) {
        const resvIds = [
          ...new Set(
            part.segments
              .map((s) => s.storageReservationId)
              .filter((id): id is string => Boolean(id)),
          ),
        ];
        if (resvIds.length > 0) {
          const resvs = await tx.storageReservation.findMany({
            where: { id: { in: resvIds }, organizationId: params.organizationId },
          });
          await this.releaseReservationsInTx(tx, params.organizationId, resvs, "RELEASED", now);
        }
      }
    });
  }

  async listMultipartParts(params: {
    organizationId: string;
    bucketId: string;
    key: string;
    uploadOperationId: string;
    partNumberMarker: number;
    maxParts: number;
  }): Promise<MultipartPartsPageResult> {
    const validKey = validateInput(objectKeySchema, params.key);
    const op = await this.prisma.uploadOperation.findUnique({
      where: {
        id_organizationId: {
          id: params.uploadOperationId,
          organizationId: params.organizationId,
        },
      },
    });
    if (
      !op ||
      op.bucketId !== params.bucketId ||
      op.key !== validKey ||
      op.uploadMode !== "MULTIPART" ||
      op.status !== "UPLOADING"
    ) {
      throw new MultipartUploadError(
        "NO_SUCH_UPLOAD",
        "The specified upload does not exist. The upload ID may be invalid, or the upload may have been aborted or completed.",
      );
    }

    const takeCount = params.maxParts === 0 ? 1 : params.maxParts + 1;
    const rows = await this.prisma.multipartUploadPart.findMany({
      where: {
        uploadOperationId: op.id,
        organizationId: params.organizationId,
        status: "UPLOADED",
        partNumber: { gt: params.partNumberMarker },
      },
      orderBy: { partNumber: "asc" },
      take: takeCount,
    });

    if (params.maxParts === 0) {
      return {
        upload: op,
        parts: [],
        isTruncated: rows.length > 0,
        nextPartNumberMarker: undefined,
      };
    }

    const isTruncated = rows.length > params.maxParts;
    const pageParts = isTruncated ? rows.slice(0, params.maxParts) : rows;
    const lastPart = pageParts[pageParts.length - 1];

    return {
      upload: op,
      parts: pageParts,
      isTruncated,
      nextPartNumberMarker: isTruncated && lastPart ? lastPart.partNumber : undefined,
    };
  }

  async completeMultipartUpload(
    params: {
      organizationId: string;
      bucketId: string;
      key: string;
      uploadOperationId: string;
      submittedParts: ReadonlyArray<{ partNumber: number; etag: string }>;
      minPartSizeBytes: number;
      ifNoneMatch?: boolean | undefined;
      ifMatch?: string | undefined;
      accessKeyId: string;
      requestId?: string | undefined;
    },
    now = new Date(),
  ): Promise<MultipartUploadCompletionResult> {
    const validKey = validateInput(objectKeySchema, params.key);
    if (params.submittedParts.length === 0) {
      throw new MultipartUploadError(
        "INVALID_PART",
        "You must specify at least one part to complete a multipart upload",
      );
    }

    // Validate ascending ordering & uniqueness before acquiring database locks
    const seenPartNumbers = new Set<number>();
    let prevPartNumber = 0;
    for (const part of params.submittedParts) {
      if (!Number.isInteger(part.partNumber) || part.partNumber < 1 || part.partNumber > 10000) {
        throw new MultipartUploadError(
          "INVALID_PART_NUMBER",
          "Part number must be an integer between 1 and 10000, inclusive",
        );
      }
      if (seenPartNumbers.has(part.partNumber)) {
        throw new MultipartUploadError(
          "INVALID_PART",
          `Duplicate part number ${part.partNumber} in CompleteMultipartUpload request`,
        );
      }
      if (part.partNumber < prevPartNumber) {
        throw new MultipartUploadError(
          "INVALID_PART_ORDER",
          "The list of parts was not in ascending order. Parts list must be specified in order by part number.",
        );
      }
      seenPartNumbers.add(part.partNumber);
      prevPartNumber = part.partNumber;
    }

    const minSizeBig = BigInt(params.minPartSizeBytes);

    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "buckets",
        Prisma.sql`SELECT id FROM buckets WHERE id = ${params.bucketId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${params.uploadOperationId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );

      const bucket = await tx.bucket.findUnique({
        where: {
          id_organizationId: { id: params.bucketId, organizationId: params.organizationId },
        },
      });
      if (!bucket || bucket.status !== "ACTIVE") {
        throw new NotFoundError("Bucket not found");
      }

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: {
            id: params.uploadOperationId,
            organizationId: params.organizationId,
          },
        },
        include: {
          storageReservations: { orderBy: { id: "asc" } },
        },
      });
      if (
        !op ||
        op.bucketId !== params.bucketId ||
        op.key !== validKey ||
        op.uploadMode !== "MULTIPART" ||
        op.status !== "UPLOADING"
      ) {
        throw new MultipartUploadError(
          "NO_SUCH_UPLOAD",
          "The specified upload does not exist. The upload ID may be invalid, or the upload may have been aborted or completed.",
        );
      }

      const uploadedParts = await tx.multipartUploadPart.findMany({
        where: {
          uploadOperationId: op.id,
          organizationId: params.organizationId,
          status: "UPLOADED",
        },
        orderBy: { partNumber: "asc" },
        include: {
          segments: {
            where: { status: "UPLOADED" },
            orderBy: { segmentIndex: "asc" },
            include: { providerConnection: true },
          },
        },
      });

      const uploadedByNumber = new Map<number, (typeof uploadedParts)[number]>();
      for (const p of uploadedParts) {
        uploadedByNumber.set(p.partNumber, p);
      }

      const winningParts: Array<(typeof uploadedParts)[number]> = [];
      for (let i = 0; i < params.submittedParts.length; i += 1) {
        const sub = params.submittedParts[i]!;
        const stored = uploadedByNumber.get(sub.partNumber);
        if (!stored) {
          throw new MultipartUploadError(
            "INVALID_PART",
            `Part ${sub.partNumber} could not be found. It may not have been uploaded or was replaced.`,
          );
        }
        if (normalizeEtagHex(stored.etag) !== normalizeEtagHex(sub.etag)) {
          throw new MultipartUploadError(
            "INVALID_PART",
            `Part ${sub.partNumber} entity tag does not match the uploaded part.`,
          );
        }
        // S3 minimum part size rule: every part except the last must be >= minPartSizeBytes
        if (i < params.submittedParts.length - 1 && stored.sizeBytes < minSizeBig) {
          throw new MultipartUploadError(
            "ENTITY_TOO_SMALL",
            `Your proposed upload is smaller than the minimum allowed size (${params.minPartSizeBytes} bytes) for non-trailing part ${sub.partNumber}.`,
          );
        }
        verifyContiguousUploadedSegments(
          stored.segments,
          stored.sizeBytes,
          `part ${stored.partNumber}`,
        );
        winningParts.push(stored);
      }

      await lockRow(
        tx,
        "objects",
        Prisma.sql`SELECT id FROM objects WHERE bucket_id = ${params.bucketId} AND key = ${op.key} FOR UPDATE`,
      );
      const existingObj = await tx.storageObject.findUnique({
        where: { bucketId_key: { bucketId: params.bucketId, key: op.key } },
      });
      const activeExisting = existingObj && existingObj.status === "ACTIVE" ? existingObj : null;

      if (params.ifNoneMatch && activeExisting !== null) {
        throw new ObjectPreconditionFailedError(
          "PRECONDITION_IF_NONE_MATCH",
          `Object '${op.key}' already exists and If-None-Match precondition failed`,
          op.id,
        );
      }
      if (params.ifMatch !== undefined && params.ifMatch !== "*") {
        const expected = normalizeEtagHex(params.ifMatch);
        const actual = activeExisting?.etag ? normalizeEtagHex(activeExisting.etag) : null;
        if (!activeExisting || actual !== expected) {
          throw new ObjectPreconditionFailedError(
            "PRECONDITION_IF_MATCH",
            `Object '${op.key}' If-Match precondition failed`,
            op.id,
          );
        }
      } else if (params.ifMatch === "*" && activeExisting === null) {
        throw new ObjectPreconditionFailedError(
          "PRECONDITION_IF_MATCH",
          `Object '${op.key}' does not exist for If-Match: *`,
          op.id,
        );
      }

      const nextVersion = existingObj ? existingObj.currentVersion + 1n : 1n;
      const bucketVersioningStatus = bucket.versioningStatus ?? "DISABLED";
      const verPrep = await this.prepareVersioningForCommitInTx(
        tx,
        {
          organizationId: params.organizationId,
          bucketId: params.bucketId,
          bucketVersioningStatus,
          existingObj,
          activeExisting,
          nextVersion,
        },
        now,
      );

      const totalBytes = winningParts.reduce((sum, p) => sum + p.sizeBytes, 0n);
      const multipartEtag = computeMultipartEtagFromParts(winningParts.map((p) => p.etag));
      const partShaList = winningParts
        .map((p) => p.checksumSha256)
        .filter((s): s is string => typeof s === "string" && /^[0-9a-f]{64}$/i.test(s));
      const compositeSha256 =
        partShaList.length === winningParts.length
          ? computeCompositeSha256FromParts(partShaList)
          : null;

      const committedObj = existingObj
        ? await tx.storageObject.update({
            where: {
              id_organizationId: { id: existingObj.id, organizationId: params.organizationId },
            },
            data: {
              currentVersion: nextVersion,
              latestVersionId: verPrep.s3VersionId,
              sizeBytes: totalBytes,
              contentType: op.contentType,
              etag: multipartEtag,
              checksumSha256: compositeSha256,
              metadata: op.metadata ?? {},
              status: "ACTIVE",
              latestUploadOperationId: op.id,
            },
          })
        : await tx.storageObject.create({
            data: {
              organizationId: params.organizationId,
              bucketId: params.bucketId,
              key: op.key,
              currentVersion: nextVersion,
              latestVersionId: verPrep.s3VersionId,
              sizeBytes: totalBytes,
              contentType: op.contentType,
              etag: multipartEtag,
              checksumSha256: compositeSha256,
              metadata: op.metadata ?? {},
              status: "ACTIVE",
              latestUploadOperationId: op.id,
            },
          });

      if (verPrep.s3VersionId !== null && hasObjectVersionDelegate(tx)) {
        await tx.objectVersion.create({
          data: {
            organizationId: params.organizationId,
            bucketId: params.bucketId,
            objectId: committedObj.id,
            key: committedObj.key,
            versionNumber: nextVersion,
            s3VersionId: verPrep.s3VersionId,
            isDeleteMarker: false,
            isLatest: true,
            sizeBytes: totalBytes,
            contentType: op.contentType,
            etag: multipartEtag,
            checksumSha256: compositeSha256,
            metadata: (op.metadata ?? {}),
            tags: {},
            uploadOperationId: op.id,
            createdAt: now,
          },
        });
      }

      // Assemble flattened logical manifest with contiguous global segmentIndex & byteOffset
      const committedSegments: ObjectSegment[] = [];
      const winningResvIds = new Set<string>();
      const winningPartIds = new Set(winningParts.map((p) => p.id));
      let globalSegmentIndex = 0;
      let runningByteOffset = 0n;

      for (const part of winningParts) {
        for (const seg of part.segments) {
          const updatedSeg = await tx.objectSegment.update({
            where: { id: seg.id },
            data: {
              segmentIndex: globalSegmentIndex,
              byteOffset: runningByteOffset,
              partNumber: part.partNumber,
              objectId: committedObj.id,
              version: nextVersion,
              isCurrent: true,
              status: "COMMITTED",
            },
          });
          committedSegments.push(updatedSeg);
          if (seg.storageReservationId) {
            winningResvIds.add(seg.storageReservationId);
          }
          globalSegmentIndex += 1;
          runningByteOffset += seg.sizeBytes;
        }
      }

      await tx.multipartUploadPart.updateMany({
        where: { id: { in: [...winningPartIds] }, organizationId: params.organizationId },
        data: { status: "COMMITTED" },
      });

      // Discard & release any uploaded parts not included in the CompleteMultipartUpload manifest
      const excludedParts = uploadedParts.filter((p) => !winningPartIds.has(p.id));
      const cleanupSegments: ObjectSegmentWithConnection[] = [];
      if (excludedParts.length > 0) {
        await tx.multipartUploadPart.updateMany({
          where: {
            id: { in: excludedParts.map((p) => p.id) },
            organizationId: params.organizationId,
          },
          data: { status: "SUPERSEDED" },
        });
        for (const exPart of excludedParts) {
          cleanupSegments.push(...exPart.segments);
        }
        if (cleanupSegments.length > 0) {
          await tx.objectSegment.updateMany({
            where: {
              id: { in: cleanupSegments.map((s) => s.id) },
              organizationId: params.organizationId,
            },
            data: { status: "FAILED", isCurrent: false },
          });
        }
      }

      const winningReservations = op.storageReservations.filter((r) => winningResvIds.has(r.id));
      const unreferencedReservations = op.storageReservations.filter(
        (r) => r.status === "ACTIVE" && !winningResvIds.has(r.id),
      );
      if (unreferencedReservations.length > 0) {
        await this.releaseReservationsInTx(
          tx,
          params.organizationId,
          unreferencedReservations,
          "RELEASED",
          now,
        );
      }
      const winningReservedBytesToRelease = winningReservations
        .filter((r) => r.status === "ACTIVE")
        .reduce((sum, r) => sum + r.reservedBytes, 0n);

      await this.commitReservationsInTx(
        tx,
        params.organizationId,
        winningReservations,
        committedSegments,
        now,
      );

      await this.metering?.commitStorageUploadInTx(tx, {
        organizationId: params.organizationId,
        bucketId: params.bucketId,
        uploadOperationId: op.id,
        operation: "CompleteMultipartUpload",
        actualBytes: totalBytes,
        replacedObjectBytes: verPrep.replacedObjectBytes,
        reservedBytesToRelease: winningReservedBytesToRelease,
        committedSegments: winningParts.flatMap((part) =>
          part.segments.map((seg) => ({
            providerConnectionId: seg.providerConnectionId,
            providerType: seg.providerConnection.providerType,
            sizeBytes: seg.sizeBytes,
          })),
        ),
        supersededSegments: verPrep.supersededSegments.map((seg) => ({
          providerConnectionId: seg.providerConnectionId,
          providerType: seg.providerConnection.providerType,
          sizeBytes: seg.sizeBytes,
        })),
        occurredAt: now,
      });

      await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: params.organizationId } },
        data: {
          status: "COMPLETED",
          actualBytes: totalBytes,
          targetVersion: nextVersion,
          completedAt: now,
        },
      });

      await this.auditRepo.record(tx, {
        organizationId: params.organizationId,
        requestId: params.requestId ?? null,
        action: existingObj ? "multipart.overwritten" : "multipart.completed",
        targetType: "storage_object",
        targetId: committedObj.id,
        metadata: {
          via: "s3-gateway",
          accessKeyId: params.accessKeyId,
          bucketId: params.bucketId,
          key: committedObj.key,
          uploadId: op.id,
          version: nextVersion.toString(),
          partCount: winningParts.length,
          segmentCount: committedSegments.length,
          sizeBytes: totalBytes.toString(),
          etag: multipartEtag,
        },
      });

      return {
        object: committedObj,
        segments: committedSegments,
        cleanupSegments: [...cleanupSegments, ...verPrep.cleanupSegments],
        versionId: verPrep.s3VersionId,
      };
    });
  }

  async abortMultipartUpload(
    params: {
      organizationId: string;
      bucketId: string;
      key: string;
      uploadOperationId: string;
      accessKeyId: string;
      requestId?: string | undefined;
    },
    now = new Date(),
  ): Promise<MultipartUploadAbortResult> {
    const validKey = validateInput(objectKeySchema, params.key);

    return runInTransaction(this.prisma, async (tx) => {
      await lockRow(
        tx,
        "upload_operations",
        Prisma.sql`SELECT id FROM upload_operations WHERE id = ${params.uploadOperationId} AND organization_id = ${params.organizationId} FOR UPDATE`,
      );

      const op = await tx.uploadOperation.findUnique({
        where: {
          id_organizationId: {
            id: params.uploadOperationId,
            organizationId: params.organizationId,
          },
        },
        include: { storageReservations: { orderBy: { id: "asc" } } },
      });
      if (
        !op ||
        op.bucketId !== params.bucketId ||
        op.key !== validKey ||
        op.uploadMode !== "MULTIPART" ||
        op.status !== "UPLOADING"
      ) {
        throw new MultipartUploadError(
          "NO_SUCH_UPLOAD",
          "The specified upload does not exist. The upload ID may be invalid, or the upload may have been aborted or completed.",
        );
      }

      const cleanupSegments = await tx.objectSegment.findMany({
        where: {
          uploadOperationId: op.id,
          organizationId: params.organizationId,
          status: { in: ["PENDING", "UPLOADED"] },
        },
        include: { providerConnection: true },
      });

      await tx.multipartUploadPart.updateMany({
        where: {
          uploadOperationId: op.id,
          organizationId: params.organizationId,
          status: { in: ["UPLOADING", "UPLOADED"] },
        },
        data: { status: "ABORTED" },
      });

      if (cleanupSegments.length > 0) {
        await tx.objectSegment.updateMany({
          where: {
            id: { in: cleanupSegments.map((s) => s.id) },
            organizationId: params.organizationId,
          },
          data: { status: "FAILED", isCurrent: false },
        });
      }

      await this.releaseReservationsInTx(
        tx,
        params.organizationId,
        op.storageReservations,
        "RELEASED",
        now,
      );

      const updatedOp = await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: params.organizationId } },
        data: {
          status: "ABORTED",
          abortedAt: now,
        },
      });

      await this.auditRepo.record(tx, {
        organizationId: params.organizationId,
        requestId: params.requestId ?? null,
        action: "multipart.aborted",
        targetType: "upload_operation",
        targetId: op.id,
        metadata: {
          via: "s3-gateway",
          accessKeyId: params.accessKeyId,
          bucketId: params.bucketId,
          key: op.key,
          cleanedSegmentCount: cleanupSegments.length,
        },
      });

      return {
        upload: updatedOp,
        cleanupSegments,
      };
    });
  }
}
