import type { KeyManagementProvider } from "@buckit/crypto";
import type { BuckItPrismaClient, PostgresHealthResult } from "@buckit/db";
import { buildHealthPayload, evaluateReadiness, type DependencyCheckResult } from "@buckit/health";
import { IdentityError, ValidationError, type BuckItAuth } from "@buckit/identity";
import type { BuckItInngestClient } from "@buckit/inngest-events";
import { REQUEST_ID_HEADER, redactStringSecrets, resolveRequestId, type BuckItLogger } from "@buckit/logger";
import { BillingAdapterRegistry, PlanService, UsageMeteringService } from "@buckit/metering";
import type { GoogleDriveTransport, GoogleOAuthConfig, S3HealthTransport } from "@buckit/providers";
import { type ReconciliationService, type BucketStorageService } from "@buckit/storage";
import {
  TRACEPARENT_HEADER,
  formatTraceparent,
  parseTraceparent,
  type AlertService,
  type RateLimiter,
  type ServiceTelemetry,
} from "@buckit/telemetry";
import Fastify from "fastify";
import { createActorResolver, type ActorResolver } from "./routes/actor-middleware.js";
import { registerAccessKeyRoutes } from "./routes/access-keys.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerMeteringRoutes } from "./routes/metering.js";
import { registerOperationsRoutes } from "./routes/operations.js";
import { registerPoolRoutes } from "./routes/pools.js";
import { registerProviderRoutes } from "./routes/providers.js";
import { registerStorageRoutes } from "./routes/storage.js";
import { registerV1Routes } from "./routes/v1.js";

export interface BuildManagementApiOptions {
  logger: BuckItLogger;
  trustProxy?: boolean | undefined;
  checkPostgres: () => Promise<PostgresHealthResult>;
  checkRedis?: (() => Promise<DependencyCheckResult>) | undefined;
  onClose?: (() => Promise<void>) | undefined;
  prisma?: BuckItPrismaClient | undefined;
  auth?: BuckItAuth | undefined;
  resolveActor?: ActorResolver | undefined;
  trustedOrigins?: readonly string[] | undefined;
  kms?: KeyManagementProvider | undefined;
  googleOAuthConfig?: GoogleOAuthConfig | undefined;
  googleTransport?: GoogleDriveTransport | undefined;
  s3Transport?: S3HealthTransport | undefined;
  inngest?: BuckItInngestClient | undefined;
  billingRegistry?: BillingAdapterRegistry | undefined;
  reconciliationService?: ReconciliationService | undefined;
  storageService?: BucketStorageService | undefined;
  rateLimiter?: RateLimiter | undefined;
  telemetry?: ServiceTelemetry | undefined;
  alerts?: AlertService | undefined;
  allowPrivateProviderEndpoints?: boolean | undefined;
}

