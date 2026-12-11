import { Writable } from "node:stream";
import type { PgPool } from "@buckit/db";
import { createLogger } from "@buckit/logger";
import { describe, expect, it, vi } from "vitest";
import { buildDashboardHealthResponse, buildDashboardReadinessResponse } from "./runtime.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "dashboard", level: "silent", destination });
}

describe("@buckit/dashboard runtime", () => {
  it("returns ok health payload with propagated requestId", () => {
    const res = buildDashboardHealthResponse("dash-req-1");
    expect(res.status).toBe(200);
    expect(res.requestId).toBe("dash-req-1");
    expect(res.body).toMatchObject({ status: "ok", service: "dashboard" });
  });

  it("returns 200 on readiness when postgres succeeds and 503 when it fails", async () => {
    const ok = await buildDashboardReadinessResponse("dash-ready-1", {
      logger: createSilentLogger(),
      deps: {
        pool: {} as PgPool,
        checkPostgres: vi.fn().mockResolvedValue({ status: "ok", latencyMs: 1 }),
        close: vi.fn().mockResolvedValue(undefined),
      },
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ status: "ready", service: "dashboard" });

    const fail = await buildDashboardReadinessResponse(null, {
      logger: createSilentLogger(),
      deps: {
        pool: {} as PgPool,
        checkPostgres: vi
          .fn()
          .mockResolvedValue({ status: "error", latencyMs: 5, error: "conn refused" }),
        close: vi.fn().mockResolvedValue(undefined),
      },
    });
    expect(fail.status).toBe(503);
    expect(fail.body).toMatchObject({ status: "not_ready", service: "dashboard" });
  });
});
