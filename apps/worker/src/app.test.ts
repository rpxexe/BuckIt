import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { createBuckItInngestClient } from "@buckit/inngest-events";
import { createLogger } from "@buckit/logger";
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
  executeReclaimExpiredReservations,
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
      expect(introspection.function_count).toBe(3);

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
});
