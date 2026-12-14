import type { BuckItPrismaClient } from "@buckit/db";
import {
  driveRefreshRequestedEvent,
  reconciliationRunRequestedEvent,
  type BuckItInngestClient,
  type DriveRefreshRequestedData,
  type ReconciliationRunRequestedData,
} from "@buckit/inngest-events";
import type { BuckItLogger } from "@buckit/logger";
import type { UsageMeteringService } from "@buckit/metering";
import {
  ProviderConfigurationError,
  ProviderOperationError,
  type GoogleDriveDataTransport,
  type ProviderConnectionService,
  type ProviderCredentialResolver,
  type S3DataTransport,
  type StoragePoolService,
} from "@buckit/providers";
import type {
  BucketLifecycleService,
  BucketStorageService,
  ObjectDataPlaneService,
  ReconciliationService,
} from "@buckit/storage";
import type { AlertService, ServiceTelemetry } from "@buckit/telemetry";
import { NonRetriableError, RetryAfterError, cron } from "inngest";

export async function executeRefreshSingleAccount(
  providerService: ProviderConnectionService,
  data: DriveRefreshRequestedData,
  logger: BuckItLogger,
): Promise<{ status: "refreshed" | "skipped"; reason?: string | undefined }> {
  try {
    const result = await providerService.systemRefreshDriveAccount({
      organizationId: data.organizationId,
      connectionId: data.connectionId,
    });

    if (result.skipped) {
      return { status: "skipped", reason: result.reason };
    }
    return { status: "refreshed" };
  } catch (error) {
    if (error instanceof ProviderConfigurationError) {
      throw new NonRetriableError(error.message);
    }
    if (error instanceof ProviderOperationError) {
      if (error.code === "OAUTH_REVOKED" || error.code === "OAUTH_TOKEN_INVALID") {
        logger.warn(
          {
            organizationId: data.organizationId,
            connectionId: data.connectionId,
            code: error.code,
          },
          "marking Google Drive refresh non-retriable due to revoked or invalid OAuth token",
        );
        throw new NonRetriableError(error.message);
      }
      if (error.code === "RATE_LIMITED") {
        const retryMs = (error.retryAfterSeconds ?? 60) * 1000;
        logger.warn(
          {
            organizationId: data.organizationId,
            connectionId: data.connectionId,
            retryAfterMs: retryMs,
          },
          "Google Drive API rate limited; scheduling RetryAfterError backoff",
        );
        throw new RetryAfterError(error.message, retryMs);
      }
    }
    throw error;
  }
}

export async function executeScheduledDriveRefresh(
  providerService: ProviderConnectionService,
  sendEvents: (
    events: Array<ReturnType<typeof driveRefreshRequestedEvent.create>>,
  ) => Promise<void>,
): Promise<{ queuedCount: number }> {
  const candidates = await providerService.findDriveConnectionsNeedingRefresh();
  if (candidates.length === 0) {
    return { queuedCount: 0 };
  }

  const events = candidates.map((conn) =>
    driveRefreshRequestedEvent.create({
      organizationId: conn.organizationId,
      connectionId: conn.id,
      reason: "scheduled",
    }),
  );

  await sendEvents(events);
  return { queuedCount: events.length };
}

export async function executeReclaimExpiredReservations(
  poolService: StoragePoolService,
  storageService?: BucketStorageService,
): Promise<{ reclaimedCount: number; storageReclaimedCount: number }> {
  const poolResult = await poolService.reclaimExpiredReservations();
  const storageResult = storageService
    ? await storageService.reclaimExpiredStorageReservations()
    : { reclaimedCount: 0 };
  return {
    reclaimedCount: poolResult.reclaimedCount,
    storageReclaimedCount: storageResult.reclaimedCount,
  };
}

export async function executeAggregateUsageEvents(
  meteringService: UsageMeteringService,
  maxBatches = 10,
): Promise<{ processedEvents: number }> {
  let processedEvents = 0;
  for (let i = 0; i < maxBatches; i += 1) {
    const res = await meteringService.aggregatePendingEvents({ batchSize: 500 });
    processedEvents += res.processedEvents;
    if (res.processedEvents < 500) {
      break;
    }
  }
  return { processedEvents };
}

