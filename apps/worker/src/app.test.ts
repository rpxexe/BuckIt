import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { createBuckItInngestClient } from "@buckit/inngest-events";
import { createLogger } from "@buckit/logger";
import type { ReconciliationService } from "@buckit/storage";
import { createServiceTelemetry } from "@buckit/telemetry";
import {
  ProviderConfigurationError,
  ProviderOperationError,
  type ProviderConnectionService,
  type StoragePoolService,
} from "@buckit/providers";
import { NonRetriableError, RetryAfterError } from "inngest";
import { describe, expect, it, vi } from "vitest";
import { createWorkerServer } from "./app.js";
import {
  executeLifecycleEvaluation,
  executeReclaimExpiredReservations,
  executeReconciliationScope,
  executeRefreshSingleAccount,
  executeScheduledDriveRefresh,
} from "./jobs/drive-refresh.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "worker", level: "silent", destination });
}

describe("@buckit/worker", () => {
  it("serves /healthz, /readyz, and Inngest serve introspection on /api/inngest", async () => {
    const checkPostgres = vi.fn().mockResolvedValue({ status: "ok", latencyMs: 2 });
    const inngest = createBuckItInngestClient({ appId: "buckit-test", isDev: true });
    const server = createWorkerServer({
      logger: createSilentLogger(),
      checkPostgres,
      inngest,
      providerService: {} as ProviderConnectionService,
      poolService: {} as StoragePoolService,
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const health = await fetch(`http://127.0.0.1:${port}/healthz`, {
        headers: { "x-request-id": "wrk-req-1" },
      });
      expect(health.status).toBe(200);
      expect(health.headers.get("x-request-id")).toBe("wrk-req-1");
      expect(await health.json()).toMatchObject({ status: "ok", service: "worker" });

      const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(ready.status).toBe(200);
      expect(await ready.json()).toMatchObject({ status: "ready", service: "worker" });

      const inngestGet = await fetch(`http://127.0.0.1:${port}/api/inngest`);
      expect(inngestGet.status).toBe(200);
      const introspection = (await inngestGet.json()) as {
        function_count?: number;
        app_id?: string;
      };
      expect(introspection.function_count).toBe(4);

      const missing = await fetch(`http://127.0.0.1:${port}/unknown`);
      expect(missing.status).toBe(404);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("classifies revoked OAuth as NonRetriableError, 429 as RetryAfterError, and transient errors as retryable", async () => {
    const logger = createSilentLogger();
    const orgId = "00000000-0000-4000-8000-000000000001";
    const connId = "00000000-0000-4000-8000-000000000002";

    const systemRefreshDriveAccount = vi.fn();
    const providerService = { systemRefreshDriveAccount } as unknown as ProviderConnectionService;

    // 1. Revoked OAuth -> NonRetriableError
    systemRefreshDriveAccount.mockRejectedValueOnce(
      new ProviderOperationError("OAUTH_REVOKED", 401, "token revoked"),
    );
    await expect(
      executeRefreshSingleAccount(
        providerService,
        { organizationId: orgId, connectionId: connId, reason: "scheduled" },
        logger,
      ),
    ).rejects.toBeInstanceOf(NonRetriableError);

    // 2. Missing OAuth server config -> NonRetriableError
    systemRefreshDriveAccount.mockRejectedValueOnce(
      new ProviderConfigurationError("OAuth not configured"),
    );
    await expect(
      executeRefreshSingleAccount(
        providerService,
        { organizationId: orgId, connectionId: connId, reason: "scheduled" },
        logger,
      ),
    ).rejects.toBeInstanceOf(NonRetriableError);

    // 3. 429 Rate Limit -> RetryAfterError
    systemRefreshDriveAccount.mockRejectedValueOnce(
      new ProviderOperationError("RATE_LIMITED", 429, "rate limited", 120),
    );
    await expect(
      executeRefreshSingleAccount(
        providerService,
        { organizationId: orgId, connectionId: connId, reason: "scheduled" },
        logger,
      ),
    ).rejects.toBeInstanceOf(RetryAfterError);

    // 4. Transient 502 -> standard Error (retried by Inngest)
    systemRefreshDriveAccount.mockRejectedValueOnce(
      new ProviderOperationError("DRIVE_API_ERROR", 502, "upstream 502"),
    );
    await expect(
      executeRefreshSingleAccount(
        providerService,
        { organizationId: orgId, connectionId: connId, reason: "scheduled" },
        logger,
      ),
    ).rejects.toBeInstanceOf(ProviderOperationError);

    // 5. Skipped disconnected connection
    systemRefreshDriveAccount.mockResolvedValueOnce({ skipped: true, reason: "DISCONNECTED" });
    await expect(
      executeRefreshSingleAccount(
        providerService,
        { organizationId: orgId, connectionId: connId, reason: "scheduled" },
        logger,
      ),
    ).resolves.toEqual({ status: "skipped", reason: "DISCONNECTED" });
  });

  it("dispatches scheduled Drive refresh events and reclaims expired reservations", async () => {
    const findDriveConnectionsNeedingRefresh = vi.fn().mockResolvedValue([
      {
        id: "00000000-0000-4000-8000-000000000010",
        organizationId: "00000000-0000-4000-8000-000000000001",
      },
    ]);
    const sendEvents = vi.fn().mockResolvedValue(undefined);
    const providerService = {
      findDriveConnectionsNeedingRefresh,
    } as unknown as ProviderConnectionService;

    const scheduled = await executeScheduledDriveRefresh(providerService, sendEvents);
    expect(scheduled.queuedCount).toBe(1);
    expect(sendEvents).toHaveBeenCalledTimes(1);

    const reclaimExpiredReservations = vi.fn().mockResolvedValue({ reclaimedCount: 2 });
    const poolService = { reclaimExpiredReservations } as unknown as StoragePoolService;
    const reclaimExpiredStorageReservations = vi.fn().mockResolvedValue({ reclaimedCount: 3 });
    expect(
      await executeReclaimExpiredReservations(poolService, {
        reclaimExpiredStorageReservations,
      } as never),
    ).toEqual({
      reclaimedCount: 2,
      storageReclaimedCount: 3,
    });
  });

  it("evaluates bucket lifecycle rules and cleans up remote Drive/S3 segments", async () => {
    const logger = createSilentLogger();
    const evaluateAllDueBuckets = vi.fn().mockResolvedValue({
      bucketsEvaluated: 1,
      expiredCurrentCount: 1,
      expiredDeleteMarkersCount: 0,
      expiredNoncurrentCount: 0,
      abortedMultipartCount: 0,
      cleanupSegments: [
        {
          id: "seg-drive-1",
          organizationId: "org-1",
          bucketId: "b-1",
          providerConnectionId: "conn-drive",
          sizeBytes: 128n,
          remoteFileId: "gd-file-1",
          remoteObjectKey: null,
          providerConnection: { id: "conn-drive", providerType: "GOOGLE_DRIVE" },
        },
        {
          id: "seg-s3-1",
          organizationId: "org-1",
          bucketId: "b-1",
          providerConnectionId: "conn-s3",
          sizeBytes: 256n,
          remoteFileId: null,
          remoteObjectKey: "remote/obj-1",
          providerConnection: { id: "conn-s3", providerType: "AWS_S3" },
        },
      ],
    });
    const resolve = vi
      .fn()
      .mockResolvedValueOnce({
        providerType: "GOOGLE_DRIVE",
        credentials: { accessToken: "drive-tok" },
      })
      .mockResolvedValueOnce({
        providerType: "AWS_S3",
        config: { bucket: "remote-b" },
        credentials: { accessKeyId: "ak", secretAccessKey: "sk" },
      });
    const deleteFile = vi.fn().mockResolvedValue(undefined);
    const deleteObject = vi.fn().mockResolvedValue(undefined);
    const reclaimDriveQuotaForDeletedSegments = vi.fn().mockResolvedValue(undefined);

    const res = await executeLifecycleEvaluation(
      {
        lifecycleService: { evaluateAllDueBuckets } as never,
        dataPlane: { reclaimDriveQuotaForDeletedSegments } as never,
        credentialResolver: { resolve } as never,
        driveTransport: { deleteFile } as never,
        s3Transport: { deleteObject } as never,
      },
      logger,
    );

    expect(res).toEqual({
      bucketsEvaluated: 1,
      expiredCurrentCount: 1,
      expiredDeleteMarkersCount: 0,
      expiredNoncurrentCount: 0,
      abortedMultipartCount: 0,
      cleanedRemoteSegments: 2,
    });
    expect(deleteFile).toHaveBeenCalledWith({ accessToken: "drive-tok", fileId: "gd-file-1" });
    expect(deleteObject).toHaveBeenCalledWith(
      expect.objectContaining({ key: "remote/obj-1" }),
    );
    expect(reclaimDriveQuotaForDeletedSegments).toHaveBeenCalledTimes(1);
  });

  it("registers reconciliation Inngest crons, serves /metrics, and executes scoped reconciliation", async () => {
    const checkPostgres = vi.fn().mockResolvedValue({ status: "ok", latencyMs: 1 });
    const inngest = createBuckItInngestClient({ appId: "buckit-recon-test", isDev: true });
    const telemetry = createServiceTelemetry({ service: "worker-test" });
    const runFullReconciliation = vi.fn().mockResolvedValue({
      reconciledIncompleteCount: 2,
      verifiedCommittedCount: 1,
      cleanedOrphanSegmentsCount: 3,
      abortedMultipartsCount: 1,
      reclaimedReservationsCount: 4,
      deadLetterRetriedCount: 0,
      deadLetterResolvedCount: 0,
      deadLetterEscalatedCount: 0,
    });
    const reconService = { runFullReconciliation } as unknown as ReconciliationService;

    const server = createWorkerServer({
      logger: createSilentLogger(),
      checkPostgres,
      inngest,
      telemetry,
      providerService: {} as ProviderConnectionService,
      poolService: {} as StoragePoolService,
      reconciliationService: reconService,
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const introspectionRes = await fetch(`http://127.0.0.1:${port}/api/inngest`);
      expect(introspectionRes.status).toBe(200);
      const info = (await introspectionRes.json()) as { function_count?: number };
      expect(info.function_count).toBeGreaterThanOrEqual(8);

      const scoped = await executeReconciliationScope(reconService, { scope: "all" });
      expect(scoped).toMatchObject({ reconciledIncompleteCount: 2, abortedMultipartsCount: 1 });

      const metricsRes = await fetch(`http://127.0.0.1:${port}/metrics`);
      expect(metricsRes.status).toBe(200);
      expect(await metricsRes.text()).toContain("buckit_http_requests_total");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
