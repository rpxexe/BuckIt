import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { createLogger } from "@buckit/logger";
import { describe, expect, it, vi } from "vitest";
import { buildHealthPayload, createNodeOperationalServer, evaluateReadiness } from "./index.js";

function createTestLogger() {
  const lines: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer | string, _enc, cb) {
      lines.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      cb();
    },
  });
  return {
    logger: createLogger({ service: "test-svc", level: "info", destination }),
    lines,
  };
}

describe("@buckit/health", () => {
  it("builds health payload with non-negative uptime", () => {
    const payload = buildHealthPayload("worker", Date.now() - 2500);
    expect(payload.status).toBe("ok");
    expect(payload.service).toBe("worker");
    expect(payload.uptimeSeconds).toBeGreaterThanOrEqual(2);
  });

  it("returns 200 when postgres is ok and redis is skipped", async () => {
    const result = await evaluateReadiness({
      service: "s3-gateway",
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 3 }),
    });

    expect(result.statusCode).toBe(200);
    expect(result.body.status).toBe("ready");
    expect(result.body.checks.postgres.status).toBe("ok");
    expect(result.body.checks.redis.status).toBe("skipped");
  });

  it("returns 503 when postgres fails or configured redis fails", async () => {
    const pgDown = await evaluateReadiness({
      service: "s3-gateway",
      checkPostgres: () =>
        Promise.resolve({ status: "error", latencyMs: 10, error: "connection refused" }),
    });
    expect(pgDown.statusCode).toBe(503);
    expect(pgDown.body.status).toBe("not_ready");

    const redisDown = await evaluateReadiness({
      service: "s3-gateway",
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 2 }),
      checkRedis: () => Promise.resolve({ status: "error", latencyMs: 5, error: "timeout" }),
    });
    expect(redisDown.statusCode).toBe(503);
    expect(redisDown.body.status).toBe("not_ready");
  });

  it("serves /healthz, /readyz, and propagates x-request-id on node operational server", async () => {
    const { logger, lines } = createTestLogger();
    const checkPostgres = vi.fn().mockResolvedValue({ status: "ok", latencyMs: 1 });

    const server = createNodeOperationalServer({
      service: "test-svc",
      logger,
      checkPostgres,
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const healthRes = await fetch(`http://127.0.0.1:${port}/healthz`, {
        headers: { "x-request-id": "req-health-1" },
      });
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get("x-request-id")).toBe("req-health-1");
      const healthJson = (await healthRes.json()) as { status: string; service: string };
      expect(healthJson.status).toBe("ok");
      expect(healthJson.service).toBe("test-svc");

      const readyRes = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(readyRes.status).toBe(200);
      expect(readyRes.headers.get("x-request-id")).toBeTruthy();

      expect(lines.length).toBeGreaterThanOrEqual(2);
      const firstLog = JSON.parse(lines[0] ?? "{}") as { requestId?: string };
      expect(firstLog.requestId).toBe("req-health-1");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