export async function executeLifecycleEvaluation(
  deps: {
    lifecycleService: BucketLifecycleService;
    dataPlane?: ObjectDataPlaneService | undefined;
    credentialResolver?: ProviderCredentialResolver | undefined;
    driveTransport?: GoogleDriveDataTransport | undefined;
    s3Transport?: S3DataTransport | undefined;
  },
  logger: BuckItLogger,
  now = new Date(),
): Promise<{
  bucketsEvaluated: number;
  expiredCurrentCount: number;
  expiredDeleteMarkersCount: number;
  expiredNoncurrentCount: number;
  abortedMultipartCount: number;
  cleanedRemoteSegments: number;
}> {
  const summary = await deps.lifecycleService.evaluateAllDueBuckets(now);
  let cleanedRemoteSegments = 0;

  if (
    summary.cleanupSegments.length > 0 &&
    deps.credentialResolver &&
    deps.driveTransport &&
    deps.s3Transport
  ) {
    const reclaimedByOrg = new Map<
      string,
      Array<{ providerConnectionId: string; sizeBytes: bigint }>
    >();

    for (const seg of summary.cleanupSegments) {
      try {
        const runtime = await deps.credentialResolver.resolve(seg.providerConnection);
        if (runtime.providerType === "GOOGLE_DRIVE" && seg.remoteFileId) {
          await deps.driveTransport.deleteFile({
            accessToken: runtime.credentials.accessToken,
            fileId: seg.remoteFileId,
          });
          cleanedRemoteSegments += 1;
          const list = reclaimedByOrg.get(seg.organizationId) ?? [];
          list.push({ providerConnectionId: seg.providerConnectionId, sizeBytes: seg.sizeBytes });
          reclaimedByOrg.set(seg.organizationId, list);
        } else if (runtime.providerType !== "GOOGLE_DRIVE" && seg.remoteObjectKey) {
          await deps.s3Transport.deleteObject({
            providerType: runtime.providerType,
            config: runtime.config,
            credentials: runtime.credentials,
            key: seg.remoteObjectKey,
          });
          cleanedRemoteSegments += 1;
        }
      } catch (err) {
        logger.warn(
          { err, segmentId: seg.id, bucketId: seg.bucketId },
          "failed deleting remote segment during lifecycle expiration",
        );
      }
    }

    if (deps.dataPlane) {
      for (const [orgId, driveSegs] of reclaimedByOrg.entries()) {
        await deps.dataPlane
          .reclaimDriveQuotaForDeletedSegments(orgId, driveSegs)
          .catch((err: unknown) => {
            logger.warn({ err, orgId }, "failed reclaiming Drive quota after lifecycle cleanup");
          });
      }
    }
  }

  return {
    bucketsEvaluated: summary.bucketsEvaluated,
    expiredCurrentCount: summary.expiredCurrentCount,
    expiredDeleteMarkersCount: summary.expiredDeleteMarkersCount,
    expiredNoncurrentCount: summary.expiredNoncurrentCount,
    abortedMultipartCount: summary.abortedMultipartCount,
    cleanedRemoteSegments,
  };
}

export async function executeQuotaDriftCheck(
  prisma: BuckItPrismaClient,
  meteringService: UsageMeteringService,
  alerts?: AlertService,
  logger?: BuckItLogger,
): Promise<{ checkedOrganizations: number; driftCount: number }> {
  const orgs = await prisma.organization.findMany({
    where: { status: "ACTIVE" },
    select: { id: true },
    take: 100,
    orderBy: { createdAt: "asc" },
  });

  let driftCount = 0;
  for (const org of orgs) {
    try {
      const report = await meteringService.reconcileOrganization(null, org.id, {
        granularity: "DAILY",
        repair: false,
      });
      if (!report.healthy) {
        driftCount += 1;
        await alerts?.emitAlert({
          organizationId: org.id,
          severity: "WARNING",
          category: "QUOTA_DRIFT",
          title: "Storage usage metering drift detected",
          message: `Organization ${org.id} has ${report.drifts.length} metering drift item(s)`,
          sourceService: "worker",
          dedupeKey: `quota-drift:${org.id}`,
          metadata: { drifts: report.drifts.slice(0, 10) },
        });
      }
    } catch (err) {
      logger?.warn({ err, organizationId: org.id }, "failed running scheduled quota drift check");
    }
  }

  return { checkedOrganizations: orgs.length, driftCount };
}

