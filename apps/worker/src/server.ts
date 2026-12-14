import { EnvKeyManagementProvider } from "@buckit/crypto";
import { createPrismaClient } from "@buckit/db";
import { parseEnv, workerEnvSchema } from "@buckit/env";
import { createRuntimeDependencies } from "@buckit/health";
import { createBuckItInngestClient } from "@buckit/inngest-events";
import { createLogger } from "@buckit/logger";
import { UsageMeteringService } from "@buckit/metering";
import {
  DefaultGoogleDriveTransport,
  DefaultS3DataTransport,
  ProviderConnectionService,
  ProviderCredentialResolver,
  StoragePoolService,
  assertSafeEndpointUrl,
  type GoogleOAuthConfig,
} from "@buckit/providers";
import {
  BucketLifecycleService,
  BucketStorageService,
  ObjectDataPlaneService,
  ReconciliationService,
  StoragePolicyService,
} from "@buckit/storage";
import { AlertService, createServiceTelemetry } from "@buckit/telemetry";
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
  const telemetry = createServiceTelemetry({
    service: env.OTEL_SERVICE_NAME ?? "worker",
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
  });
  const alerts = new AlertService({
    prisma,
    logger,
    metrics: telemetry.metrics,
    webhookUrl: env.ALERT_WEBHOOK_URL,
    validateWebhookUrl: (url) => {
      assertSafeEndpointUrl(url, { allowPrivateEndpoints: env.ALLOW_PRIVATE_PROVIDER_ENDPOINTS });
    },
  });
  const providerService = new ProviderConnectionService({
    prisma,
    kms,
    logger,
    googleOAuthConfig,
    allowPrivateEndpoints: env.ALLOW_PRIVATE_PROVIDER_ENDPOINTS,
    alerts,
    metrics: telemetry.metrics,
  });
  const poolService = new StoragePoolService({ prisma });
  const meteringService = new UsageMeteringService({ prisma });
  const storageService = new BucketStorageService({ prisma, metering: meteringService });
  const policyService = new StoragePolicyService({ prisma });
  const dataPlane = new ObjectDataPlaneService({
    prisma,
    policyService,
    metering: meteringService,
  });
  const lifecycleService = new BucketLifecycleService({ prisma, dataPlane });
  const defaultDriveTransport = new DefaultGoogleDriveTransport({
    maxRetries: env.PROVIDER_MAX_RETRIES,
    retryBaseMs: env.PROVIDER_RETRY_BASE_MS,
    retryMaxMs: env.PROVIDER_RETRY_MAX_MS,
    requestTimeoutMs: env.PROVIDER_REQUEST_TIMEOUT_MS,
    metrics: telemetry.metrics,
  });
  const credentialResolver = new ProviderCredentialResolver({
    prisma,
    kms,
    googleOAuthConfig,
    googleTransport: defaultDriveTransport,
  });
  const s3DataTransport = new DefaultS3DataTransport({
    allowPrivateEndpoints: env.ALLOW_PRIVATE_PROVIDER_ENDPOINTS,
    maxRetries: env.PROVIDER_MAX_RETRIES,
    retryBaseMs: env.PROVIDER_RETRY_BASE_MS,
    retryMaxMs: env.PROVIDER_RETRY_MAX_MS,
    requestTimeoutMs: env.PROVIDER_REQUEST_TIMEOUT_MS,
    metrics: telemetry.metrics,
  });
  const reconciliationService = new ReconciliationService({
    prisma,
    dataPlane,
    storageService,
    credentialResolver,
    driveTransport: defaultDriveTransport,
    s3Transport: s3DataTransport,
    logger,
    alerts,
    metrics: telemetry.metrics,
    staleUploadTtlMs: env.RECONCILIATION_STALE_UPLOAD_TTL_MS,
    abandonedMultipartTtlMs: env.RECONCILIATION_ABANDONED_MULTIPART_TTL_MS,
    maxRetryAttempts: env.PROVIDER_MAX_RETRIES,
    retryBaseMs: env.PROVIDER_RETRY_BASE_MS,
    retryMaxMs: env.PROVIDER_RETRY_MAX_MS,
  });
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
    meteringService,
    lifecycleService,
    reconciliationService,
    dataPlane,
    credentialResolver,
    driveTransport: defaultDriveTransport,
    s3Transport: s3DataTransport,
    telemetry,
    alerts,
    prisma,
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
