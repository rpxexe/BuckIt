import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { redactObjectSecrets, redactStringSecrets } from "@buckit/logger";

export const TRACEPARENT_HEADER = "traceparent";

export interface TraceContext {
  traceId: string;
  spanId: string;
  traceFlags: string;
}

const TRACEPARENT_REGEX = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/;

export function parseTraceparent(raw: string | string[] | undefined): TraceContext | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return null;
  const match = TRACEPARENT_REGEX.exec(value.trim().toLowerCase());
  if (!match) return null;
  const [, traceId, spanId, traceFlags] = match;
  if (!traceId || !spanId || !traceFlags) return null;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return null;
  return { traceId, spanId, traceFlags };
}

export function formatTraceparent(ctx: TraceContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.traceFlags}`;
}

export function generateTraceId(): string {
  return randomBytes(16).toString("hex");
}

export function generateSpanId(): string {
  return randomBytes(8).toString("hex");
}

export type SpanStatusCode = "UNSET" | "OK" | "ERROR";

export interface RecordedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string | undefined;
  service: string;
  name: string;
  kind: "INTERNAL" | "SERVER" | "CLIENT";
  startTimeUnixNano: bigint;
  endTimeUnixNano: bigint;
  durationMs: number;
  statusCode: SpanStatusCode;
  statusMessage?: string | undefined;
  attributes: Record<string, string | number | boolean>;
  events: Array<{
    name: string;
    timeUnixNano: bigint;
    attributes: Record<string, string | number | boolean>;
  }>;
}

const activeSpanStorage = new AsyncLocalStorage<TraceContext>();

export function getActiveTraceContext(): TraceContext | undefined {
  return activeSpanStorage.getStore();
}

function sanitizeAttributes(
  raw: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  if (!raw) return {};
  const redacted = redactObjectSecrets(raw);
  if (!redacted || typeof redacted !== "object" || Array.isArray(redacted)) {
    return {};
  }
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(redacted)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    } else if (v !== undefined && v !== null) {
      out[k] = JSON.stringify(v);
    }
  }
  return out;
}

export class BuckItSpan {
  readonly context: TraceContext;
  readonly parentSpanId?: string | undefined;
  readonly service: string;
  readonly name: string;
  readonly kind: "INTERNAL" | "SERVER" | "CLIENT";
  private readonly startNano: bigint;
  private readonly startPerf: number;
  private readonly attributes: Record<string, string | number | boolean>;
  private readonly events: RecordedSpan["events"] = [];
  private statusCode: SpanStatusCode = "UNSET";
  private statusMessage?: string | undefined;
  private ended = false;
  private readonly onEnd: (span: RecordedSpan) => void;

  constructor(options: {
    service: string;
    name: string;
    kind: "INTERNAL" | "SERVER" | "CLIENT";
    parent?: TraceContext | null | undefined;
    attributes?: Record<string, unknown> | undefined;
    onEnd: (span: RecordedSpan) => void;
  }) {
    const parent = options.parent;
    this.context = {
      traceId: parent ? parent.traceId : generateTraceId(),
      spanId: generateSpanId(),
      traceFlags: parent ? parent.traceFlags : "01",
    };
    this.parentSpanId = parent?.spanId;
    this.service = options.service;
    this.name = options.name;
    this.kind = options.kind;
    this.startNano = BigInt(Date.now()) * 1_000_000n;
    this.startPerf = performance.now();
    this.attributes = sanitizeAttributes(options.attributes);
    this.onEnd = options.onEnd;
  }

  setAttributes(attrs: Record<string, unknown>): void {
    Object.assign(this.attributes, sanitizeAttributes(attrs));
  }

  addEvent(name: string, attrs?: Record<string, unknown>): void {
    this.events.push({
      name,
      timeUnixNano: BigInt(Date.now()) * 1_000_000n,
      attributes: sanitizeAttributes(attrs),
    });
  }

  setStatus(code: SpanStatusCode, message?: string): void {
    this.statusCode = code;
    this.statusMessage = message !== undefined ? redactStringSecrets(message) : undefined;
  }

  recordException(error: unknown): void {
    const msg = error instanceof Error ? error.message : String(error);
    const name = error instanceof Error ? error.name : "Error";
    const safeMsg = redactStringSecrets(msg);
    this.addEvent("exception", {
      "exception.type": name,
      "exception.message": safeMsg,
    });
    this.setStatus("ERROR", safeMsg);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    const durationMs = Math.max(0, Math.round((performance.now() - this.startPerf) * 100) / 100);
    const endNano = this.startNano + BigInt(Math.round(durationMs * 1_000_000));
    this.onEnd({
      traceId: this.context.traceId,
      spanId: this.context.spanId,
      ...(this.parentSpanId !== undefined ? { parentSpanId: this.parentSpanId } : {}),
      service: this.service,
      name: this.name,
      kind: this.kind,
      startTimeUnixNano: this.startNano,
      endTimeUnixNano: endNano,
      durationMs,
      statusCode: this.statusCode === "UNSET" ? "OK" : this.statusCode,
      ...(this.statusMessage !== undefined ? { statusMessage: this.statusMessage } : {}),
      attributes: { ...this.attributes },
      events: [...this.events],
    });
  }
}

export class BuckItTracer {
  readonly service: string;
  private readonly maxSpans: number;
  private readonly spans: RecordedSpan[] = [];
  private readonly otlpEndpoint?: string | undefined;

  constructor(options: {
    service: string;
    maxBufferedSpans?: number | undefined;
    otlpEndpoint?: string | undefined;
  }) {
    this.service = options.service;
    this.maxSpans = Math.max(10, options.maxBufferedSpans ?? 500);
    this.otlpEndpoint = options.otlpEndpoint;
  }

  startSpan(
    name: string,
    options: {
      kind?: "INTERNAL" | "SERVER" | "CLIENT" | undefined;
      parent?: TraceContext | null | undefined;
      attributes?: Record<string, unknown> | undefined;
    } = {},
  ): BuckItSpan {
    const parent = options.parent !== undefined ? options.parent : getActiveTraceContext();
    return new BuckItSpan({
      service: this.service,
      name,
      kind: options.kind ?? "INTERNAL",
      parent,
      attributes: options.attributes,
      onEnd: (span) => this.recordSpan(span),
    });
  }

  async withSpan<T>(
    name: string,
    fn: (span: BuckItSpan) => Promise<T>,
    options: {
      kind?: "INTERNAL" | "SERVER" | "CLIENT" | undefined;
      parent?: TraceContext | null | undefined;
      attributes?: Record<string, unknown> | undefined;
    } = {},
  ): Promise<T> {
    const span = this.startSpan(name, options);
    return activeSpanStorage.run(span.context, async () => {
      try {
        const result = await fn(span);
        span.setStatus("OK");
        return result;
      } catch (err) {
        span.recordException(err);
        throw err;
      } finally {
        span.end();
      }
    });
  }

  private recordSpan(span: RecordedSpan): void {
    if (this.spans.length >= this.maxSpans) {
      this.spans.shift();
    }
    this.spans.push(span);

    if (this.otlpEndpoint) {
      const targetUrl = this.otlpEndpoint.endsWith("/v1/traces")
        ? this.otlpEndpoint
        : `${this.otlpEndpoint.replace(/\/+$/, "")}/v1/traces`;
      void fetch(targetUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(toOtlpTracesPayload([span])),
        signal: AbortSignal.timeout(2000),
      }).catch(() => {
        // Best-effort non-blocking OTLP trace export
      });
    }
  }

  getRecordedSpans(): readonly RecordedSpan[] {
    return [...this.spans];
  }

  clearRecordedSpans(): void {
    this.spans.length = 0;
  }
}

export function toOtlpTracesPayload(spans: readonly RecordedSpan[]) {
  const byService = new Map<string, RecordedSpan[]>();
  for (const s of spans) {
    const list = byService.get(s.service) ?? [];
    list.push(s);
    byService.set(s.service, list);
  }

  const toOtlpAttrs = (attrs: Record<string, string | number | boolean>) =>
    Object.entries(attrs).map(([key, val]) => ({
      key,
      value:
        typeof val === "boolean"
          ? { boolValue: val }
          : typeof val === "number"
            ? Number.isInteger(val)
              ? { intValue: String(val) }
              : { doubleValue: val }
            : { stringValue: val },
    }));

  return {
    resourceSpans: [...byService.entries()].map(([service, serviceSpans]) => ({
      resource: {
        attributes: [{ key: "service.name", value: { stringValue: service } }],
      },
      scopeSpans: [
        {
          scope: { name: "@buckit/telemetry", version: "0.1.0" },
          spans: serviceSpans.map((s) => ({
            traceId: s.traceId,
            spanId: s.spanId,
            ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
            name: s.name,
            kind: s.kind === "SERVER" ? 2 : s.kind === "CLIENT" ? 3 : 1,
            startTimeUnixNano: s.startTimeUnixNano.toString(),
            endTimeUnixNano: s.endTimeUnixNano.toString(),
            attributes: toOtlpAttrs(s.attributes),
            events: s.events.map((ev) => ({
              name: ev.name,
              timeUnixNano: ev.timeUnixNano.toString(),
              attributes: toOtlpAttrs(ev.attributes),
            })),
            status: {
              code: s.statusCode === "ERROR" ? 2 : s.statusCode === "OK" ? 1 : 0,
              ...(s.statusMessage ? { message: s.statusMessage } : {}),
            },
          })),
        },
      ],
    })),
  };
}

export type MetricLabels = Readonly<Record<string, string>>;

function serializeLabelKey(labels: MetricLabels): string {
  const entries = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

function formatPromLabels(labels: MetricLabels): string {
  const entries = Object.entries(labels).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return "";
  const formatted = entries
    .map(([k, v]) => `${k}="${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`)
    .join(",");
  return `{${formatted}}`;
}

