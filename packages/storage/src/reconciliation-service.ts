import {
  type Prisma,
  type BuckItPrismaClient,
  type DeadLetterOperationType,
  type DeadLetterStatus,
  type OperationalAlert,
  type ReconciliationDeadLetter,
} from "@buckit/db";
import {
  AuditEventRepository,
  ConflictError,
  NotFoundError,
  ValidationError,
  auditActorFields,
  runInTransaction,
  uuidSchema,
  validateInput,
  type AuthenticatedActor,
  type DbClient,
} from "@buckit/identity";
import { redactObjectSecrets, redactStringSecrets, type BuckItLogger } from "@buckit/logger";
import {
  GoogleDriveTransportError,
  ProviderConfigurationError,
  type GoogleDriveDataTransport,
  type ProviderCredentialResolver,
  type S3DataTransport,
} from "@buckit/providers";
import {
  TimeoutError,
  computeJitteredBackoffDelayMs,
  retryWithBackoff,
  type AlertService,
  type TelemetryRegistry,
} from "@buckit/telemetry";
import type { ObjectDataPlaneService, ObjectSegmentWithConnection } from "./object-data-plane-service.js";
import type { BucketStorageService } from "./storage-service.js";

const DEFAULT_STALE_UPLOAD_TTL_MS = 15 * 60 * 1000;
const DEFAULT_ABANDONED_MULTIPART_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_RETRY_ATTEMPTS = 5;

export interface ReconciliationServiceDeps {
  prisma: BuckItPrismaClient;
  dataPlane: ObjectDataPlaneService;
  storageService?: BucketStorageService | undefined;
  credentialResolver?: ProviderCredentialResolver | undefined;
  driveTransport?: GoogleDriveDataTransport | undefined;
  s3Transport?: S3DataTransport | undefined;
  logger: BuckItLogger;
  alerts?: AlertService | undefined;
  metrics?: TelemetryRegistry | undefined;
  auditRepo?: AuditEventRepository | undefined;
  staleUploadTtlMs?: number | undefined;
  abandonedMultipartTtlMs?: number | undefined;
  maxRetryAttempts?: number | undefined;
  retryBaseMs?: number | undefined;
  retryMaxMs?: number | undefined;
}

export interface ReconciliationRunSummary {
  reconciledIncompleteCount: number;
  verifiedCommittedCount: number;
  cleanedOrphanSegmentsCount: number;
  abortedMultipartsCount: number;
  reclaimedReservationsCount: number;
  deadLetterRetriedCount: number;
  deadLetterResolvedCount: number;
  deadLetterEscalatedCount: number;
}

function classifyError(error: unknown): { code: string; message: string; retriable: boolean } {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = redactStringSecrets(rawMessage).slice(0, 1000);

  if (error instanceof ProviderConfigurationError) {
    return { code: error.code, message, retriable: false };
  }
  if (error instanceof GoogleDriveTransportError) {
    const authPermanent = error.code === "OAUTH_REVOKED" || error.code === "OAUTH_TOKEN_INVALID";
    return {
      code: error.code,
      message,
      retriable: !authPermanent && (error.httpStatus === 429 || error.httpStatus >= 500),
    };
  }
  if (error instanceof TimeoutError) {
    return { code: "TIMEOUT", message, retriable: true };
  }
  if (error && typeof error === "object") {
    const obj = error as { code?: unknown; Code?: unknown; name?: unknown; $metadata?: { httpStatusCode?: unknown } };
    const status = obj.$metadata?.httpStatusCode;
    const rawCode = obj.Code ?? obj.code ?? obj.name;
    const code =
      typeof rawCode === "string" || typeof rawCode === "number"
        ? String(rawCode)
        : "RECONCILIATION_ERROR";
    if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return { code, message, retriable: false };
    }
    return { code, message, retriable: true };
  }
  return { code: "RECONCILIATION_ERROR", message, retriable: true };
}

function asMetadataRecord(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, unknown>;
}

export class ReconciliationService {
  private readonly prisma: BuckItPrismaClient;
  private readonly dataPlane: ObjectDataPlaneService;
  private readonly storageService?: BucketStorageService | undefined;
  private readonly credentialResolver?: ProviderCredentialResolver | undefined;
  private readonly driveTransport?: GoogleDriveDataTransport | undefined;
  private readonly s3Transport?: S3DataTransport | undefined;
  private readonly logger: BuckItLogger;
  private readonly alerts?: AlertService | undefined;
  private readonly metrics?: TelemetryRegistry | undefined;
  private readonly auditRepo: AuditEventRepository;
  private readonly staleUploadTtlMs: number;
  private readonly abandonedMultipartTtlMs: number;
  private readonly maxRetryAttempts: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;

