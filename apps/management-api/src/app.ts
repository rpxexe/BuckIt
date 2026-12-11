import type { KeyManagementProvider } from "@buckit/crypto";
import type { BuckItPrismaClient, PostgresHealthResult } from "@buckit/db";
import { buildHealthPayload, evaluateReadiness, type DependencyCheckResult } from "@buckit/health";
import { IdentityError, ValidationError, type BuckItAuth } from "@buckit/identity";
import type { BuckItInngestClient } from "@buckit/inngest-events";
import { REQUEST_ID_HEADER, resolveRequestId, type BuckItLogger } from "@buckit/logger";
import type { GoogleDriveTransport, GoogleOAuthConfig, S3HealthTransport } from "@buckit/providers";
import Fastify from "fastify";
import { createActorResolver, type ActorResolver } from "./routes/actor-middleware.js";
import { registerAuthRoutes } from "./routes/auth.js";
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
}

export function buildManagementApiApp(options: BuildManagementApiOptions) {
  const startedAtMs = Date.now();

  const app = Fastify({
    loggerInstance: options.logger,
    trustProxy: options.trustProxy ?? false,
    requestIdHeader: false,
    genReqId: (req) => resolveRequestId(req.headers[REQUEST_ID_HEADER]),
  });

  app.addHook("onSend", (request, reply, payload, done) => {
    void reply.header(REQUEST_ID_HEADER, request.id);
    done(null, payload);
  });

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

    request.log.error({ err: error }, "unhandled error in management-api");
    return reply.code(500).send({
      error: "INTERNAL_SERVER_ERROR",
      message: "Unexpected internal error",
      requestId: request.id,
    });
  });

  app.get("/healthz", () => {
    return buildHealthPayload("management-api", startedAtMs);
  });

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

    registerV1Routes(app, {
      prisma: options.prisma,
      requireActor,
    });

    if (options.kms) {
      registerProviderRoutes(app, {
        prisma: options.prisma,
        kms: options.kms,
        logger: options.logger,
        requireActor,
        googleOAuthConfig: options.googleOAuthConfig,
        googleTransport: options.googleTransport,
        s3Transport: options.s3Transport,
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
      });
    }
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
