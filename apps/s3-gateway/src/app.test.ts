import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { createLogger } from "@buckit/logger";
import { describe, expect, it } from "vitest";
import { createS3GatewayServer } from "./app.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "s3-gateway", level: "silent", destination });
}

describe("@buckit/s3-gateway", () => {
  it("serves /healthz, /readyz, and 501 for storage endpoints in Phase 1", async () => {
    const server = createS3GatewayServer({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const health = await fetch(`http://127.0.0.1:${port}/healthz`, {
        headers: { "x-request-id": "s3-req-1" },
      });
      expect(health.status).toBe(200);
      expect(health.headers.get("x-request-id")).toBe("s3-req-1");
      expect(await health.json()).toMatchObject({ status: "ok", service: "s3-gateway" });

      const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
      expect(ready.status).toBe(200);

      const unimpl = await fetch(`http://127.0.0.1:${port}/my-bucket/object.txt`);
      expect(unimpl.status).toBe(501);
      expect(unimpl.headers.get("content-type")).toBe("application/xml; charset=utf-8");
      expect(unimpl.headers.get("x-amz-request-id")).toBeTruthy();
      expect(await unimpl.text()).toContain("<Code>NotImplemented</Code>");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