  constructor(deps: ReconciliationServiceDeps) {
    this.prisma = deps.prisma;
    this.dataPlane = deps.dataPlane;
    this.storageService = deps.storageService;
    this.credentialResolver = deps.credentialResolver;
    this.driveTransport = deps.driveTransport;
    this.s3Transport = deps.s3Transport;
    this.logger = deps.logger;
    this.alerts = deps.alerts;
    this.metrics = deps.metrics;
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
    this.staleUploadTtlMs = deps.staleUploadTtlMs ?? DEFAULT_STALE_UPLOAD_TTL_MS;
    this.abandonedMultipartTtlMs = deps.abandonedMultipartTtlMs ?? DEFAULT_ABANDONED_MULTIPART_TTL_MS;
    this.maxRetryAttempts = Math.max(1, deps.maxRetryAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS);
    this.retryBaseMs = Math.max(0, deps.retryBaseMs ?? 100);
    this.retryMaxMs = Math.max(this.retryBaseMs, deps.retryMaxMs ?? 2000);
  }

  private async deleteRemoteSegmentWithRetry(seg: ObjectSegmentWithConnection): Promise<void> {
    if (!seg.remoteFileId && !seg.remoteObjectKey) {
      return;
    }
    if (!this.credentialResolver || (!this.driveTransport && !this.s3Transport)) {
      throw new ProviderConfigurationError(
        "Reconciliation remote transports are not configured to purge provider artifacts",
      );
    }

    await retryWithBackoff(
      async () => {
        const runtime = await this.credentialResolver!.resolve(seg.providerConnection);
        if (runtime.providerType === "GOOGLE_DRIVE") {
          if (!seg.remoteFileId) return;
          if (!this.driveTransport) {
            throw new ProviderConfigurationError("Google Drive transport not configured");
          }
          await this.driveTransport.deleteFile({
            accessToken: runtime.credentials.accessToken,
            fileId: seg.remoteFileId,
          });
        } else if (seg.remoteObjectKey) {
          if (!this.s3Transport) {
            throw new ProviderConfigurationError("S3 data transport not configured");
          }
          await this.s3Transport.deleteObject({
            providerType: runtime.providerType,
            config: runtime.config,
            credentials: runtime.credentials,
            key: seg.remoteObjectKey,
          });
        }
      },
      {
        operation: "reconcile.deleteRemoteSegment",
        maxAttempts: 3,
        baseDelayMs: this.retryBaseMs,
        maxDelayMs: this.retryMaxMs,
        shouldRetry: (err) => classifyError(err).retriable,
        onRetry: () => {
          this.metrics?.incCounter(
            "buckit_provider_retries_total",
            "Bounded provider retry attempts",
            1,
            { operation: "reconcile_delete", providerType: seg.providerConnection.providerType },
          );
        },
      },
    );
  }