interface HistogramBucketState {
  labels: MetricLabels;
  counts: number[];
  sum: number;
  count: number;
}

/**
 * In-process OpenTelemetry-compatible metric registry supporting Prometheus text exposition
 * and OTLP JSON export.
 */
export class TelemetryRegistry {
  readonly service: string;
  private readonly counters = new Map<
    string,
    { help: string; series: Map<string, { labels: MetricLabels; value: number }> }
  >();
  private readonly gauges = new Map<
    string,
    { help: string; series: Map<string, { labels: MetricLabels; value: number }> }
  >();
  private readonly histograms = new Map<
    string,
    { help: string; buckets: readonly number[]; series: Map<string, HistogramBucketState> }
  >();

  constructor(service: string) {
    this.service = service;
  }

  incCounter(name: string, help: string, delta = 1, labels: MetricLabels = {}): void {
    let metric = this.counters.get(name);
    if (!metric) {
      metric = { help, series: new Map() };
      this.counters.set(name, metric);
    }
    const key = serializeLabelKey(labels);
    const existing = metric.series.get(key);
    if (existing) {
      existing.value += delta;
    } else {
      metric.series.set(key, { labels: { ...labels }, value: delta });
    }
  }

  setGauge(name: string, help: string, value: number, labels: MetricLabels = {}): void {
    let metric = this.gauges.get(name);
    if (!metric) {
      metric = { help, series: new Map() };
      this.gauges.set(name, metric);
    }
    const key = serializeLabelKey(labels);
    metric.series.set(key, { labels: { ...labels }, value });
  }

