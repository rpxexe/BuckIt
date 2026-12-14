import { EnvKeyManagementProvider } from "@buckit/crypto";
import { createPrismaClient } from "@buckit/db";
import { managementApiEnvSchema, parseEnv } from "@buckit/env";
import { createRuntimeDependencies } from "@buckit/health";
import { createBuckItAuth } from "@buckit/identity";
import { createBuckItInngestClient } from "@buckit/inngest-events";
import { createLogger } from "@buckit/logger";
import {
  DefaultGoogleDriveTransport,
  DefaultS3DataTransport,
  DefaultS3HealthTransport,
  ProviderCredentialResolver,
  assertSafeEndpointUrl,
  type GoogleOAuthConfig,
} from "@buckit/providers";
import {
  BucketStorageService,
  ObjectDataPlaneService,
  ReconciliationService,
  StoragePolicyService,
} from "@buckit/storage";
import {
  AlertService,
  RedisRateLimiter,
  SlidingWindowRateLimiter,
  createServiceTelemetry,
} from "@buckit/telemetry";
import { buildManagementApiApp } from "./app.js";

function resolveGoogleOAuthConfig(
  env: ReturnType<typeof parseEnv<typeof managementApiEnvSchema>>,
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
      "Google OAuth environment variables are partially configured; Google Drive OAuth routes will return 503 until all three are set",
    );
    return undefined;
  }
  return { clientId, clientSecret, redirectUri };
}

async function main(): Promise<void> {
  const env = parseEnv(managementApiEnvSchema, process.env, "management-api");
  const logger = createLogger({ service: "management-api", level: env.LOG_LEVEL });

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
    service: env.OTEL_SERVICE_NAME ?? "management-api",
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
  const rateLimiter = env.RATE_LIMIT_ENABLED
    ? deps.rateLimitRedis
      ? new RedisRateLimiter({
          redis: deps.rateLimitRedis,
          windowMs: env.RATE_LIMIT_WINDOW_MS,
          maxRequests: env.RATE_LIMIT_MAX_REQUESTS,
          keyPrefix: "buckit:rl:api",
        })
      : new SlidingWindowRateLimiter({
          windowMs: env.RATE_LIMIT_WINDOW_MS,
          maxRequests: env.RATE_LIMIT_MAX_REQUESTS,
        })
    : undefined;
  const googleTransport = new DefaultGoogleDriveTransport({
    maxRetries: env.PROVIDER_MAX_RETRIES,
    retryBaseMs: env.PROVIDER_RETRY_BASE_MS,
    retryMaxMs: env.PROVIDER_RETRY_MAX_MS,
    requestTimeoutMs: env.PROVIDER_REQUEST_TIMEOUT_MS,
    metrics: telemetry.metrics,
  });
  const s3HealthTransport = new DefaultS3HealthTransport({
    allowPrivateEndpoints: env.ALLOW_PRIVATE_PROVIDER_ENDPOINTS,
    maxRetries: env.PROVIDER_MAX_RETRIES,
    retryBaseMs: env.PROVIDER_RETRY_BASE_MS,
    retryMaxMs: env.PROVIDER_RETRY_MAX_MS,
    requestTimeoutMs: env.PROVIDER_REQUEST_TIMEOUT_MS,
    metrics: telemetry.metrics,
  });
  const s3DataTransport = new DefaultS3DataTransport({
    allowPrivateEndpoints: env.ALLOW_PRIVATE_PROVIDER_ENDPOINTS,
    maxRetries: env.PROVIDER_MAX_RETRIES,
    retryBaseMs: env.PROVIDER_RETRY_BASE_MS,
    retryMaxMs: env.PROVIDER_RETRY_MAX_MS,
    requestTimeoutMs: env.PROVIDER_REQUEST_TIMEOUT_MS,
    metrics: telemetry.metrics,
  });
  const storageService = new BucketStorageService({ prisma });
  const policyService = new StoragePolicyService({ prisma });
  const dataPlane = new ObjectDataPlaneService({ prisma, policyService });
  const credentialResolver = new ProviderCredentialResolver({
    prisma,
    kms,
    googleOAuthConfig,
    googleTransport,
  });
  const reconciliationService = new ReconciliationService({
    prisma,
    dataPlane,
    storageService,
    credentialResolver,
    driveTransport: googleTransport,
    s3Transport: s3DataTransport,
    logger,
    alerts,
    metrics: telemetry.metrics,
  });

  const inngest = createBuckItInngestClient({
    appId: env.INNGEST_APP_ID,
    eventKey: env.INNGEST_EVENT_KEY,
    baseUrl: env.INNGEST_BASE_URL,
    isDev: env.NODE_ENV !== "production",
  });
  const auth = createBuckItAuth({
    prisma,
    secret: env.AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    trustedOrigins: env.TRUSTED_ORIGINS,
    isProduction: env.NODE_ENV === "production",
    logger,
  });

  const app = buildManagementApiApp({
    logger,
    trustProxy: env.TRUST_PROXY,
    checkPostgres: deps.checkPostgres,
    checkRedis: deps.checkRedis,
    prisma,
    auth,
    kms,
    googleOAuthConfig,
    googleTransport,
    s3Transport: s3HealthTransport,
    inngest,
    trustedOrigins: env.TRUSTED_ORIGINS,
    reconciliationService,
    storageService,
    rateLimiter,
    telemetry,
    alerts,
    allowPrivateProviderEndpoints: env.ALLOW_PRIVATE_PROVIDER_ENDPOINTS,
    onClose: async () => {
      await prisma.$disconnect();
      await deps.close();
    },
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down management-api");
    try {
      await app.close();
      process.exit(0);
    } catch (error) {
      logger.error({ err: error }, "error during management-api shutdown");
      process.exit(1);
    }
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ host: env.HOST, port: env.PORT });
}

void main().catch((error: unknown) => {
  const fallbackLogger = createLogger({ service: "management-api", level: "error" });
  fallbackLogger.fatal({ err: error }, "management-api failed to start");
  process.exit(1);
});
