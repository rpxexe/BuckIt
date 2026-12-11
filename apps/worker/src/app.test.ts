import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { createLogger } from "@buckit/logger";
import { describe, expect, it, vi } from "vitest";
import { createWorkerServer } from "./app.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "worker", level: "silent", destination });
}

describe("@buckit/worker", () => {
  it("serves /healthz, /readyz, and /api/inngest placeholder", async () => {
    const checkPostgres = vi.fn().mockResolvedValue({ status: "ok", latencyMs: 2 });
    const server = createWorkerServer({
      logger: createSilentLogger(),
      checkPostgres,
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

      const inngest = await fetch(`http://127.0.0.1:${port}/api/inngest`, { method: "POST" });
      expect(inngest.status).toBe(501);
      expect(await inngest.json()).toMatchObject({ error: "NotImplemented" });

      const missing = await fetch(`http://127.0.0.1:${port}/unknown`);
      expect(missing.status).toBe(404);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
