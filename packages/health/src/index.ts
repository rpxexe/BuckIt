import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  checkPostgresHealth,
  closePgPool,
  createPgPool,
  type PgPool,
  type PostgresHealthResult,
} from "@buckit/db";
import {
  REQUEST_ID_HEADER,
  createLogger,
  redactStringSecrets,
  resolveRequestId,
  runWithRequestContext,
  type BuckItLogLevel,
  type BuckItLogger,
} from "@buckit/logger";
import { Redis } from "ioredis";

export interface DependencyCheckResult {
  status: "ok" | "error" | "skipped";
  latencyMs?: number | undefined;
  error?: string | undefined;
}

export interface HealthPayload {
  status: "ok";
  service: string;
  uptimeSeconds: number;
  timestamp: string;
}

export interface ReadinessPayload {
  status: "ready" | "not_ready";
  service: string;
  timestamp: string;
  checks: {
    postgres: DependencyCheckResult;
    redis: DependencyCheckResult;
  };
}

export interface ReadinessEvaluation {
  statusCode: 200 | 503;
  body: ReadinessPayload;
}

export interface RedisProbe {
  check(): Promise<DependencyCheckResult>;
  close(): Promise<void>;
}

/**
 * Creates an optional Redis health probe. Connects lazily and bounds check time.
 */
