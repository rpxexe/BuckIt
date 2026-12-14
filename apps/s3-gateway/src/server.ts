import { EnvKeyManagementProvider } from "@buckit/crypto";
import { createPrismaClient } from "@buckit/db";
import { parseEnv, s3GatewayEnvSchema } from "@buckit/env";
import { createRuntimeDependencies } from "@buckit/health";
import { createLogger } from "@buckit/logger";
import { UsageMeteringService } from "@buckit/metering";
import {
  DefaultGoogleDriveTransport,
  DefaultS3DataTransport,
  assertSafeEndpointUrl,
  type GoogleOAuthConfig,
} from "@buckit/providers";
import {
  AlertService,
  RedisRateLimiter,
  SlidingWindowRateLimiter,
  createServiceTelemetry,
} from "@buckit/telemetry";
import { createS3GatewayServer } from "./app.js";

function resolveGoogleOAuthConfig(
  env: ReturnType<typeof parseEnv<typeof s3GatewayEnvSchema>>,
): GoogleOAuthConfig | undefined {
  if (
    env.GOOGLE_OAUTH_CLIENT_ID &&
    env.GOOGLE_OAUTH_CLIENT_SECRET &&
    env.GOOGLE_OAUTH_REDIRECT_URI
  ) {
    return {
      clientId: env.GOOGLE_OAUTH_CLIENT_ID,
      clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET,
      redirectUri: env.GOOGLE_OAUTH_REDIRECT_URI,
    };
  }
  return undefined;
}

function main(): void {
  const env = parseEnv(s3GatewayEnvSchema, process.env, "s3-gateway");
  const logger = createLogger({ service: "s3-gateway", level: env.LOG_LEVEL });

  if (!env.CREDENTIALS_ENCRYPTION_KEYS || !env.CREDENTIALS_ACTIVE_KEY_ID) {
    logger.fatal(
      "CREDENTIALS_ENCRYPTION_KEYS and CREDENTIALS_ACTIVE_KEY_ID are required to start s3-gateway",
    );
    process.exit(1);
  }

  const kms = EnvKeyManagementProvider.fromConfig(
    env.CREDENTIALS_ENCRYPTION_KEYS,
    env.CREDENTIALS_ACTIVE_KEY_ID,
  );
  const deps = createRuntimeDependencies({
    databaseUrl: env.DATABASE_URL,
    databasePoolMax: env.DATABASE_POOL_MAX,
    databaseHealthTimeoutMs: env.DATABASE_HEALTH_TIMEOUT_MS,
    redisUrl: env.REDIS_URL,
    redisHealthTimeoutMs: env.REDIS_HEALTH_TIMEOUT_MS,
    logger,
  });
  const prisma = createPrismaClient(deps.pool);
  const metering = new UsageMeteringService({ prisma });
  const telemetry = createServiceTelemetry({
    service: env.OTEL_SERVICE_NAME ?? "s3-gateway",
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
          keyPrefix: "buckit:rl:s3",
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
  const s3DataTransport = new DefaultS3DataTransport({
    allowPrivateEndpoints: env.ALLOW_PRIVATE_PROVIDER_ENDPOINTS,
    maxRetries: env.PROVIDER_MAX_RETRIES,
    retryBaseMs: env.PROVIDER_RETRY_BASE_MS,
    retryMaxMs: env.PROVIDER_RETRY_MAX_MS,
    requestTimeoutMs: env.PROVIDER_REQUEST_TIMEOUT_MS,
    metrics: telemetry.metrics,
  });

  const server = createS3GatewayServer({
    logger,
    checkPostgres: deps.checkPostgres,
    checkRedis: deps.checkRedis,
    prisma,
    kms,
    metering,
    region: env.S3_REGION,
    maxClockSkewSeconds: env.S3_MAX_CLOCK_SKEW_SECONDS,
    allowUnsignedPayload: env.S3_ALLOW_UNSIGNED_PAYLOAD,
    allowStreamingPayload: env.S3_ALLOW_STREAMING_PAYLOAD,
    driveSegmentSizeBytes: env.S3_DRIVE_SEGMENT_SIZE_BYTES,
    s3PartSizeBytes: env.S3_PART_SIZE_BYTES,
    minMultipartPartSizeBytes: env.S3_MIN_MULTIPART_PART_BYTES,
    maxObjectSizeBytes: BigInt(env.S3_MAX_OBJECT_SIZE_BYTES),
    maxPartSizeBytes: BigInt(env.S3_MAX_PART_SIZE_BYTES),
    maxMultipartParts: env.S3_MAX_MULTIPART_PARTS,
    uploadConcurrency: env.S3_UPLOAD_CONCURRENCY,
    googleOAuthConfig: resolveGoogleOAuthConfig(env),
    googleTransport,
    driveDataTransport: googleTransport,
    s3DataTransport,
    rateLimiter,
    telemetry,
    alerts,
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, "shutting down s3-gateway");
    server.close((closeErr) => {
      void prisma
        .$disconnect()
        .then(() => deps.close())
        .then(() => {
          process.exit(closeErr ? 1 : 0);
        })
        .catch((err: unknown) => {
          logger.error({ err }, "error during s3-gateway shutdown");
          process.exit(1);
        });
    });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  server.listen(env.PORT, env.HOST, () => {
    logger.info({ host: env.HOST, port: env.PORT, region: env.S3_REGION }, "s3-gateway listening");
  });
}

try {
  main();
} catch (error) {
  const fallbackLogger = createLogger({ service: "s3-gateway", level: "error" });
  fallbackLogger.fatal({ err: error }, "s3-gateway failed to start");
  process.exit(1);
}
