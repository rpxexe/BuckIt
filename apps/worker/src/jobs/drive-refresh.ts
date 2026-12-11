import {
  driveRefreshRequestedEvent,
  type BuckItInngestClient,
  type DriveRefreshRequestedData,
} from "@buckit/inngest-events";
import type { BuckItLogger } from "@buckit/logger";
import {
  ProviderConfigurationError,
  ProviderOperationError,
  type ProviderConnectionService,
  type StoragePoolService,
} from "@buckit/providers";
import type { BucketStorageService } from "@buckit/storage";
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

export interface CreateWorkerFunctionsOptions {
  inngest: BuckItInngestClient;
  providerService: ProviderConnectionService;
  poolService: StoragePoolService;
  storageService?: BucketStorageService | undefined;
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

  return [scheduledDriveRefreshFn, refreshSingleDriveAccountFn, reclaimExpiredReservationsFn];
}
