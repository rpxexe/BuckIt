import { EnvKeyManagementProvider } from "@buckit/crypto";
import { createPrismaClient } from "@buckit/db";
import { parseEnv, workerEnvSchema } from "@buckit/env";
import { createRuntimeDependencies } from "@buckit/health";
import { createBuckItInngestClient } from "@buckit/inngest-events";
import { createLogger } from "@buckit/logger";
import {
  ProviderConnectionService,
  StoragePoolService,
  type GoogleOAuthConfig,
} from "@buckit/providers";
import { BucketStorageService } from "@buckit/storage";
import { createWorkerServer } from "./app.js";

function resolveGoogleOAuthConfig(
  env: ReturnType<typeof parseEnv<typeof workerEnvSchema>>,
  logger: ReturnType<typeof createLogger>,
): GoogleOAuthConfig | undefined {
  const clientId = env.GOOGLE_OAUTH_CLIENT_ID;
  const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET;
  const redirectUri = env.GOOGLE_OAUTH_REDIRECT_URI;

  if (!clientId && !clientSecret && !redirectUri) {
    return undefined;
  }
  if (!clientId || !clientSecret || !redirectUri) {
    logger.warn(
      "Google OAuth environment variables are partially configured; worker Drive refresh will mark missing config non-retriable",
    );
    return undefined;
  }
  return { clientId, clientSecret, redirectUri };
}

function main(): void {
  const env = parseEnv(workerEnvSchema, process.env, "worker");
  const logger = createLogger({ service: "worker", level: env.LOG_LEVEL });

  const kms = EnvKeyManagementProvider.fromConfig(
    env.CREDENTIALS_ENCRYPTION_KEYS,
    env.CREDENTIALS_ACTIVE_KEY_ID,
  );
  const googleOAuthConfig = resolveGoogleOAuthConfig(env, logger);

  const deps = createRuntimeDependencies({
    databaseUrl: env.DATABASE_URL,
    databasePoolMax: env.DATABASE_POOL_MAX,
    databaseHealthTimeoutMs: env.DATABASE_HEALTH_TIMEOUT_MS,
    redisUrl: env.REDIS_URL,
    redisHealthTimeoutMs: env.REDIS_HEALTH_TIMEOUT_MS,
    logger,
  });

  const prisma = createPrismaClient(deps.pool);
  const providerService = new ProviderConnectionService({
    prisma,
    kms,
    logger,
    googleOAuthConfig,
  });
  const poolService = new StoragePoolService({ prisma });
  const storageService = new BucketStorageService({ prisma });
  const inngest = createBuckItInngestClient({
    appId: env.INNGEST_APP_ID,
    eventKey: env.INNGEST_EVENT_KEY,
    baseUrl: env.INNGEST_BASE_URL,
    isDev: env.NODE_ENV !== "production",
  });

  const server = createWorkerServer({
    logger,
    checkPostgres: deps.checkPostgres,
    checkRedis: deps.checkRedis,
    inngest,
    inngestSigningKey: env.INNGEST_SIGNING_KEY,
    providerService,
    poolService,
    storageService,
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, "shutting down worker");
    server.close((closeErr) => {
      void prisma
        .$disconnect()
        .then(() => deps.close())
        .then(() => {
          process.exit(closeErr ? 1 : 0);
        })
        .catch((err: unknown) => {
          logger.error({ err }, "error during worker shutdown");
          process.exit(1);
        });
    });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  server.listen(env.PORT, env.HOST, () => {
    logger.info({ host: env.HOST, port: env.PORT }, "worker listening");
  });
}

try {
  main();
} catch (error) {
  const fallbackLogger = createLogger({ service: "worker", level: "error" });
  fallbackLogger.fatal({ err: error }, "worker failed to start");
  process.exit(1);
}