export function createRedisProbe(redisUrl: string, timeoutMs = 1500): RedisProbe {
  const client = new Redis(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    connectTimeout: timeoutMs,
    retryStrategy: () => null,
  });

  // Prevent unhandled error event crashes during transient Redis outages.
  client.on("error", () => {});

  return {
    async check(): Promise<DependencyCheckResult> {
      const startedAt = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        await Promise.race([
          (async () => {
            if (client.status === "wait") {
              await client.connect();
            }
            const pong = await client.ping();
            if (pong !== "PONG") {
              throw new Error(`Unexpected Redis PING response: ${String(pong)}`);
            }
          })(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`Redis health check timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);

        return {
          status: "ok",
          latencyMs: Math.round(performance.now() - startedAt),
        };
      } catch (error) {
        const rawMessage = error instanceof Error ? error.message : String(error);
        return {
          status: "error",
          latencyMs: Math.round(performance.now() - startedAt),
          error: redactStringSecrets(rawMessage),
        };
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    },

    async close(): Promise<void> {
      try {
        if (client.status !== "end") {
          client.disconnect();
        }
      } catch {
        // Ignore teardown errors on already-closed sockets.
      }
      await Promise.resolve();
    },
  };
}

export function buildHealthPayload(service: string, startedAtMs: number): HealthPayload {
  return {
    status: "ok",
    service,
    uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
    timestamp: new Date().toISOString(),
  };
}

export interface EvaluateReadinessOptions {
  service: string;
  checkPostgres: () => Promise<PostgresHealthResult>;
  checkRedis?: (() => Promise<DependencyCheckResult>) | undefined;
}

export async function evaluateReadiness(
  options: EvaluateReadinessOptions,
): Promise<ReadinessEvaluation> {
  const [pgResult, redisResult] = await Promise.all([
    options.checkPostgres(),
    options.checkRedis
      ? options.checkRedis()
      : Promise.resolve<DependencyCheckResult>({ status: "skipped" }),
  ]);

  const postgresCheck: DependencyCheckResult = {
    status: pgResult.status,
    latencyMs: pgResult.latencyMs,
    ...(pgResult.error !== undefined ? { error: pgResult.error } : {}),
  };

  const isReady =
    postgresCheck.status === "ok" &&
    (redisResult.status === "ok" || redisResult.status === "skipped");

  return {
    statusCode: isReady ? 200 : 503,
    body: {
      status: isReady ? "ready" : "not_ready",
      service: options.service,
      timestamp: new Date().toISOString(),
      checks: {
        postgres: postgresCheck,
        redis: redisResult,
      },
    },
  };
}

export function writeJsonResponse(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(body);
}

export type FallbackRouteHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  context: { requestId: string; pathname: string; logger: BuckItLogger },
) => Promise<void> | void;

export interface CreateNodeOperationalServerOptions {
  service: string;
  logger: BuckItLogger;
  checkPostgres: () => Promise<PostgresHealthResult>;
  checkRedis?: (() => Promise<DependencyCheckResult>) | undefined;
  fallbackHandler?: FallbackRouteHandler | undefined;
}

/**
 * Creates a node:http server with request-ID propagation, structured access logs,
 * and standard /healthz and /readyz endpoints.
 */
export function createNodeOperationalServer(options: CreateNodeOperationalServerOptions): Server {
  const startedAtMs = Date.now();

  return createServer((req, res) => {
    const requestId = resolveRequestId(req.headers[REQUEST_ID_HEADER]);
    res.setHeader(REQUEST_ID_HEADER, requestId);

    const requestStart = performance.now();
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?", 1)[0] ?? "/";

    res.on("finish", () => {
      const durationMs = Math.round(performance.now() - requestStart);
      runWithRequestContext({ requestId }, () => {
        options.logger.info(
          {
            method: req.method,
            path: pathname,
            statusCode: res.statusCode,
            durationMs,
          },
          "http request completed",
        );
      });
    });

    void runWithRequestContext({ requestId }, async () => {
      try {
        if (req.method === "GET" && pathname === "/healthz") {
          writeJsonResponse(res, 200, buildHealthPayload(options.service, startedAtMs));
          return;
        }

        if (req.method === "GET" && pathname === "/readyz") {
          const readiness = await evaluateReadiness({
            service: options.service,
            checkPostgres: options.checkPostgres,
            checkRedis: options.checkRedis,
          });
          writeJsonResponse(res, readiness.statusCode, readiness.body);
          return;
        }

        if (options.fallbackHandler) {
          await options.fallbackHandler(req, res, {
            requestId,
            pathname,
            logger: options.logger,
          });
          return;
        }

        writeJsonResponse(res, 404, {
          error: "NotFound",
          message: "Route not found",
          requestId,
        });
      } catch (error) {
        options.logger.error({ err: error, path: pathname }, "unhandled request error");
        if (!res.headersSent) {
          writeJsonResponse(res, 500, {
            error: "InternalServerError",
            message: "Unexpected internal error",
            requestId,
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });
  });
}

export interface RuntimeDependencyConfig {
  databaseUrl: string;
  databasePoolMax: number;
  databaseHealthTimeoutMs: number;
  redisUrl?: string | undefined;
  redisHealthTimeoutMs: number;
  logger: BuckItLogger;
}

export interface RuntimeDependencies {
  pool: PgPool;
  checkPostgres: () => Promise<PostgresHealthResult>;
  checkRedis?: (() => Promise<DependencyCheckResult>) | undefined;
  close: () => Promise<void>;
}

/**
 * Initializes PostgreSQL and optional Redis probes with coordinated graceful teardown.
 */
export function createRuntimeDependencies(config: RuntimeDependencyConfig): RuntimeDependencies {
  const pool = createPgPool({
    connectionString: config.databaseUrl,
    max: config.databasePoolMax,
    onError: (err) => config.logger.error({ err }, "postgres pool error"),
  });

  const redisProbe = config.redisUrl
    ? createRedisProbe(config.redisUrl, config.redisHealthTimeoutMs)
    : undefined;

  return {
    pool,
    checkPostgres: () => checkPostgresHealth(pool, config.databaseHealthTimeoutMs),
    checkRedis: redisProbe ? () => redisProbe.check() : undefined,
    close: async () => {
      await Promise.all([closePgPool(pool), redisProbe ? redisProbe.close() : Promise.resolve()]);
    },
  };
}

export interface ServeNodeServiceOptions {
  service: string;
  host: string;
  port: number;
  logLevel: BuckItLogLevel;
  databaseUrl: string;
  databasePoolMax: number;
  databaseHealthTimeoutMs: number;
  redisUrl?: string | undefined;
  redisHealthTimeoutMs: number;
  buildServer: (deps: {
    logger: BuckItLogger;
    checkPostgres: () => Promise<PostgresHealthResult>;
    checkRedis?: (() => Promise<DependencyCheckResult>) | undefined;
  }) => Server;
}

/**
 * Starts a node:http operational service with env-driven dependencies and SIGINT/SIGTERM shutdown.
 */
export function serveNodeService(options: ServeNodeServiceOptions): void {
  try {
    const logger = createLogger({ service: options.service, level: options.logLevel });
    const deps = createRuntimeDependencies({
      databaseUrl: options.databaseUrl,
      databasePoolMax: options.databasePoolMax,
      databaseHealthTimeoutMs: options.databaseHealthTimeoutMs,
      redisUrl: options.redisUrl,
      redisHealthTimeoutMs: options.redisHealthTimeoutMs,
      logger,
    });

    const server = options.buildServer({
      logger,
      checkPostgres: deps.checkPostgres,
      checkRedis: deps.checkRedis,
    });

    const shutdown = (signal: string) => {
      logger.info({ signal }, `shutting down ${options.service}`);
      server.close((closeErr) => {
        void deps
          .close()
          .then(() => {
            process.exit(closeErr ? 1 : 0);
          })
          .catch((err: unknown) => {
            logger.error({ err }, `error during ${options.service} shutdown`);
            process.exit(1);
          });
      });
    };

    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));

    server.listen(options.port, options.host, () => {
      logger.info({ host: options.host, port: options.port }, `${options.service} listening`);
    });
  } catch (error) {
    const fallbackLogger = createLogger({ service: options.service, level: "error" });
    fallbackLogger.fatal({ err: error }, `${options.service} failed to start`);
    process.exit(1);
  }
}