  observeHistogram(
    name: string,
    help: string,
    value: number,
    labels: MetricLabels = {},
    buckets: readonly number[] = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000],
  ): void {
    let metric = this.histograms.get(name);
    if (!metric) {
      metric = { help, buckets, series: new Map() };
      this.histograms.set(name, metric);
    }
    const key = serializeLabelKey(labels);
    let state = metric.series.get(key);
    if (!state) {
      state = {
        labels: { ...labels },
        counts: new Array(metric.buckets.length).fill(0) as number[],
        sum: 0,
        count: 0,
      };
      metric.series.set(key, state);
    }
    state.count += 1;
    state.sum += value;
    for (let i = 0; i < metric.buckets.length; i += 1) {
      if (value <= metric.buckets[i]!) {
        state.counts[i] = (state.counts[i] ?? 0) + 1;
      }
    }
  }

  renderPrometheusMetrics(): string {
    const lines: string[] = [];

    for (const [name, metric] of this.counters.entries()) {
      lines.push(`# HELP ${name} ${metric.help}`);
      lines.push(`# TYPE ${name} counter`);
      for (const entry of metric.series.values()) {
        const merged = { service: this.service, ...entry.labels };
        lines.push(`${name}${formatPromLabels(merged)} ${entry.value}`);
      }
    }

    for (const [name, metric] of this.gauges.entries()) {
      lines.push(`# HELP ${name} ${metric.help}`);
      lines.push(`# TYPE ${name} gauge`);
      for (const entry of metric.series.values()) {
        const merged = { service: this.service, ...entry.labels };
        lines.push(`${name}${formatPromLabels(merged)} ${entry.value}`);
      }
    }

    for (const [name, metric] of this.histograms.entries()) {
      lines.push(`# HELP ${name} ${metric.help}`);
      lines.push(`# TYPE ${name} histogram`);
      for (const entry of metric.series.values()) {
        const baseLabels = { service: this.service, ...entry.labels };
        for (let i = 0; i < metric.buckets.length; i += 1) {
          lines.push(
            `${name}_bucket${formatPromLabels({ ...baseLabels, le: String(metric.buckets[i]!) })} ${entry.counts[i] ?? 0}`,
          );
        }
        lines.push(`${name}_bucket${formatPromLabels({ ...baseLabels, le: "+Inf" })} ${entry.count}`);
        lines.push(`${name}_sum${formatPromLabels(baseLabels)} ${entry.sum}`);
        lines.push(`${name}_count${formatPromLabels(baseLabels)} ${entry.count}`);
      }
    }

    return `${lines.join("\n")}\n`;
  }

  exportOtlpMetrics() {
    const metrics: Array<Record<string, unknown>> = [];

    for (const [name, metric] of this.counters.entries()) {
      metrics.push({
        name,
        description: metric.help,
        sum: {
          isMonotonic: true,
          aggregationTemporality: 2,
          dataPoints: [...metric.series.values()].map((entry) => ({
            asDouble: entry.value,
            attributes: Object.entries(entry.labels).map(([key, value]) => ({
              key,
              value: { stringValue: value },
            })),
          })),
        },
      });
    }

    for (const [name, metric] of this.gauges.entries()) {
      metrics.push({
        name,
        description: metric.help,
        gauge: {
          dataPoints: [...metric.series.values()].map((entry) => ({
            asDouble: entry.value,
            attributes: Object.entries(entry.labels).map(([key, value]) => ({
              key,
              value: { stringValue: value },
            })),
          })),
        },
      });
    }

    return {
      resourceMetrics: [
        {
          resource: {
            attributes: [{ key: "service.name", value: { stringValue: this.service } }],
          },
          scopeMetrics: [{ scope: { name: "@buckit/telemetry", version: "0.1.0" }, metrics }],
        },
      ],
    };
  }
}

export interface ServiceTelemetry {
  readonly service: string;
  readonly tracer: BuckItTracer;
  readonly metrics: TelemetryRegistry;
}

export function createServiceTelemetry(options: {
  service: string;
  otlpEndpoint?: string | undefined;
}): ServiceTelemetry {
  return {
    service: options.service,
    tracer: new BuckItTracer({
      service: options.service,
      otlpEndpoint: options.otlpEndpoint,
    }),
    metrics: new TelemetryRegistry(options.service),
  };
}