  private async recordDeadLetterFailure(params: {
    operationType: DeadLetterOperationType;
    targetKey: string;
    jobName: string;
    organizationId?: string | null | undefined;
    bucketId?: string | null | undefined;
    uploadOperationId?: string | null | undefined;
    objectSegmentId?: string | null | undefined;
    providerConnectionId?: string | null | undefined;
    payload?: Record<string, unknown> | undefined;
    error: unknown;
    now: Date;
  }): Promise<ReconciliationDeadLetter | null> {
    const classified = classifyError(params.error);
    const safePayload = (redactObjectSecrets(params.payload ?? {}) ?? {}) as Prisma.InputJsonValue;

    const existing = await this.prisma.reconciliationDeadLetter.findUnique({
      where: {
        operationType_targetKey: {
          operationType: params.operationType,
          targetKey: params.targetKey,
        },
      },
    });

    const nextAttempts = existing ? existing.attemptCount + 1 : 1;
    const maxAttempts = existing?.maxAttempts ?? this.maxRetryAttempts;
    const exhausted = !classified.retriable || nextAttempts >= maxAttempts;
    const nextStatus: DeadLetterStatus = exhausted ? "PENDING_REVIEW" : "RETRYING";
    const delayMs = computeJitteredBackoffDelayMs({
      attempt: nextAttempts,
      baseDelayMs: 60_000,
      maxDelayMs: 3600_000,
      jitterMode: "equal",
    });
    const nextRetryAt = exhausted ? null : new Date(params.now.getTime() + delayMs);

    const saved = existing
      ? await this.prisma.reconciliationDeadLetter.update({
          where: { id: existing.id },
          data: {
            status: nextStatus,
            attemptCount: nextAttempts,
            lastErrorCode: classified.code,
            lastErrorMessage: classified.message,
            payload: safePayload,
            nextRetryAt,
          },
        })
      : await this.prisma.reconciliationDeadLetter.create({
          data: {
            organizationId: params.organizationId ?? null,
            bucketId: params.bucketId ?? null,
            uploadOperationId: params.uploadOperationId ?? null,
            objectSegmentId: params.objectSegmentId ?? null,
            providerConnectionId: params.providerConnectionId ?? null,
            jobName: params.jobName,
            operationType: params.operationType,
            targetKey: params.targetKey,
            status: nextStatus,
            attemptCount: 1,
            maxAttempts,
            lastErrorCode: classified.code,
            lastErrorMessage: classified.message,
            payload: safePayload,
            nextRetryAt,
          },
        });

    this.metrics?.incCounter("buckit_dead_letters_total", "Dead-letter reconciliation items", 1, {
      operationType: params.operationType,
      status: nextStatus,
    });

    if (params.organizationId) {
      await this.auditRepo
        .record(this.prisma, {
          organizationId: params.organizationId,
          actorUserId: null,
          actorSessionId: null,
          ipAddress: null,
          userAgent: "buckit-worker",
          requestId: null,
          action: "reconciliation.dead_letter_recorded",
          targetType: "reconciliation_dead_letter",
          targetId: saved.id,
          metadata: {
            operationType: params.operationType,
            status: nextStatus,
            attemptCount: saved.attemptCount,
            errorCode: classified.code,
          },
        })
        .catch(() => {});
    }

    if (exhausted) {
      await this.alerts?.emitAlert({
        organizationId: params.organizationId ?? null,
        severity: "CRITICAL",
        category: "DEAD_LETTER",
        title: `Manual review required: ${params.operationType}`,
        message: `Target ${params.targetKey} exhausted ${saved.attemptCount}/${maxAttempts} attempts (${classified.code}): ${classified.message}`,
        sourceService: "worker",
        dedupeKey: `dlq:${params.operationType}:${params.targetKey}`,
        metadata: {
          deadLetterId: saved.id,
          operationType: params.operationType,
          uploadOperationId: params.uploadOperationId ?? null,
          objectSegmentId: params.objectSegmentId ?? null,
          errorCode: classified.code,
        },
      });
    }

    return saved;
  }

  private async markDeadLetterResolvedIfPresent(
    operationType: DeadLetterOperationType,
    targetKey: string,
    note: string,
    now: Date,
  ): Promise<boolean> {
    const existing = await this.prisma.reconciliationDeadLetter.findUnique({
      where: { operationType_targetKey: { operationType, targetKey } },
    });
    if (!existing || existing.status === "RESOLVED" || existing.status === "DISMISSED") {
      return false;
    }
    await this.prisma.reconciliationDeadLetter.update({
      where: { id: existing.id },
      data: {
        status: "RESOLVED",
        nextRetryAt: null,
        resolutionNote: note,
        resolvedAt: now,
      },
    });
    return true;
  }

