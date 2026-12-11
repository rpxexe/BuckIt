import { dashboardEnvSchema, parseEnv } from "@buckit/env";
import {
  buildHealthPayload,
  createRuntimeDependencies,
  evaluateReadiness,
  type RuntimeDependencies,
} from "@buckit/health";
import {
  REQUEST_ID_HEADER,
  createLogger,
  redactStringSecrets,
  resolveRequestId,
  runWithRequestContext,
  type BuckItLogger,
} from "@buckit/logger";

const startedAtMs = Date.now();
const fallbackLogger = createLogger({ service: "dashboard", level: "info" });

let cachedRuntime:
  | {
      logger: BuckItLogger;
      deps: RuntimeDependencies;
    }
  | undefined;

export function getDashboardRuntime(): {
  logger: BuckItLogger;
  deps: RuntimeDependencies;
} {
  if (cachedRuntime) {
    return cachedRuntime;
  }

  const env = parseEnv(dashboardEnvSchema, process.env, "dashboard");
  const logger = createLogger({ service: "dashboard", level: env.LOG_LEVEL });
  const deps = createRuntimeDependencies({
    databaseUrl: env.DATABASE_URL,
    databasePoolMax: env.DATABASE_POOL_MAX,
    databaseHealthTimeoutMs: env.DATABASE_HEALTH_TIMEOUT_MS,
    redisUrl: env.REDIS_URL,
    redisHealthTimeoutMs: env.REDIS_HEALTH_TIMEOUT_MS,
    logger,
  });

  cachedRuntime = { logger, deps };
  return cachedRuntime;
}

export function buildDashboardHealthResponse(incomingRequestId: string | null) {
  const requestId = resolveRequestId(incomingRequestId ?? undefined);
  const body = runWithRequestContext({ requestId }, () => {
    fallbackLogger.info({ method: "GET", path: "/healthz", statusCode: 200 }, "health check");
    return buildHealthPayload("dashboard", startedAtMs);
  });

  return {
    requestId,
    status: 200 as const,
    body,
  };
}

export async function buildDashboardReadinessResponse(
  incomingRequestId: string | null,
  runtimeOverride?: { logger: BuckItLogger; deps: RuntimeDependencies },
) {
  const requestId = resolveRequestId(incomingRequestId ?? undefined);

  return runWithRequestContext({ requestId }, async () => {
    try {
      const runtime = runtimeOverride ?? getDashboardRuntime();
      const readiness = await evaluateReadiness({
        service: "dashboard",
        checkPostgres: runtime.deps.checkPostgres,
        checkRedis: runtime.deps.checkRedis,
      });
      runtime.logger.info(
        { method: "GET", path: "/readyz", statusCode: readiness.statusCode },
        "readiness check",
      );
      return {
        requestId,
        status: readiness.statusCode,
        body: readiness.body,
      };
    } catch (error) {
      const message = redactStringSecrets(
        error instanceof Error ? error.message : "Readiness configuration failure",
      );
      fallbackLogger.error({ err: error, path: "/readyz" }, "dashboard readiness error");
      return {
        requestId,
        status: 503 as const,
        body: {
          status: "not_ready" as const,
          service: "dashboard",
          timestamp: new Date().toISOString(),
          error: message,
        },
      };
    }
  });
}

export function responseHeadersWithRequestId(requestId: string): HeadersInit {
  return {
    [REQUEST_ID_HEADER]: requestId,
    "cache-control": "no-store",
  };
}