export async function executeReconciliationScope(
  reconciliationService: ReconciliationService,
  data: ReconciliationRunRequestedData,
  now = new Date(),
) {
  const scope = data.scope ?? "all";
  if (scope === "incomplete_uploads") {
    return reconciliationService.reconcileIncompleteOperations({
      organizationId: data.organizationId,
      now,
    });
  }
  if (scope === "orphans") {
    return reconciliationService.cleanupOrphanProviderFiles({
      organizationId: data.organizationId,
      now,
    });
  }
  if (scope === "abandoned_multiparts") {
    return reconciliationService.reclaimAbandonedMultiparts({
      organizationId: data.organizationId,
      now,
    });
  }
  if (scope === "dead_letters") {
    return reconciliationService.processDueDeadLetters({ now });
  }
  return reconciliationService.runFullReconciliation({
    organizationId: data.organizationId,
    now,
  });
}

export interface CreateWorkerFunctionsOptions {
  inngest: BuckItInngestClient;
  providerService: ProviderConnectionService;
  poolService: StoragePoolService;
  storageService?: BucketStorageService | undefined;
  meteringService?: UsageMeteringService | undefined;
  lifecycleService?: BucketLifecycleService | undefined;
  reconciliationService?: ReconciliationService | undefined;
  dataPlane?: ObjectDataPlaneService | undefined;
  credentialResolver?: ProviderCredentialResolver | undefined;
  driveTransport?: GoogleDriveDataTransport | undefined;
  s3Transport?: S3DataTransport | undefined;
  telemetry?: ServiceTelemetry | undefined;
  alerts?: AlertService | undefined;
  prisma?: BuckItPrismaClient | undefined;
  logger: BuckItLogger;
}

