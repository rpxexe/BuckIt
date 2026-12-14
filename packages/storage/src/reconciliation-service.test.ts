import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import type {
  DeadLetterOperationType,
  DeadLetterStatus,
  OperationalAlert,
  ReconciliationDeadLetter,
  UploadOperation,
} from "@buckit/db";
import type { AuthenticatedActor } from "@buckit/identity";
import { createLogger } from "@buckit/logger";
import {
  GoogleDriveTransportError,
  type GoogleDriveDataTransport,
  type ProviderCredentialResolver,
  type S3DataTransport,
} from "@buckit/providers";
import { AlertService, TelemetryRegistry } from "@buckit/telemetry";
import { describe, expect, it, vi } from "vitest";
import { ObjectDataPlaneService } from "./object-data-plane-service.js";
import { ReconciliationService } from "./reconciliation-service.js";
import { StoragePolicyService } from "./placement-service.js";
import { BucketStorageService } from "./storage-service.js";
import {
  createDriveConnection,
  createS3Connection,
  createStorageMockDb,
} from "./test-helpers.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "storage-recon-test", level: "silent", destination });
}

function attachPhase13Tables(mockDb: ReturnType<typeof createStorageMockDb>) {
  const deadLetters = new Map<string, ReconciliationDeadLetter>();
  const alerts = new Map<string, OperationalAlert>();
  const prismaAny = mockDb.prisma as unknown as Record<string, unknown>;

  prismaAny["reconciliationDeadLetter"] = {
    findUnique: ({
      where,
    }: {
      where: {
        id?: string;
        operationType_targetKey?: { operationType: DeadLetterOperationType; targetKey: string };
      };
    }) => {
      if (where.id) {
        return Promise.resolve(deadLetters.get(where.id) ?? null);
      }
      if (where.operationType_targetKey) {
        return Promise.resolve(
          [...deadLetters.values()].find(
            (d) =>
              d.operationType === where.operationType_targetKey!.operationType &&
              d.targetKey === where.operationType_targetKey!.targetKey,
          ) ?? null,
        );
      }
      return Promise.resolve(null);
    },
    findMany: ({
      where,
      take,
    }: {
      where?: {
        organizationId?: string;
        status?: DeadLetterStatus;
        nextRetryAt?: { lte?: Date };
      };
      take?: number;
    }) => {
      const list = [...deadLetters.values()].filter(
        (d) =>
          (where?.organizationId === undefined || d.organizationId === where.organizationId) &&
          (where?.status === undefined || d.status === where.status) &&
          (where?.nextRetryAt?.lte === undefined ||
            (d.nextRetryAt !== null && d.nextRetryAt <= where.nextRetryAt.lte)),
      );
      return Promise.resolve(take !== undefined ? list.slice(0, take) : list);
    },
    create: ({ data }: { data: Record<string, unknown> }) => {
      const row: ReconciliationDeadLetter = {
        id: randomUUID(),
        organizationId: (data["organizationId"] as string | null) ?? null,
        bucketId: (data["bucketId"] as string | null) ?? null,
        uploadOperationId: (data["uploadOperationId"] as string | null) ?? null,
        objectSegmentId: (data["objectSegmentId"] as string | null) ?? null,
        providerConnectionId: (data["providerConnectionId"] as string | null) ?? null,
        jobName: data["jobName"] as string,
        operationType: data["operationType"] as DeadLetterOperationType,
        targetKey: data["targetKey"] as string,
        status: (data["status"] as DeadLetterStatus) ?? "RETRYING",
        attemptCount: (data["attemptCount"] as number) ?? 1,
        maxAttempts: (data["maxAttempts"] as number) ?? 5,
        lastErrorCode: (data["lastErrorCode"] as string | null) ?? null,
        lastErrorMessage: (data["lastErrorMessage"] as string | null) ?? null,
        payload: (data["payload"] as ReconciliationDeadLetter["payload"]) ?? {},
        nextRetryAt: (data["nextRetryAt"] as Date | null) ?? null,
        resolvedById: null,
        resolutionNote: null,
        resolvedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      deadLetters.set(row.id, row);
      return Promise.resolve(row);
    },
    update: ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const existing = deadLetters.get(where.id)!;
      const updated = { ...existing, ...data, updatedAt: new Date() };
      deadLetters.set(existing.id, updated);
      return Promise.resolve(updated);
    },
    upsert: ({
      where,
      create,
      update,
    }: {
      where: { operationType_targetKey: { operationType: DeadLetterOperationType; targetKey: string } };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) => {
      const existing = [...deadLetters.values()].find(
        (d) =>
          d.operationType === where.operationType_targetKey.operationType &&
          d.targetKey === where.operationType_targetKey.targetKey,
      );
      if (existing) {
        const updated = { ...existing, ...update, updatedAt: new Date() };
        deadLetters.set(existing.id, updated);
        return Promise.resolve(updated);
      }
      return (prismaAny["reconciliationDeadLetter"] as { create: (a: unknown) => Promise<ReconciliationDeadLetter> }).create({ data: create });
    },
  };

  prismaAny["operationalAlert"] = {
    findFirst: ({ where }: { where?: { dedupeKey?: string; status?: { in?: string[] } } }) =>
      Promise.resolve(
        [...alerts.values()].find(
          (a) =>
            (where?.dedupeKey === undefined || a.dedupeKey === where.dedupeKey) &&
            (where?.status?.in === undefined || where.status.in.includes(a.status)),
        ) ?? null,
      ),
    create: ({ data }: { data: Record<string, unknown> }) => {
      const row: OperationalAlert = {
        id: randomUUID(),
        organizationId: (data["organizationId"] as string | null) ?? null,
        severity: data["severity"] as OperationalAlert["severity"],
        category: data["category"] as OperationalAlert["category"],
        title: data["title"] as string,
        message: data["message"] as string,
        sourceService: data["sourceService"] as string,
        dedupeKey: (data["dedupeKey"] as string | null) ?? null,
        metadata: (data["metadata"] as OperationalAlert["metadata"]) ?? {},
        status: (data["status"] as OperationalAlert["status"]) ?? "OPEN",
        acknowledgedById: null,
        resolvedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      alerts.set(row.id, row);
      return Promise.resolve(row);
    },
    update: ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const existing = alerts.get(where.id)!;
      const updated = { ...existing, ...data, updatedAt: new Date() };
      alerts.set(existing.id, updated);
      return Promise.resolve(updated);
    },
    findMany: () => Promise.resolve([...alerts.values()]),
  };

  // Patch uploadOperation.findMany & objectSegment.findMany / findUnique for reconciliation queries
  const origSeg = prismaAny["objectSegment"] as Record<string, unknown>;
  origSeg["findUnique"] = ({
    where,
    include,
  }: {
    where: { id: string };
    include?: { providerConnection?: boolean };
  }) => {
    const seg = mockDb.state.segments.get(where.id);
    if (!seg) return Promise.resolve(null);
    if (include?.providerConnection) {
      return Promise.resolve({
        ...seg,
        providerConnection: mockDb.state.connections.get(seg.providerConnectionId)!,
      });
    }
    return Promise.resolve(seg);
  };

  origSeg["findMany"] = ({
    where,
    include,
  }: {
    where?: {
      isCurrent?: boolean;
      status?: string | { in: string[] };
      OR?: Array<{ remoteFileId?: { not: null }; remoteObjectKey?: { not: null } }>;
      organizationId?: string;
      objectId?: string;
      version?: bigint;
      uploadOperationId?: string;
    };
    include?: { providerConnection?: boolean };
  }) => {
    const list = [...mockDb.state.segments.values()].filter((s) => {
      if (where?.organizationId && s.organizationId !== where.organizationId) return false;
      if (where?.objectId && s.objectId !== where.objectId) return false;
      if (where?.version !== undefined && s.version !== where.version) return false;
      if (where?.uploadOperationId && s.uploadOperationId !== where.uploadOperationId) return false;
      if (where?.isCurrent !== undefined && s.isCurrent !== where.isCurrent) return false;
      if (where?.status !== undefined) {
        if (typeof where.status === "string" && s.status !== where.status) return false;
        if (typeof where.status === "object" && !where.status.in.includes(s.status)) return false;
      }
      if (where?.OR) {
        const hasRemote = s.remoteFileId !== null || s.remoteObjectKey !== null;
        if (!hasRemote) return false;
      }
      return true;
    });
    return Promise.resolve(
      include?.providerConnection
        ? list.map((s) => ({
            ...s,
            providerConnection: mockDb.state.connections.get(s.providerConnectionId)!,
          }))
        : list,
    );
  };

  const origUpload = prismaAny["uploadOperation"] as Record<string, unknown>;
  origUpload["findMany"] = ({
    where,
  }: {
    where?: {
      organizationId?: string;
      status?: string | { in: string[] };
      uploadMode?: string;
      updatedAt?: { lte?: Date };
      OR?: Array<{
        status?: string | { in: string[] };
        uploadMode?: string;
        updatedAt?: { lte?: Date };
      }>;
    };
  }) => {
    const matchesClause = (u: UploadOperation, c: NonNullable<typeof where>) => {
      if (c.organizationId && u.organizationId !== c.organizationId) return false;
      if (c.uploadMode && u.uploadMode !== c.uploadMode) return false;
      if (c.updatedAt?.lte && u.updatedAt > c.updatedAt.lte) return false;
      if (c.status) {
        if (typeof c.status === "string" && u.status !== c.status) return false;
        if (typeof c.status === "object" && !c.status.in.includes(u.status)) return false;
      }
      return true;
    };
    const list = [...mockDb.state.uploads.values()].filter((u) => {
      if (where?.organizationId && u.organizationId !== where.organizationId) return false;
      if (where?.OR) {
        return where.OR.some((clause) => matchesClause(u, clause));
      }
      return matchesClause(u, where ?? {});
    });
    return Promise.resolve(list);
  };

  return { deadLetters, alerts };
}

describe("Phase 13 ReconciliationService, bounded retries, dead letters & restart safety", () => {
  it("reconciles stale incomplete uploads, rolls back unverified COMMITTING ops, purges orphan segments, and aborts abandoned multiparts", async () => {
    const db = createStorageMockDb();
    const { deadLetters } = attachPhase13Tables(db);
    const orgId = randomUUID();
    const bucketId = randomUUID();
    const userId = randomUUID();

    const s3Conn = createS3Connection({
      id: randomUUID(),
      organizationId: orgId,
      name: "S3 Primary",
      providerType: "S3_COMPATIBLE",
    });
    const driveConn = createDriveConnection({
      id: randomUUID(),
      organizationId: orgId,
      name: "Drive 1",
      totalBytes: 1_000_000n,
      usedBytes: 0n,
      quotaAvailableBytes: 1_000_000n,
      reservedBytes: 500n,
    });
    db.state.connections.set(s3Conn.id, s3Conn);
    db.state.connections.set(driveConn.id, driveConn);

    const policyService = new StoragePolicyService({ prisma: db.prisma });
    const dataPlane = new ObjectDataPlaneService({ prisma: db.prisma, policyService });
    const storageService = new BucketStorageService({ prisma: db.prisma });

    const staleAt = new Date("2026-12-14T00:00:00.000Z");
    const now = new Date("2026-12-15T00:00:00.000Z");

    // 1. Stale COMMITTING upload WITHOUT verified StorageObject -> MUST NOT complete! Must roll back & purge remote.
    const staleCommittingId = randomUUID();
    db.state.uploads.set(staleCommittingId, {
      id: staleCommittingId,
      organizationId: orgId,
      bucketId,
      key: "unverified-committing.bin",
      storagePolicyId: null,
      expectedBytes: 500n,
      actualBytes: 500n,
      contentType: "application/octet-stream",
      metadata: {},
      expectedVersion: null,
      ifNoneMatch: false,
      targetVersion: 1n,
      status: "COMMITTING",
      uploadMode: "SINGLE",
      abortedAt: null,
      failureCode: null,
      failureMessage: null,
      idempotencyKey: null,
      createdById: userId,
      completedAt: null,
      createdAt: staleAt,
      updatedAt: staleAt,
    });
    const staleResvId = randomUUID();
    db.state.reservations.set(staleResvId, {
      id: staleResvId,
      organizationId: orgId,
      bucketId,
      uploadOperationId: staleCommittingId,
      storagePolicyId: null,
      poolId: null,
      providerConnectionId: driveConn.id,
      reservedBytes: 500n,
      status: "ACTIVE",
      expiresAt: new Date(now.getTime() + 60_000),
      committedAt: null,
      releasedAt: null,
      createdAt: staleAt,
    });
    const staleSegId = randomUUID();
    db.state.segments.set(staleSegId, {
      id: staleSegId,
      organizationId: orgId,
      bucketId,
      objectId: null,
      uploadOperationId: staleCommittingId,
      multipartUploadPartId: null,
      partNumber: null,
      storageReservationId: staleResvId,
      providerConnectionId: driveConn.id,
      segmentIndex: 0,
      byteOffset: 0n,
      sizeBytes: 500n,
      remoteObjectKey: null,
      remoteFileId: "gd-stale-1",
      remoteEtag: null,
      checksumSha256: null,
      version: null,
      isCurrent: false,
      status: "UPLOADED",
      supersededAt: null,
      createdAt: staleAt,
      updatedAt: staleAt,
    });

    // 2. Orphaned S3 segment
    const orphanSegId = randomUUID();
    db.state.segments.set(orphanSegId, {
      id: orphanSegId,
      organizationId: orgId,
      bucketId,
      objectId: null,
      uploadOperationId: randomUUID(),
      multipartUploadPartId: null,
      partNumber: null,
      storageReservationId: null,
      providerConnectionId: s3Conn.id,
      segmentIndex: 0,
      byteOffset: 0n,
      sizeBytes: 128n,
      remoteObjectKey: "orphans/obj-key",
      remoteFileId: null,
      remoteEtag: null,
      checksumSha256: null,
      version: null,
      isCurrent: false,
      status: "ORPHANED",
      supersededAt: null,
      createdAt: staleAt,
      updatedAt: staleAt,
    });

    // 3. Abandoned multipart upload past 24h TTL
    const abandonedMpId = randomUUID();
    db.state.uploads.set(abandonedMpId, {
      id: abandonedMpId,
      organizationId: orgId,
      bucketId,
      key: "abandoned.tar",
      storagePolicyId: null,
      expectedBytes: 0n,
      actualBytes: null,
      contentType: "application/x-tar",
      metadata: {
        remoteMultipartUploadId: "mp-native-1",
        remoteObjectKey: "buckit/abandoned.tar",
        remoteProviderConnectionId: s3Conn.id,
      },
      expectedVersion: null,
      ifNoneMatch: false,
      targetVersion: null,
      status: "UPLOADING",
      uploadMode: "MULTIPART",
      abortedAt: null,
      failureCode: null,
      failureMessage: null,
      idempotencyKey: null,
      createdById: userId,
      completedAt: null,
      createdAt: staleAt,
      updatedAt: new Date(now.getTime() - 25 * 60 * 60 * 1000),
    });

    const deletedDriveFiles: string[] = [];
    const deletedS3Keys: string[] = [];
    const abortedS3Mp: string[] = [];

    const credentialResolver = {
      resolve: (conn: { id: string; providerType: string }) => {
        if (conn.providerType === "GOOGLE_DRIVE") {
          return Promise.resolve({
            providerType: "GOOGLE_DRIVE",
            connection: conn,
            credentials: { accessToken: "tok", refreshToken: "rt" },
          });
        }
        return Promise.resolve({
          providerType: "S3_COMPATIBLE",
          connection: conn,
          config: { endpoint: "https://s3.example.com", region: "us-east-1", bucket: "b", forcePathStyle: true, accessKeyIdPreview: "AKIA..." },
          credentials: { accessKeyId: "ak", secretAccessKey: "sk" },
        });
      },
    } as unknown as ProviderCredentialResolver;

    const driveTransport: GoogleDriveDataTransport = {
      uploadFileStream: () => Promise.reject(new Error("unused")),
      downloadFileStream: () => Promise.reject(new Error("unused")),
      deleteFile: ({ fileId }) => {
        deletedDriveFiles.push(fileId);
        return Promise.resolve();
      },
    };
    const s3Transport: S3DataTransport = {
      putObjectStream: () => Promise.reject(new Error("unused")),
      createMultipartUpload: () => Promise.reject(new Error("unused")),
      uploadPart: () => Promise.reject(new Error("unused")),
      completeMultipartUpload: () => Promise.reject(new Error("unused")),
      getObjectStream: () => Promise.reject(new Error("unused")),
      abortMultipartUpload: ({ uploadId }) => {
        abortedS3Mp.push(uploadId);
        return Promise.resolve();
      },
      deleteObject: ({ key }) => {
        deletedS3Keys.push(key);
        return Promise.resolve();
      },
    };

    const metrics = new TelemetryRegistry("worker-recon-test");
    const alerts = new AlertService({ prisma: db.prisma, logger: createSilentLogger(), metrics });

    const recon = new ReconciliationService({
      prisma: db.prisma,
      dataPlane,
      storageService,
      credentialResolver,
      driveTransport,
      s3Transport,
      logger: createSilentLogger(),
      alerts,
      metrics,
      retryBaseMs: 1,
      retryMaxMs: 5,
    });

    const summary = await recon.runFullReconciliation({ organizationId: orgId, now });
    expect(summary).toMatchObject({
      reconciledIncompleteCount: 1,
      cleanedOrphanSegmentsCount: 1,
      abortedMultipartsCount: 1,
      deadLetterEscalatedCount: 0,
    });

    expect(deletedDriveFiles).toEqual(["gd-stale-1"]);
    expect(deletedS3Keys).toEqual(["orphans/obj-key"]);
    expect(abortedS3Mp).toEqual(["mp-native-1"]);
    expect(db.state.uploads.get(staleCommittingId)?.status).toBe("FAILED");
    expect(db.state.uploads.get(staleCommittingId)?.failureCode).toBe("STALE_COMMIT_ROLLED_BACK");
    expect(db.state.uploads.get(abandonedMpId)?.status).toBe("ABORTED");
    expect(db.state.reservations.get(staleResvId)?.status).toBe("RELEASED");
    expect(db.state.connections.get(driveConn.id)?.reservedBytes).toBe(0n);
    expect(db.state.objects.size).toBe(0); // Unverified COMMITTING NEVER marked an object complete
    expect(deadLetters.size).toBe(0);

    // Worker restart simulation: running full reconciliation a second time is idempotent
    const secondRun = await recon.runFullReconciliation({ organizationId: orgId, now });
    expect(secondRun).toMatchObject({
      reconciledIncompleteCount: 0,
      cleanedOrphanSegmentsCount: 0,
      abortedMultipartsCount: 0,
    });
    expect(db.state.connections.get(driveConn.id)?.reservedBytes).toBe(0n);
  });

  it("moves permanent / exhausted cleanups to dead-letter PENDING_REVIEW, emits CRITICAL alert, and supports operator resolution", async () => {
    const db = createStorageMockDb();
    const { deadLetters, alerts: alertMap } = attachPhase13Tables(db);
    const orgId = randomUUID();
    const bucketId = randomUUID();
    const driveConn = createDriveConnection({
      id: randomUUID(),
      organizationId: orgId,
      name: "Drive DLQ",
      totalBytes: 1_000_000n,
      usedBytes: 0n,
    });
    db.state.connections.set(driveConn.id, driveConn);

    const orphanId = randomUUID();
    db.state.segments.set(orphanId, {
      id: orphanId,
      organizationId: orgId,
      bucketId,
      objectId: null,
      uploadOperationId: randomUUID(),
      multipartUploadPartId: null,
      partNumber: null,
      storageReservationId: null,
      providerConnectionId: driveConn.id,
      segmentIndex: 0,
      byteOffset: 0n,
      sizeBytes: 200n,
      remoteObjectKey: null,
      remoteFileId: "gd-revoked-file",
      remoteEtag: null,
      checksumSha256: null,
      version: null,
      isCurrent: false,
      status: "ORPHANED",
      supersededAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const policyService = new StoragePolicyService({ prisma: db.prisma });
    const dataPlane = new ObjectDataPlaneService({ prisma: db.prisma, policyService });
    const metrics = new TelemetryRegistry("worker-dlq-test");
    const alerts = new AlertService({ prisma: db.prisma, logger: createSilentLogger(), metrics });

    let failWithRevoked = true;
    const deleteFileSpy = vi.fn().mockImplementation(() => {
      if (failWithRevoked) {
        return Promise.reject(
          new GoogleDriveTransportError("OAUTH_REVOKED", 401, "Token revoked by user"),
        );
      }
      return Promise.resolve();
    });
    const driveTransport: GoogleDriveDataTransport = {
      uploadFileStream: () => Promise.reject(new Error("unused")),
      downloadFileStream: () => Promise.reject(new Error("unused")),
      deleteFile: deleteFileSpy,
    };
    const credentialResolver = {
      resolve: () =>
        Promise.resolve({
          providerType: "GOOGLE_DRIVE",
          connection: driveConn,
          credentials: { accessToken: "revoked-tok", refreshToken: "rt" },
        }),
    } as unknown as ProviderCredentialResolver;

    const recon = new ReconciliationService({
      prisma: db.prisma,
      dataPlane,
      credentialResolver,
      driveTransport,
      logger: createSilentLogger(),
      alerts,
      metrics,
      maxRetryAttempts: 3,
      retryBaseMs: 1,
      retryMaxMs: 5,
    });

    const now = new Date();
    const res = await recon.cleanupOrphanProviderFiles({ organizationId: orgId, now });
    expect(res.deadLetteredCount).toBe(1);
    // OAuth revocation is non-retriable -> only 1 call, immediately PENDING_REVIEW
    expect(deleteFileSpy).toHaveBeenCalledTimes(1);

    const dlqItems = await recon.listDeadLetters({ organizationId: orgId, status: "PENDING_REVIEW" });
    expect(dlqItems).toHaveLength(1);
    expect(dlqItems[0]?.status).toBe("PENDING_REVIEW");
    expect(dlqItems[0]?.lastErrorCode).toBe("OAUTH_REVOKED");
    expect([...alertMap.values()][0]).toMatchObject({
      severity: "CRITICAL",
      category: "DEAD_LETTER",
      status: "OPEN",
    });

    // Operator resolves OAuth and schedules RETRY
    const actor: AuthenticatedActor = {
      userId: randomUUID(),
      sessionId: "sess-op",
      email: "ops@buckit.test",
      name: "Ops Engineer",
    };
    failWithRevoked = false;
    await recon.resolveDeadLetter({
      organizationId: orgId,
      deadLetterId: dlqItems[0]!.id,
      action: "RETRY",
      actor,
      note: "Reconnected OAuth",
      now,
    });
    expect(deadLetters.get(dlqItems[0]!.id)?.status).toBe("RETRYING");

    const retryOut = await recon.processDueDeadLetters({ now });
    expect(retryOut.resolvedCount).toBe(1);
    expect(deadLetters.get(dlqItems[0]!.id)?.status).toBe("RESOLVED");
    expect(db.state.segments.get(orphanId)?.remoteFileId).toBeNull();
  });
});
