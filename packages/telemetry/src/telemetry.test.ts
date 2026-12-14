import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { createLogger } from "@buckit/logger";
import { describe, expect, it, vi } from "vitest";
import { AlertService } from "./alerts.js";
import {
  TelemetryRegistry,
  BuckItTracer,
  formatTraceparent,
  getActiveTraceContext,
  parseTraceparent,
  toOtlpTracesPayload,
} from "./otel.js";
import { SlidingWindowRateLimiter } from "./rate-limit.js";
import { TimeoutError, computeJitteredBackoffDelayMs, retryWithBackoff, withTimeout } from "./retry.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "telemetry-test", level: "silent", destination });
}

describe("@buckit/telemetry", () => {
  it("computes bounded backoff with jitter and aborts retries cleanly", async () => {
    expect(
      computeJitteredBackoffDelayMs({
        attempt: 3,
        baseDelayMs: 100,
        maxDelayMs: 300,
        jitterMode: "none",
      }),
    ).toBe(300);

    expect(
      computeJitteredBackoffDelayMs({
        attempt: 2,
        baseDelayMs: 100,
        maxDelayMs: 1000,
        jitterMode: "full",
        random: () => 0.5,
      }),
    ).toBe(100);

    let calls = 0;
    const delays: number[] = [];
    const result = await retryWithBackoff(
      () => {
        calls += 1;
        if (calls < 3) return Promise.reject(new Error("transient 503"));
        return Promise.resolve("ok");
      },
      {
        operation: "test-op",
        maxAttempts: 4,
        baseDelayMs: 50,
        maxDelayMs: 500,
        random: () => 0.5,
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
      },
    );
    expect(result).toBe("ok");
    expect(calls).toBe(3);
    expect(delays).toEqual([25, 50]);

    // Exhausted retries
    await expect(
      retryWithBackoff(() => Promise.reject(new Error("always fail")), {
        operation: "exhaust",
        maxAttempts: 2,
        sleep: () => Promise.resolve(),
      }),
    ).rejects.toThrow("always fail");

    // Non-retryable stops immediately
    const nonRetried = vi.fn().mockRejectedValue(new Error("fatal 401"));
    await expect(
      retryWithBackoff(nonRetried, {
        operation: "auth",
        maxAttempts: 5,
        shouldRetry: () => false,
      }),
    ).rejects.toThrow("fatal 401");
    expect(nonRetried).toHaveBeenCalledTimes(1);
  });

  it("aborts hung async operations on timeout", async () => {
    let observedAbort = false;
    await expect(
      withTimeout(
        (signal) =>
          new Promise((_resolve) => {
            signal.addEventListener("abort", () => {
              observedAbort = true;
            });
          }),
        30,
        "hung-provider",
      ),
    ).rejects.toBeInstanceOf(TimeoutError);
    expect(observedAbort).toBe(true);
  });

  it("enforces sliding-window per-key rate limits and window reset", async () => {
    const limiter = new SlidingWindowRateLimiter({
      windowMs: 1000,
      maxRequests: 3,
      maxTrackedKeys: 100,
    });

    const t0 = 10_000;
    expect((await limiter.consume("org-1", 1, t0)).allowed).toBe(true);
    expect((await limiter.consume("org-1", 1, t0 + 100)).allowed).toBe(true);
    expect((await limiter.consume("org-1", 1, t0 + 200)).remaining).toBe(0);

    const blocked = await limiter.consume("org-1", 1, t0 + 300);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    // Different key unaffected
    expect((await limiter.consume("org-2", 1, t0 + 300)).allowed).toBe(true);

    // After full window+previous decay passes, allowed again
    expect((await limiter.consume("org-1", 1, t0 + 2100)).allowed).toBe(true);
  });

  it("propagates W3C traceparent spans, exports OTLP/Prometheus, and redacts sensitive attributes", async () => {
    const parent = {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "01",
    };
    expect(parseTraceparent(formatTraceparent(parent))).toEqual(parent);

    const tracer = new BuckItTracer({ service: "s3-gateway" });
    await tracer.withSpan(
      "s3.putObject",
      async (span) => {
        expect(getActiveTraceContext()?.traceId).toBe(parent.traceId);
        span.setAttributes({
          secretAccessKey: "super-secret-key",
          "url.full": "postgres://buckit:mysecretpass@localhost:5433/buckit",
        });
        await tracer.withSpan("provider.upload", () => Promise.resolve("done"));
      },
      { kind: "SERVER", parent },
    );

    const spans = tracer.getRecordedSpans();
    expect(spans).toHaveLength(2);
    const rootSpan = spans.find((s) => s.name === "s3.putObject")!;
    expect(rootSpan.attributes["secretAccessKey"]).toBe("[REDACTED]");
    expect(rootSpan.attributes["url.full"]).toBe("postgres://buckit:[REDACTED]@localhost:5433/buckit");
    expect(toOtlpTracesPayload(spans).resourceSpans[0]?.scopeSpans[0]?.spans).toHaveLength(2);

    const metrics = new TelemetryRegistry("s3-gateway");
    metrics.incCounter("buckit_s3_operations_total", "Total S3 requests", 2, { op: "PutObject" });
    metrics.setGauge("buckit_dead_letters_open", "Open dead-letter entries", 1);
    metrics.observeHistogram("buckit_s3_operation_duration_ms", "Latency", 42, { op: "PutObject" });

    const prom = metrics.renderPrometheusMetrics();
    expect(prom).toContain('buckit_s3_operations_total{op="PutObject",service="s3-gateway"} 2');
    expect(prom).toContain('buckit_dead_letters_open{service="s3-gateway"} 1');
    expect(prom).toContain('buckit_s3_operation_duration_ms_bucket{le="50",op="PutObject",service="s3-gateway"} 1');
  });

  it("emits deduplicated redacted alerts and fires webhooks safely", async () => {
    const receivedHooks: Array<Record<string, unknown>> = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        receivedHooks.push(JSON.parse(raw) as Record<string, unknown>);
        res.statusCode = 200;
        res.end("ok");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    const storedAlerts: Array<Record<string, unknown>> = [];
    const mockPrisma = {
      operationalAlert: {
        findFirst: ({ where }: { where: { dedupeKey?: string } }) =>
          Promise.resolve(storedAlerts.find((a) => a["dedupeKey"] === where.dedupeKey) ?? null),
        create: ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: `alert-${storedAlerts.length + 1}`, ...data, createdAt: new Date(), updatedAt: new Date() };
          storedAlerts.push(row);
          return Promise.resolve(row);
        },
        update: ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
          const idx = storedAlerts.findIndex((a) => a["id"] === where.id);
          storedAlerts[idx] = { ...storedAlerts[idx]!, ...data };
          return Promise.resolve(storedAlerts[idx]);
        },
      },
    };

    try {
      const alerts = new AlertService({
        prisma: mockPrisma as never,
        logger: createSilentLogger(),
        webhookUrl: `http://127.0.0.1:${port}/hook`,
      });

      await alerts.emitAlert({
        organizationId: "org-1",
        severity: "CRITICAL",
        category: "OAUTH_REVOKED",
        title: "OAuth revoked for Bearer secret-token-abc",
        message: "Failed with postgres://admin:topsecret@db:5432/buckit",
        sourceService: "worker",
        dedupeKey: "oauth-revoked:conn-1",
        metadata: { refreshToken: "1//should-not-leak" },
      });

      // Duplicate key updates existing alert instead of creating a second row
      await alerts.emitAlert({
        organizationId: "org-1",
        severity: "CRITICAL",
        category: "OAUTH_REVOKED",
        title: "OAuth revoked again",
        message: "Still failing",
        sourceService: "worker",
        dedupeKey: "oauth-revoked:conn-1",
      });

      expect(storedAlerts).toHaveLength(1);
      expect(receivedHooks[0]?.["title"]).toContain("Bearer [REDACTED]");
      expect(receivedHooks[0]?.["message"]).toContain("postgres://admin:[REDACTED]@db:5432/buckit");
      expect((receivedHooks[0]?.["metadata"] as Record<string, unknown>)["refreshToken"]).toBe(
        "[REDACTED]",
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