export function buildManagementApiApp(options: BuildManagementApiOptions) {
  const startedAtMs = Date.now();

  const app = Fastify({
    loggerInstance: options.logger,
    trustProxy: options.trustProxy ?? false,
    bodyLimit: 2 * 1024 * 1024, // 2 MiB control-plane JSON payload limit
    requestIdHeader: false,
    genReqId: (req) => resolveRequestId(req.headers[REQUEST_ID_HEADER]),
  });

  if (options.rateLimiter) {
    const limiter = options.rateLimiter;
    app.addHook("onRequest", async (request, reply) => {
      if (request.url === "/healthz" || request.url === "/readyz" || request.url === "/metrics") {
        return;
      }
      const key = `ip:${request.ip || "unknown"}`;
      const decision = await limiter.consume(key);
      void reply.header("x-ratelimit-limit", String(decision.limit));
      void reply.header("x-ratelimit-remaining", String(decision.remaining));
      if (!decision.allowed) {
        options.telemetry?.metrics.incCounter(
          "buckit_rate_limit_rejections_total",
          "Total requests rejected by rate limiter",
          1,
          { scope: "management-api" },
        );
        void reply.header("retry-after", String(decision.retryAfterSeconds));
        return reply.code(429).send({
          error: "RATE_LIMITED",
          message: "Too many requests; please retry shortly.",
          retryAfterSeconds: decision.retryAfterSeconds,
          requestId: request.id,
        });
      }
      return undefined;
    });
  }

  app.addHook("onSend", (request, reply, payload, done) => {
    void reply.header(REQUEST_ID_HEADER, request.id);
    const parentTrace = parseTraceparent(request.headers[TRACEPARENT_HEADER]);
    if (parentTrace) {
      void reply.header(TRACEPARENT_HEADER, formatTraceparent(parentTrace));
    }
    done(null, payload);
  });

  if (options.telemetry) {
    const metrics = options.telemetry.metrics;
    app.addHook("onResponse", (request, reply, done) => {
      metrics.incCounter(
        "buckit_http_requests_total",
        "Total HTTP requests handled by service",
        1,
        { method: request.method, status: String(reply.statusCode) },
      );
      metrics.observeHistogram(
        "buckit_http_request_duration_ms",
        "HTTP request latency in milliseconds",
        Math.max(0, Math.round(reply.elapsedTime)),
        { method: request.method },
      );
      done();
    });
  }

  if (options.onClose) {
    const onClose = options.onClose;
    app.addHook("onClose", async () => {
      await onClose();
    });
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof IdentityError) {
      return reply.code(error.httpStatus).send({
        error: error.code,
        message: error.message,
        ...(error instanceof ValidationError ? { issues: error.issues } : {}),
        requestId: request.id,
      });
    }

    const safeMessage = redactStringSecrets(error instanceof Error ? error.message : String(error));
    request.log.error({ err: { message: safeMessage } }, "unhandled error in management-api");
    options.telemetry?.metrics.incCounter(
      "buckit_management_internal_errors_total",
      "Unhandled management-api internal errors",
      1,
      { route: request.routeOptions?.url ?? "unknown" },
    );
    return reply.code(500).send({
      error: "INTERNAL_SERVER_ERROR",
      message: "Unexpected internal error",
      requestId: request.id,
    });
  });

  app.get("/healthz", () => {
    return buildHealthPayload("management-api", startedAtMs);
  });

  if (options.telemetry) {
    const metrics = options.telemetry.metrics;
    app.get("/metrics", async (_request, reply) => {
      return reply
        .code(200)
        .header("content-type", "text/plain; version=0.0.4; charset=utf-8")
        .header("cache-control", "no-store")
        .send(metrics.renderPrometheusMetrics());
    });
  }

  app.get("/readyz", async (_request, reply) => {
    const readiness = await evaluateReadiness({
      service: "management-api",
      checkPostgres: options.checkPostgres,
      checkRedis: options.checkRedis,
    });
    return reply
      .code(readiness.statusCode)
      .header("cache-control", "no-store")
      .send(readiness.body);
  });

  app.get("/", (request) => {
    return {
      service: "management-api",
      status: "ok",
      phase: 3,
      requestId: request.id,
    };
  });

  if (options.auth) {
    registerAuthRoutes(app, options.auth);
  }

  if (options.prisma) {
    const requireActor = createActorResolver({
      prisma: options.prisma,
      auth: options.auth,
      resolveActor: options.resolveActor,
      trustedOrigins: options.trustedOrigins,
    });

    const hasMeteringDelegates =
      typeof (options.prisma as { organizationUsageState?: unknown }).organizationUsageState ===
        "object" &&
      (options.prisma as { organizationUsageState?: unknown }).organizationUsageState !== null;
    const billingRegistry = options.billingRegistry ?? new BillingAdapterRegistry();
    const planService = new PlanService({
      prisma: options.prisma,
      billingRegistry,
    });
    const meteringService = new UsageMeteringService({
      prisma: options.prisma,
      planService,
    });
    const activeMetering = hasMeteringDelegates ? meteringService : undefined;

    registerV1Routes(app, {
      prisma: options.prisma,
      requireActor,
    });

    registerMeteringRoutes(app, {
      prisma: options.prisma,
      requireActor,
      planService,
      meteringService,
      billingRegistry,
    });

    if (options.kms) {
      registerProviderRoutes(app, {
        prisma: options.prisma,
        kms: options.kms,
        logger: options.logger,
        requireActor,
        metering: activeMetering,
        trustedOrigins: options.trustedOrigins,
        googleOAuthConfig: options.googleOAuthConfig,
        googleTransport: options.googleTransport,
        s3Transport: options.s3Transport,
        allowPrivateEndpoints: options.allowPrivateProviderEndpoints,
        alerts: options.alerts,
        metrics: options.telemetry?.metrics,
      });

      registerPoolRoutes(app, {
        prisma: options.prisma,
        kms: options.kms,
        logger: options.logger,
        requireActor,
        googleOAuthConfig: options.googleOAuthConfig,
        googleTransport: options.googleTransport,
        inngest: options.inngest,
      });

      registerStorageRoutes(app, {
        prisma: options.prisma,
        requireActor,
        metering: activeMetering,
      });

      registerAccessKeyRoutes(app, {
        prisma: options.prisma,
        kms: options.kms,
        requireActor,
        metering: activeMetering,
      });
    }

    registerOperationsRoutes(app, {
      prisma: options.prisma,
      requireActor,
      reconciliationService: options.reconciliationService,
      alerts: options.alerts,
      inngest: options.inngest,
    });
  }

  app.setNotFoundHandler((request, reply) => {
    return reply.code(404).send({
      error: "NotFound",
      message: "Route not found",
      requestId: request.id,
    });
  });

  return app;
}