export function createWorkerFunctions(options: CreateWorkerFunctionsOptions) {
  const scheduledDriveRefreshFn = options.inngest.createFunction(
    {
      id: "providers-gdrive-scheduled-refresh",
      retries: 2,
      triggers: [cron("*/15 * * * *")],
    },
    async ({ step }) => {
      const candidates = await step.run("find-stale-drive-accounts", () =>
        options.providerService.findDriveConnectionsNeedingRefresh(),
      );

      if (candidates.length === 0) {
        return { queuedCount: 0 };
      }

      const events = candidates.map((conn) =>
        driveRefreshRequestedEvent.create({
          organizationId: conn.organizationId,
          connectionId: conn.id,
          reason: "scheduled",
        }),
      );

      await step.sendEvent("dispatch-drive-refresh-events", events);
      return { queuedCount: events.length };
    },
  );

  const refreshSingleDriveAccountFn = options.inngest.createFunction(
    {
      id: "providers-gdrive-refresh-account",
      retries: 4,
      concurrency: [{ limit: 1, key: "event.data.connectionId" }],
      triggers: [driveRefreshRequestedEvent],
      onFailure: async ({ event, error }) => {
        const rawEvent = (event.data as { event?: { data?: unknown } } | undefined)?.event;
        const failedData = (rawEvent?.data ?? {}) as Partial<DriveRefreshRequestedData>;
        const connectionId = failedData.connectionId ?? "unknown";
        if (options.reconciliationService) {
          await options.reconciliationService.recordInngestDeadLetter({
            jobName: "providers-gdrive-refresh-account",
            targetKey: `connection:${connectionId}`,
            organizationId: failedData.organizationId,
            operationType: "QUOTA_REFRESH",
            error,
            payload: { reason: failedData.reason, connectionId },
          });
        } else {
          await options.alerts?.emitAlert({
            organizationId: failedData.organizationId,
            severity: "CRITICAL",
            category: "DEAD_LETTER",
            title: "Drive refresh job exhausted retries",
            message: error instanceof Error ? error.message : String(error),
            sourceService: "worker",
            dedupeKey: `worker-dlq:gdrive-refresh:${connectionId}`,
          });
        }
      },
    },
    async ({ event, step }) => {
      return step.run("refresh-drive-account", () =>
        executeRefreshSingleAccount(options.providerService, event.data, options.logger),
      );
    },
  );

  const reclaimExpiredReservationsFn = options.inngest.createFunction(
    {
      id: "pools-reclaim-expired-reservations",
      retries: 2,
      triggers: [cron("*/5 * * * *")],
    },
    async ({ step }) => {
      return step.run("reclaim-expired-reservations", () =>
        executeReclaimExpiredReservations(options.poolService, options.storageService),
      );
    },
  );

  const aggregateUsageFn = options.meteringService
    ? (() => {
        const metering = options.meteringService;
        return options.inngest.createFunction(
          {
            id: "metering-aggregate-usage-events",
            retries: 2,
            triggers: [cron("*/5 * * * *")],
          },
          async ({ step }) => {
            return step.run("aggregate-pending-usage-events", () =>
              executeAggregateUsageEvents(metering),
            );
          },
        );
      })()
    : undefined;

  const lifecycleFn = options.lifecycleService
    ? (() => {
        const lifecycleService = options.lifecycleService;
        return options.inngest.createFunction(
          {
            id: "buckets-evaluate-lifecycle",
            retries: 2,
            triggers: [cron("0 * * * *")],
          },
          async ({ step }) => {
            return step.run("evaluate-bucket-lifecycle-rules", () =>
              executeLifecycleEvaluation(
                {
                  lifecycleService,
                  dataPlane: options.dataPlane,
                  credentialResolver: options.credentialResolver,
                  driveTransport: options.driveTransport,
                  s3Transport: options.s3Transport,
                },
                options.logger,
              ),
            );
          },
        );
      })()
    : undefined;

  const reconciliationFns = options.reconciliationService
    ? (() => {
        const recon = options.reconciliationService;
        const onReconcileFailure =
          (jobName: string, opType: "INCOMPLETE_UPLOAD" | "ORPHAN_SEGMENT" | "ABANDONED_MULTIPART" | "QUOTA_REFRESH") =>
          async ({ error }: { error: unknown }) => {
            await recon.recordInngestDeadLetter({
              jobName,
              targetKey: `job:${jobName}`,
              operationType: opType,
              error,
            });
          };

        const incompleteFn = options.inngest.createFunction(
          {
            id: "reconciliation-incomplete-operations",
            retries: 3,
            triggers: [cron("*/5 * * * *")],
            onFailure: onReconcileFailure("reconciliation-incomplete-operations", "INCOMPLETE_UPLOAD"),
          },
          async ({ step }) =>
            step.run("reconcile-incomplete-uploads", () => recon.reconcileIncompleteOperations()),
        );

        const orphanCleanupFn = options.inngest.createFunction(
          {
            id: "reconciliation-orphan-cleanup",
            retries: 3,
            triggers: [cron("*/10 * * * *")],
            onFailure: onReconcileFailure("reconciliation-orphan-cleanup", "ORPHAN_SEGMENT"),
          },
          async ({ step }) =>
            step.run("cleanup-orphan-provider-files", () => recon.cleanupOrphanProviderFiles()),
        );

        const abandonedMultipartFn = options.inngest.createFunction(
          {
            id: "reconciliation-abandoned-multiparts",
            retries: 3,
            triggers: [cron("*/15 * * * *")],
            onFailure: onReconcileFailure("reconciliation-abandoned-multiparts", "ABANDONED_MULTIPART"),
          },
          async ({ step }) =>
            step.run("reclaim-abandoned-multiparts", () => recon.reclaimAbandonedMultiparts()),
        );

        const deadLetterRetryFn = options.inngest.createFunction(
          {
            id: "reconciliation-dead-letter-retry",
            retries: 2,
            triggers: [cron("*/10 * * * *")],
          },
          async ({ step }) =>
            step.run("process-due-dead-letters", () => recon.processDueDeadLetters()),
        );

        const manualRunFn = options.inngest.createFunction(
          {
            id: "reconciliation-run-requested",
            retries: 2,
            triggers: [reconciliationRunRequestedEvent],
          },
          async ({ event, step }) =>
            step.run("run-requested-reconciliation", () =>
              executeReconciliationScope(recon, event.data),
            ),
        );

        return [
          incompleteFn,
          orphanCleanupFn,
          abandonedMultipartFn,
          deadLetterRetryFn,
          manualRunFn,
        ];
      })()
    : [];

  const quotaDriftFn =
    options.meteringService && options.prisma
      ? (() => {
          const metering = options.meteringService;
          const db = options.prisma;
          return options.inngest.createFunction(
            {
              id: "reconciliation-quota-drift-check",
              retries: 2,
              triggers: [cron("0 * * * *")],
            },
            async ({ step }) =>
              step.run("check-usage-quota-drift", () =>
                executeQuotaDriftCheck(db, metering, options.alerts, options.logger),
              ),
          );
        })()
      : undefined;

  return [
    scheduledDriveRefreshFn,
    refreshSingleDriveAccountFn,
    reclaimExpiredReservationsFn,
    ...(aggregateUsageFn ? [aggregateUsageFn] : []),
    ...(lifecycleFn ? [lifecycleFn] : []),
    ...reconciliationFns,
    ...(quotaDriftFn ? [quotaDriftFn] : []),
  ];
}