  /**
   * Reconciles incomplete uploads (stale INITIATED/RESERVED/UPLOADING/PROVIDER_STORED/COMMITTING
   * and RECONCILIATION_REQUIRED). Never marks an object complete unless manifest and provider writes verify.
   */
  async reconcileIncompleteOperations(
    options: { organizationId?: string | undefined; now?: Date | undefined; limit?: number | undefined } = {},
  ): Promise<{ reconciledCount: number; verifiedCommittedCount: number; failedCleanupCount: number }> {
    const now = options.now ?? new Date();
    const staleBefore = new Date(now.getTime() - this.staleUploadTtlMs);
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));

    this.metrics?.incCounter("buckit_reconciliation_runs_total", "Reconciliation sweep runs", 1, {
      phase: "incomplete_operations",
    });

    const candidates = await this.prisma.uploadOperation.findMany({
      where: {
        ...(options.organizationId ? { organizationId: options.organizationId } : {}),
        OR: [
          { status: "RECONCILIATION_REQUIRED" },
          {
            uploadMode: "SINGLE",
            status: { in: ["INITIATED", "RESERVED", "UPLOADING", "PROVIDER_STORED", "COMMITTING"] },
            updatedAt: { lte: staleBefore },
          },
        ],
      },
      orderBy: { updatedAt: "asc" },
      take: limit,
    });

    let reconciledCount = 0;
    let verifiedCommittedCount = 0;
    let failedCleanupCount = 0;

    for (const candidate of candidates) {
      const result = await this.reconcileSingleUploadOperation(candidate.id, candidate.organizationId, now);
      if (result === "verified_committed") {
        verifiedCommittedCount += 1;
      } else if (result === "cleaned") {
        reconciledCount += 1;
      } else if (result === "dead_lettered") {
        failedCleanupCount += 1;
      }
    }

    return { reconciledCount, verifiedCommittedCount, failedCleanupCount };
  }

  private async reconcileSingleUploadOperation(
    uploadOperationId: string,
    organizationId: string,
    now: Date,
  ): Promise<"verified_committed" | "cleaned" | "dead_lettered" | "skipped"> {
    const op = await this.prisma.uploadOperation.findUnique({
      where: { id_organizationId: { id: uploadOperationId, organizationId } },
      include: {
        segments: { include: { providerConnection: true }, orderBy: { segmentIndex: "asc" } },
        storageReservations: { orderBy: { id: "asc" } },
      },
    });
    if (
      !op ||
      op.status === "COMPLETED" ||
      op.status === "FAILED" ||
      op.status === "ABORTED"
    ) {
      return "skipped";
    }

    // If COMMITTING, only confirm completion if an ACTIVE StorageObject ALREADY references this upload
    // AND every committed segment matches verified remote provider handles.
    if (op.status === "COMMITTING") {
      const committedObj = await this.prisma.storageObject.findUnique({
        where: { bucketId_key: { bucketId: op.bucketId, key: op.key } },
      });
      if (
        committedObj &&
        committedObj.status === "ACTIVE" &&
        committedObj.latestUploadOperationId === op.id
      ) {
        const committedSegs = op.segments.filter(
          (s) =>
            s.objectId === committedObj.id &&
            s.version === committedObj.currentVersion &&
            s.status === "COMMITTED" &&
            (s.remoteFileId !== null || s.remoteObjectKey !== null),
        );
        const totalSegBytes = committedSegs.reduce((sum, s) => sum + s.sizeBytes, 0n);
        if (committedSegs.length > 0 && totalSegBytes === committedObj.sizeBytes) {
          await runInTransaction(this.prisma, async (tx) => {
            await tx.uploadOperation.update({
              where: { id_organizationId: { id: op.id, organizationId: op.organizationId } },
              data: { status: "COMPLETED", completedAt: op.completedAt ?? now },
            });
            for (const r of op.storageReservations) {
              if (r.status === "ACTIVE") {
                await tx.storageReservation.updateMany({
                  where: { id: r.id, status: "ACTIVE" },
                  data: { status: "COMMITTED", committedAt: now },
                });
              }
            }
          });
          this.metrics?.incCounter(
            "buckit_reconciliation_items_total",
            "Reconciled items processed",
            1,
            { kind: "committing_verified" },
          );
          return "verified_committed";
        }
      }
    }

    // Delete any remote artifacts written by incomplete / rolled-back segments
    const segmentsWithRemote = op.segments.filter((s) => s.remoteFileId || s.remoteObjectKey);
    let lastCleanupError: unknown;
    let remainingRemoteCount = 0;

    for (const seg of segmentsWithRemote) {
      try {
        await this.deleteRemoteSegmentWithRetry(seg);
        await this.prisma.objectSegment.update({
          where: { id: seg.id },
          data: { status: "FAILED", isCurrent: false, remoteFileId: null, remoteObjectKey: null },
        });
      } catch (err) {
        lastCleanupError = err;
        remainingRemoteCount += 1;
      }
    }

    if (remainingRemoteCount > 0) {
      await this.prisma.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: op.organizationId } },
        data: {
          status: "RECONCILIATION_REQUIRED",
          failureCode: classifyError(lastCleanupError).code,
          failureMessage: classifyError(lastCleanupError).message,
        },
      });
      await this.recordDeadLetterFailure({
        operationType: "INCOMPLETE_UPLOAD",
        targetKey: `upload:${op.id}`,
        jobName: "reconcileIncompleteOperations",
        organizationId: op.organizationId,
        bucketId: op.bucketId,
        uploadOperationId: op.id,
        payload: { key: op.key, status: op.status, remainingRemoteCount },
        error: lastCleanupError,
        now,
      });
      return "dead_lettered";
    }

    await runInTransaction(this.prisma, async (tx) => {
      await tx.objectSegment.updateMany({
        where: { uploadOperationId: op.id },
        data: { status: "FAILED", isCurrent: false },
      });

      await this.releaseActiveReservationsInTx(tx, op.organizationId, op.storageReservations, now);

      await tx.uploadOperation.update({
        where: { id_organizationId: { id: op.id, organizationId: op.organizationId } },
        data: {
          status: "FAILED",
          failureCode:
            op.status === "INITIATED" || op.status === "RESERVED"
              ? "STALE_UPLOAD_EXPIRED"
              : op.status === "COMMITTING"
                ? "STALE_COMMIT_ROLLED_BACK"
                : "INCOMPLETE_UPLOAD_CLEANED",
          failureMessage:
            op.failureMessage ?? `Reconciled stale upload operation from state ${op.status}`,
        },
      });

      await this.auditRepo.record(tx, {
        organizationId: op.organizationId,
        actorUserId: null,
        actorSessionId: null,
        ipAddress: null,
        userAgent: "buckit-worker",
        requestId: null,
        action: "upload.reconciled_cleaned",
        targetType: "upload_operation",
        targetId: op.id,
        metadata: { previousStatus: op.status, key: op.key },
      });
    });

    await this.markDeadLetterResolvedIfPresent(
      "INCOMPLETE_UPLOAD",
      `upload:${op.id}`,
      "Reconciled incomplete upload and purged remote artifacts",
      now,
    );

    this.metrics?.incCounter("buckit_reconciliation_items_total", "Reconciled items processed", 1, {
      kind: "incomplete_cleaned",
    });

    return "cleaned";
  }

  /**
   * Purges orphan ObjectSegments that still hold remote Drive fileIds or S3 object keys.
   */
  async cleanupOrphanProviderFiles(
    options: { organizationId?: string | undefined; now?: Date | undefined; limit?: number | undefined } = {},
  ): Promise<{ purgedCount: number; deadLetteredCount: number }> {
    const now = options.now ?? new Date();
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));

    this.metrics?.incCounter("buckit_reconciliation_runs_total", "Reconciliation sweep runs", 1, {
      phase: "orphan_cleanup",
    });

    const segments = await this.prisma.objectSegment.findMany({
      where: {
        ...(options.organizationId ? { organizationId: options.organizationId } : {}),
        isCurrent: false,
        status: { in: ["ORPHANED", "FAILED", "SUPERSEDED"] },
        OR: [{ remoteFileId: { not: null } }, { remoteObjectKey: { not: null } }],
      },
      include: { providerConnection: true },
      take: limit,
    });

    let purgedCount = 0;
    let deadLetteredCount = 0;

    for (const seg of segments) {
      try {
        await this.deleteRemoteSegmentWithRetry(seg);
        await this.prisma.objectSegment.update({
          where: { id: seg.id },
          data: {
            status: seg.status === "SUPERSEDED" ? "SUPERSEDED" : "FAILED",
            remoteFileId: null,
            remoteObjectKey: null,
          },
        });
        await this.markDeadLetterResolvedIfPresent(
          "ORPHAN_SEGMENT",
          `segment:${seg.id}`,
          "Orphan remote file deleted",
          now,
        );
        purgedCount += 1;
        this.metrics?.incCounter(
          "buckit_reconciliation_items_total",
          "Reconciled items processed",
          1,
          { kind: "orphan_cleaned" },
        );
      } catch (err) {
        deadLetteredCount += 1;
        await this.recordDeadLetterFailure({
          operationType: "ORPHAN_SEGMENT",
          targetKey: `segment:${seg.id}`,
          jobName: "cleanupOrphanProviderFiles",
          organizationId: seg.organizationId,
          bucketId: seg.bucketId,
          uploadOperationId: seg.uploadOperationId,
          objectSegmentId: seg.id,
          providerConnectionId: seg.providerConnectionId,
          payload: {
            remoteFileId: seg.remoteFileId,
            remoteObjectKey: seg.remoteObjectKey,
          },
          error: err,
          now,
        });
      }
    }

    return { purgedCount, deadLetteredCount };
  }

  /**
   * Aborts abandoned MULTIPART upload operations past TTL and deletes all partial remote artifacts.
   */
  async reclaimAbandonedMultiparts(
    options: { organizationId?: string | undefined; now?: Date | undefined; limit?: number | undefined } = {},
  ): Promise<{ abortedCount: number; deadLetteredCount: number }> {
    const now = options.now ?? new Date();
    const abandonedBefore = new Date(now.getTime() - this.abandonedMultipartTtlMs);
    const limit = Math.min(200, Math.max(1, options.limit ?? 50));

    this.metrics?.incCounter("buckit_reconciliation_runs_total", "Reconciliation sweep runs", 1, {
      phase: "abandoned_multiparts",
    });

    const staleMultiparts = await this.prisma.uploadOperation.findMany({
      where: {
        ...(options.organizationId ? { organizationId: options.organizationId } : {}),
        uploadMode: "MULTIPART",
        status: { in: ["INITIATED", "UPLOADING"] },
        updatedAt: { lte: abandonedBefore },
      },
      orderBy: { updatedAt: "asc" },
      take: limit,
    });

    let abortedCount = 0;
    let deadLetteredCount = 0;

    for (const mp of staleMultiparts) {
      const targetKey = `multipart:${mp.id}`;
      try {
        const aborted = await this.dataPlane.abortMultipartUpload(
          {
            organizationId: mp.organizationId,
            bucketId: mp.bucketId,
            key: mp.key,
            uploadOperationId: mp.id,
            accessKeyId: "system:reconciliation",
          },
          now,
        );

        // Also abort native S3 multipart upload if recorded in metadata
        const meta = asMetadataRecord(mp.metadata);
        if (
          typeof meta["remoteMultipartUploadId"] === "string" &&
          typeof meta["remoteObjectKey"] === "string" &&
          typeof meta["remoteProviderConnectionId"] === "string" &&
          this.credentialResolver &&
          this.s3Transport
        ) {
          const conn = await this.prisma.storageProviderConnection.findUnique({
            where: {
              id_organizationId: {
                id: meta["remoteProviderConnectionId"],
                organizationId: mp.organizationId,
              },
            },
          });
          if (conn && conn.providerType !== "GOOGLE_DRIVE") {
            const runtime = await this.credentialResolver.resolve(conn);
            if (runtime.providerType !== "GOOGLE_DRIVE") {
              await retryWithBackoff(
                () =>
                  this.s3Transport!.abortMultipartUpload({
                    providerType: runtime.providerType,
                    config: runtime.config,
                    credentials: runtime.credentials,
                    key: meta["remoteObjectKey"] as string,
                    uploadId: meta["remoteMultipartUploadId"] as string,
                  }),
                {
                  operation: "reconcile.abortNativeMultipart",
                  maxAttempts: 3,
                  baseDelayMs: this.retryBaseMs,
                  maxDelayMs: this.retryMaxMs,
                  shouldRetry: (err) => classifyError(err).retriable,
                },
              );
            }
          }
        }

        for (const seg of aborted.cleanupSegments) {
          await this.deleteRemoteSegmentWithRetry(seg);
          await this.prisma.objectSegment.update({
            where: { id: seg.id },
            data: { status: "FAILED", remoteFileId: null, remoteObjectKey: null },
          });
        }

        await this.markDeadLetterResolvedIfPresent(
          "ABANDONED_MULTIPART",
          targetKey,
          "Abandoned multipart upload aborted and remote artifacts purged",
          now,
        );
        abortedCount += 1;
        this.metrics?.incCounter(
          "buckit_reconciliation_items_total",
          "Reconciled items processed",
          1,
          { kind: "abandoned_multipart_aborted" },
        );
      } catch (err) {
        deadLetteredCount += 1;
        await this.recordDeadLetterFailure({
          operationType: "ABANDONED_MULTIPART",
          targetKey,
          jobName: "reclaimAbandonedMultiparts",
          organizationId: mp.organizationId,
          bucketId: mp.bucketId,
          uploadOperationId: mp.id,
          payload: { key: mp.key },
          error: err,
          now,
        });
      }
    }

    return { abortedCount, deadLetteredCount };
  }

  /**
   * Re-attempts dead-lettered items currently in RETRYING state whose nextRetryAt is due.
   */
  async processDueDeadLetters(
    options: { now?: Date | undefined; limit?: number | undefined } = {},
  ): Promise<{ retriedCount: number; resolvedCount: number; escalatedCount: number }> {
    const now = options.now ?? new Date();
    const limit = Math.min(100, Math.max(1, options.limit ?? 25));

    const dueItems = await this.prisma.reconciliationDeadLetter.findMany({
      where: {
        status: "RETRYING",
        nextRetryAt: { lte: now },
      },
      orderBy: { nextRetryAt: "asc" },
      take: limit,
    });

    let retriedCount = 0;
    let resolvedCount = 0;
    let escalatedCount = 0;

    for (const item of dueItems) {
      retriedCount += 1;
      let outcome: "resolved" | "escalated" | "retrying" = "retrying";

      if (item.operationType === "INCOMPLETE_UPLOAD" && item.uploadOperationId && item.organizationId) {
        const res = await this.reconcileSingleUploadOperation(
          item.uploadOperationId,
          item.organizationId,
          now,
        );
        if (res === "cleaned" || res === "verified_committed" || res === "skipped") {
          await this.markDeadLetterResolvedIfPresent(
            item.operationType,
            item.targetKey,
            "Auto-resolved by dead-letter retry",
            now,
          );
          outcome = "resolved";
        }
      } else if (item.operationType === "ORPHAN_SEGMENT" && item.objectSegmentId) {
        const seg = await this.prisma.objectSegment.findUnique({
          where: { id: item.objectSegmentId },
          include: { providerConnection: true },
        });
        if (!seg || (!seg.remoteFileId && !seg.remoteObjectKey)) {
          await this.markDeadLetterResolvedIfPresent(
            item.operationType,
            item.targetKey,
            "Segment already cleaned",
            now,
          );
          outcome = "resolved";
        } else {
          try {
            await this.deleteRemoteSegmentWithRetry(seg);
            await this.prisma.objectSegment.update({
              where: { id: seg.id },
              data: { status: "FAILED", remoteFileId: null, remoteObjectKey: null },
            });
            await this.markDeadLetterResolvedIfPresent(
              item.operationType,
              item.targetKey,
              "Auto-resolved by dead-letter retry",
              now,
            );
            outcome = "resolved";
          } catch (err) {
            const updated = await this.recordDeadLetterFailure({
              operationType: item.operationType,
              targetKey: item.targetKey,
              jobName: item.jobName,
              organizationId: item.organizationId,
              bucketId: item.bucketId,
              uploadOperationId: item.uploadOperationId,
              objectSegmentId: item.objectSegmentId,
              providerConnectionId: item.providerConnectionId,
              error: err,
              now,
            });
            if (updated?.status === "PENDING_REVIEW") {
              outcome = "escalated";
            }
          }
        }
      } else {
        await this.prisma.reconciliationDeadLetter.update({
          where: { id: item.id },
          data: { status: "PENDING_REVIEW", nextRetryAt: null },
        });
        outcome = "escalated";
      }

      if (outcome === "resolved") {
        resolvedCount += 1;
      } else if (outcome === "escalated") {
        escalatedCount += 1;
      }
    }

    return { retriedCount, resolvedCount, escalatedCount };
  }

  /**
   * Lists dead-letter/manual-review queue items for operators.
   */
  async listDeadLetters(params: {
    organizationId?: string | undefined;
    status?: DeadLetterStatus | undefined;
    limit?: number | undefined;
  }): Promise<ReconciliationDeadLetter[]> {
    return this.prisma.reconciliationDeadLetter.findMany({
      where: {
        ...(params.organizationId !== undefined ? { organizationId: params.organizationId } : {}),
        ...(params.status !== undefined ? { status: params.status } : {}),
      },
      orderBy: { updatedAt: "desc" },
      take: Math.min(200, Math.max(1, params.limit ?? 50)),
    });
  }

  /**
   * Manual operator action on a dead-letter entry: trigger immediate retry, mark resolved, or dismiss.
   */
  async resolveDeadLetter(params: {
    organizationId: string;
    deadLetterId: string;
    action: "RETRY" | "MARK_RESOLVED" | "DISMISS";
    actor: AuthenticatedActor;
    note?: string | undefined;
    now?: Date | undefined;
  }): Promise<ReconciliationDeadLetter> {
    const validId = validateInput(uuidSchema, params.deadLetterId);
    const now = params.now ?? new Date();
    const existing = await this.prisma.reconciliationDeadLetter.findUnique({
      where: { id: validId },
    });
    if (!existing || existing.organizationId !== params.organizationId) {
      throw new NotFoundError("Dead-letter item not found");
    }

    if (params.action === "RETRY") {
      if (existing.status === "RESOLVED" || existing.status === "DISMISSED") {
        throw new ConflictError("Cannot retry an already resolved dead-letter item");
      }
      const next = await this.prisma.reconciliationDeadLetter.update({
        where: { id: existing.id },
        data: {
          status: "RETRYING",
          nextRetryAt: now,
          resolutionNote: params.note ?? "Manual operator retry scheduled",
        },
      });
      await this.auditRepo.record(this.prisma, {
        ...auditActorFields(params.actor),
        organizationId: params.organizationId,
        action: "reconciliation.dead_letter_retried",
        targetType: "reconciliation_dead_letter",
        targetId: existing.id,
        metadata: { operationType: existing.operationType, note: params.note ?? null },
      });
      return next;
    }

    if (params.note !== undefined && params.note.length > 500) {
      throw new ValidationError([{ path: "note", message: "Resolution note exceeds 500 chars" }]);
    }

    const finalStatus: DeadLetterStatus = params.action === "MARK_RESOLVED" ? "RESOLVED" : "DISMISSED";
    const updated = await this.prisma.reconciliationDeadLetter.update({
      where: { id: existing.id },
      data: {
        status: finalStatus,
        nextRetryAt: null,
        resolvedById: params.actor.userId,
        resolutionNote: params.note ?? `Operator marked as ${finalStatus}`,
        resolvedAt: now,
      },
    });

    await this.auditRepo.record(this.prisma, {
      ...auditActorFields(params.actor),
      organizationId: params.organizationId,
      action: "reconciliation.dead_letter_resolved",
      targetType: "reconciliation_dead_letter",
      targetId: existing.id,
      metadata: {
        action: params.action,
        status: finalStatus,
        note: params.note ?? null,
      },
    });

    return updated;
  }

  /**
   * Emits a worker job dead-letter + critical alert when Inngest exhausts retries (`onFailure` hook).
   */
  async recordInngestDeadLetter(params: {
    jobName: string;
    targetKey: string;
    organizationId?: string | null | undefined;
    operationType?: DeadLetterOperationType | undefined;
    error: unknown;
    payload?: Record<string, unknown> | undefined;
    now?: Date | undefined;
  }): Promise<{ deadLetter: ReconciliationDeadLetter | null; alert: OperationalAlert | null }> {
    const now = params.now ?? new Date();
    const classified = classifyError(params.error);
    const opType = params.operationType ?? "QUOTA_REFRESH";
    const deadLetter = await this.prisma.reconciliationDeadLetter.upsert({
      where: {
        operationType_targetKey: {
          operationType: opType,
          targetKey: params.targetKey,
        },
      },
      create: {
        organizationId: params.organizationId ?? null,
        jobName: params.jobName,
        operationType: opType,
        targetKey: params.targetKey,
        status: "PENDING_REVIEW",
        attemptCount: this.maxRetryAttempts,
        maxAttempts: this.maxRetryAttempts,
        lastErrorCode: classified.code,
        lastErrorMessage: classified.message,
        payload: (redactObjectSecrets(params.payload ?? {}) ?? {}),
      },
      update: {
        status: "PENDING_REVIEW",
        lastErrorCode: classified.code,
        lastErrorMessage: classified.message,
        payload: (redactObjectSecrets(params.payload ?? {}) ?? {}),
        nextRetryAt: null,
      },
    });

    const alert =
      (await this.alerts?.emitAlert({
        organizationId: params.organizationId ?? null,
        severity: "CRITICAL",
        category: "DEAD_LETTER",
        title: `Worker job ${params.jobName} exhausted retries`,
        message: `${params.targetKey} moved to manual review (${classified.code}): ${classified.message}`,
        sourceService: "worker",
        dedupeKey: `worker-dlq:${params.jobName}:${params.targetKey}`,
        metadata: {
          deadLetterId: deadLetter.id,
          operationType: opType,
          recordedAt: now.toISOString(),
        },
      })) ?? null;

    this.logger.error(
      { jobName: params.jobName, targetKey: params.targetKey, errorCode: classified.code },
      "Inngest job moved to reconciliation dead-letter queue",
    );

    return { deadLetter, alert };
  }

  /**
   * Executes a complete pass across incomplete uploads, orphan remote files,
   * abandoned multiparts, expired reservations, and due dead-letter retries.
   */
  async runFullReconciliation(
    options: { organizationId?: string | undefined; now?: Date | undefined; limit?: number | undefined } = {},
  ): Promise<ReconciliationRunSummary> {
    const now = options.now ?? new Date();
    const reservationRes = this.storageService
      ? await this.storageService.reclaimExpiredStorageReservations(now, options.limit)
      : { reclaimedCount: 0 };
    const incomplete = await this.reconcileIncompleteOperations(options);
    const orphans = await this.cleanupOrphanProviderFiles(options);
    const multiparts = await this.reclaimAbandonedMultiparts(options);
    const deadLetters = await this.processDueDeadLetters({ now, limit: options.limit });

    const summary: ReconciliationRunSummary = {
      reconciledIncompleteCount: incomplete.reconciledCount,
      verifiedCommittedCount: incomplete.verifiedCommittedCount,
      cleanedOrphanSegmentsCount: orphans.purgedCount,
      abortedMultipartsCount: multiparts.abortedCount,
      reclaimedReservationsCount: reservationRes.reclaimedCount,
      deadLetterRetriedCount: deadLetters.retriedCount,
      deadLetterResolvedCount: deadLetters.resolvedCount,
      deadLetterEscalatedCount:
        incomplete.failedCleanupCount +
        orphans.deadLetteredCount +
        multiparts.deadLetteredCount +
        deadLetters.escalatedCount,
    };

    this.logger.info({ ...summary }, "completed full reconciliation pass");
    return summary;
  }

  private async releaseActiveReservationsInTx(
    tx: DbClient,
    organizationId: string,
    reservations: ReadonlyArray<{ id: string; providerConnectionId: string; reservedBytes: bigint; status: string }>,
    now: Date,
  ): Promise<void> {
    for (const resv of reservations) {
      if (resv.status !== "ACTIVE") continue;
      const claimed = await tx.storageReservation.updateMany({
        where: { id: resv.id, status: "ACTIVE" },
        data: { status: "RELEASED", releasedAt: now },
      });
      if (claimed.count > 0) {
        const conn = await tx.storageProviderConnection.findUnique({
          where: { id_organizationId: { id: resv.providerConnectionId, organizationId } },
        });
        if (conn) {
          const nextReserved =
            conn.reservedBytes > resv.reservedBytes ? conn.reservedBytes - resv.reservedBytes : 0n;
          await tx.storageProviderConnection.update({
            where: { id_organizationId: { id: conn.id, organizationId } },
            data: { reservedBytes: nextReserved },
          });
        }
      }
    }
  }
}
