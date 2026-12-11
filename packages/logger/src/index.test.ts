import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createLogger,
  getCurrentRequestId,
  redactStringSecrets,
  resolveRequestId,
  runWithRequestContext,
} from "./index.js";

function createMemoryDestination() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      lines.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      callback();
    },
  });
  return { stream, lines };
}

describe("@buckit/logger", () => {
  it("accepts safe incoming request IDs and replaces unsafe or missing ones", () => {
    expect(resolveRequestId("req_abc-123.45")).toBe("req_abc-123.45");
    expect(resolveRequestId(["first-id", "second-id"])).toBe("first-id");

    const generatedFromEmpty = resolveRequestId(undefined);
    expect(generatedFromEmpty).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const generatedFromBad = resolveRequestId("bad\r\ninjection");
    expect(generatedFromBad).not.toContain("\r");
    expect(generatedFromBad).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it("redacts sensitive fields, headers, and error URLs", () => {
    const { stream, lines } = createMemoryDestination();
    const logger = createLogger({
      service: "test-service",
      level: "info",
      destination: stream,
    });

    const err = new Error(
      "Failed connecting to postgres://admin:topsecret@localhost:5432/buckit with Bearer mytok123",
    );

    runWithRequestContext({ requestId: "req-42" }, () => {
      expect(getCurrentRequestId()).toBe("req-42");
      logger.error(
        {
          secretAccessKey: "super-secret-key",
          req: {
            headers: {
              authorization: "AWS4-HMAC-SHA256 Credential=AKIA123/...",
              cookie: "session=xyz",
            },
          },
          err,
        },
        "request failed",
      );
    });

    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(parsed.service).toBe("test-service");
    expect(parsed.requestId).toBe("req-42");
    expect(parsed.secretAccessKey).toBe("[REDACTED]");

    const req = parsed.req as { headers: Record<string, unknown> };
    expect(req.headers.authorization).toBe("[REDACTED]");
    expect(req.headers.cookie).toBe("[REDACTED]");

    const loggedErr = parsed.err as { message: string; stack?: string };
    expect(loggedErr.message).not.toContain("topsecret");
    expect(loggedErr.message).not.toContain("mytok123");
    expect(loggedErr.message).toContain("[REDACTED]");
  });

  it("redacts signatures and credentials in raw strings", () => {
    const raw =
      "GET /b/k?X-Amz-Credential=AKIAEXAMPLE&X-Amz-Signature=deadbeef123&X-Amz-Security-Token=tok999";
    const redacted = redactStringSecrets(raw);
    expect(redacted).not.toContain("AKIAEXAMPLE");
    expect(redacted).not.toContain("deadbeef123");
    expect(redacted).not.toContain("tok999");
  });
});
