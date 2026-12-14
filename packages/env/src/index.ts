import { z } from "zod";

export const NODE_ENV_VALUES = ["development", "test", "production"] as const;
export const LOG_LEVEL_VALUES = [
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
] as const;

const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value === "string" && value.trim() === "") {
    return undefined;
  }
  return value;
};

const booleanStringSchema = (defaultValue: boolean) =>
  z.preprocess((value) => {
    if (value === undefined || value === "") {
      return defaultValue;
    }
    if (typeof value === "boolean") {
      return value;
    }
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (normalized === "true" || normalized === "1") {
        return true;
      }
      if (normalized === "false" || normalized === "0") {
        return false;
      }
    }
    return value;
  }, z.boolean());

const postgresUrlSchema = z
  .string()
  .trim()
  .min(1, "DATABASE_URL is required")
  .refine(
    (value) => value.startsWith("postgres://") || value.startsWith("postgresql://"),
    "DATABASE_URL must use postgres:// or postgresql:// scheme",
  );

const optionalRedisUrlSchema = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .refine(
      (value) => value.startsWith("redis://") || value.startsWith("rediss://"),
      "REDIS_URL must use redis:// or rediss:// scheme",
    )
    .optional(),
);

export const baseServiceEnvSchema = z.object({
  NODE_ENV: z.enum(NODE_ENV_VALUES).default("development"),
  LOG_LEVEL: z.enum(LOG_LEVEL_VALUES).default("info"),
});

export function createHttpServerEnvSchema(defaultPort: number) {
  return z.object({
    HOST: z.string().trim().min(1).default("0.0.0.0"),
    PORT: z.coerce.number().int().min(1).max(65535).default(defaultPort),
    TRUST_PROXY: booleanStringSchema(false),
  });
}

export const databaseEnvSchema = z.object({
  DATABASE_URL: postgresUrlSchema,
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_HEALTH_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(2000),
});

export const redisEnvSchema = z.object({
  REDIS_URL: optionalRedisUrlSchema,
  REDIS_HEALTH_TIMEOUT_MS: z.coerce.number().int().min(100).max(30000).default(1500),
});

export const authEnvSchema = z.object({
  AUTH_SECRET: z.string().trim().min(32, "AUTH_SECRET must be at least 32 characters"),
  BETTER_AUTH_URL: z.preprocess(
    emptyToUndefined,
    z.string().url("BETTER_AUTH_URL must be a valid URL").default("http://localhost:3001"),
  ),
  TRUSTED_ORIGINS: z
    .string()
    .trim()
    .default("http://localhost:3000,http://localhost:3001")
    .transform((value) =>
      value
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
});

const providerEncryptionBaseSchema = z.object({
  CREDENTIALS_ENCRYPTION_KEYS: z.string().trim().min(1, "CREDENTIALS_ENCRYPTION_KEYS is required"),
  CREDENTIALS_ACTIVE_KEY_ID: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{1,32}$/, "CREDENTIALS_ACTIVE_KEY_ID must be 1-32 [a-zA-Z0-9_-]"),
});

function validateEncryptionKeyRing(
  data: { CREDENTIALS_ENCRYPTION_KEYS: string; CREDENTIALS_ACTIVE_KEY_ID: string },
  ctx: z.RefinementCtx,
): void {
  const entries = data.CREDENTIALS_ENCRYPTION_KEYS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const keyIds = new Set<string>();

  for (const entry of entries) {
    const idx = entry.indexOf(":");
    if (idx <= 0) {
      ctx.addIssue({
        code: "custom",
        path: ["CREDENTIALS_ENCRYPTION_KEYS"],
        message: "Entries must use '<keyId>:<hex64_or_base64>' format",
      });
      return;
    }
    const keyId = entry.slice(0, idx).trim();
    const material = entry.slice(idx + 1).trim();
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(keyId)) {
      ctx.addIssue({
        code: "custom",
        path: ["CREDENTIALS_ENCRYPTION_KEYS"],
        message: `Invalid keyId '${keyId}'`,
      });
      return;
    }
    const decoded = /^[0-9a-fA-F]{64}$/.test(material)
      ? Buffer.from(material, "hex")
      : Buffer.from(material, "base64");
    if (decoded.length !== 32) {
      ctx.addIssue({
        code: "custom",
        path: ["CREDENTIALS_ENCRYPTION_KEYS"],
        message: `Key '${keyId}' must decode to exactly 32 bytes`,
      });
      return;
    }
    keyIds.add(keyId);
  }

  if (!keyIds.has(data.CREDENTIALS_ACTIVE_KEY_ID)) {
    ctx.addIssue({
      code: "custom",
      path: ["CREDENTIALS_ACTIVE_KEY_ID"],
      message: "CREDENTIALS_ACTIVE_KEY_ID must exist in CREDENTIALS_ENCRYPTION_KEYS",
    });
  }
}

export const providerEncryptionEnvSchema =
  providerEncryptionBaseSchema.superRefine(validateEncryptionKeyRing);

export const googleOAuthEnvSchema = z.object({
  GOOGLE_OAUTH_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  GOOGLE_OAUTH_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  GOOGLE_OAUTH_REDIRECT_URI: z.preprocess(
    emptyToUndefined,
    z.string().url("GOOGLE_OAUTH_REDIRECT_URI must be a valid URL").optional(),
  ),
});

export const inngestEnvSchema = z.object({
  INNGEST_APP_ID: z.preprocess(emptyToUndefined, z.string().trim().min(1).default("buckit")),
  INNGEST_EVENT_KEY: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  INNGEST_SIGNING_KEY: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  INNGEST_BASE_URL: z.preprocess(
    emptyToUndefined,
    z.string().url("INNGEST_BASE_URL must be a valid URL").optional(),
  ),
});

export const observabilityAndLimitsEnvSchema = z.object({
  OTEL_SERVICE_NAME: z.preprocess(emptyToUndefined, z.string().trim().min(1).max(64).optional()),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.preprocess(
    emptyToUndefined,
    z.string().url("OTEL_EXPORTER_OTLP_ENDPOINT must be a valid URL").optional(),
  ),
  ALERT_WEBHOOK_URL: z.preprocess(
    emptyToUndefined,
    z.string().url("ALERT_WEBHOOK_URL must be a valid URL").optional(),
  ),
  RATE_LIMIT_ENABLED: booleanStringSchema(true),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3600000).default(60000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(1).max(1000000).default(1200),
  ALLOW_PRIVATE_PROVIDER_ENDPOINTS: booleanStringSchema(false),
  PROVIDER_MAX_RETRIES: z.coerce.number().int().min(1).max(10).default(3),
  PROVIDER_RETRY_BASE_MS: z.coerce.number().int().min(10).max(30000).default(150),
  PROVIDER_RETRY_MAX_MS: z.coerce.number().int().min(50).max(60000).default(5000),
  PROVIDER_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(500).max(600000).default(30000),
});

export const managementApiEnvSchema = baseServiceEnvSchema
  .merge(createHttpServerEnvSchema(3001))
  .merge(databaseEnvSchema)
  .merge(redisEnvSchema)
  .merge(authEnvSchema)
  .merge(providerEncryptionBaseSchema)
  .merge(googleOAuthEnvSchema)
  .merge(inngestEnvSchema)
  .merge(observabilityAndLimitsEnvSchema)
  .superRefine(validateEncryptionKeyRing);

export const s3GatewayProtocolEnvSchema = z.object({
  S3_REGION: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/, "S3_REGION must use lowercase alphanumeric characters and hyphens")
    .default("us-east-1"),
  S3_MAX_CLOCK_SKEW_SECONDS: z.coerce.number().int().min(1).max(86400).default(900),
  S3_ALLOW_UNSIGNED_PAYLOAD: booleanStringSchema(true),
  S3_ALLOW_STREAMING_PAYLOAD: booleanStringSchema(true),
  S3_DRIVE_SEGMENT_SIZE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(512 * 1024 * 1024)
    .default(16 * 1024 * 1024),
  S3_PART_SIZE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(512 * 1024 * 1024)
    .default(8 * 1024 * 1024),
  S3_MIN_MULTIPART_PART_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(512 * 1024 * 1024)
    .default(5 * 1024 * 1024),
  S3_MAX_OBJECT_SIZE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(5 * 1024 * 1024 * 1024 * 1024)
    .default(5 * 1024 * 1024 * 1024),
  S3_MAX_PART_SIZE_BYTES: z.coerce
    .number()
    .int()
    .min(1024)
    .max(5 * 1024 * 1024 * 1024)
    .default(512 * 1024 * 1024),
  S3_MAX_MULTIPART_PARTS: z.coerce.number().int().min(1).max(10000).default(10000),
  S3_UPLOAD_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(2),
  CREDENTIALS_ENCRYPTION_KEYS: z.preprocess(emptyToUndefined, z.string().trim().min(1).optional()),
  CREDENTIALS_ACTIVE_KEY_ID: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_-]{1,32}$/, "CREDENTIALS_ACTIVE_KEY_ID must be 1-32 [a-zA-Z0-9_-]")
      .optional(),
  ),
});

export const s3GatewayEnvSchema = baseServiceEnvSchema
  .merge(createHttpServerEnvSchema(3002))
  .merge(databaseEnvSchema)
  .merge(redisEnvSchema)
  .merge(googleOAuthEnvSchema)
  .merge(observabilityAndLimitsEnvSchema)
  .merge(s3GatewayProtocolEnvSchema)
  .superRefine((data, ctx) => {
    const hasKeys = data.CREDENTIALS_ENCRYPTION_KEYS !== undefined;
    const hasActiveId = data.CREDENTIALS_ACTIVE_KEY_ID !== undefined;
    if (hasKeys !== hasActiveId) {
      ctx.addIssue({
        code: "custom",
        path: [hasKeys ? "CREDENTIALS_ACTIVE_KEY_ID" : "CREDENTIALS_ENCRYPTION_KEYS"],
        message:
          "CREDENTIALS_ENCRYPTION_KEYS and CREDENTIALS_ACTIVE_KEY_ID must both be set when configuring encryption",
      });
      return;
    }
    if (hasKeys && hasActiveId) {
      validateEncryptionKeyRing(
        {
          CREDENTIALS_ENCRYPTION_KEYS: data.CREDENTIALS_ENCRYPTION_KEYS!,
          CREDENTIALS_ACTIVE_KEY_ID: data.CREDENTIALS_ACTIVE_KEY_ID!,
        },
        ctx,
      );
    }
  });

export const workerEnvSchema = baseServiceEnvSchema
  .merge(createHttpServerEnvSchema(3003))
  .merge(databaseEnvSchema)
  .merge(redisEnvSchema)
  .merge(providerEncryptionBaseSchema)
  .merge(googleOAuthEnvSchema)
  .merge(inngestEnvSchema)
  .merge(observabilityAndLimitsEnvSchema)
  .extend({
    RECONCILIATION_STALE_UPLOAD_TTL_MS: z.coerce
      .number()
      .int()
      .min(60_000)
      .max(7 * 24 * 60 * 60 * 1000)
      .default(15 * 60 * 1000),
    RECONCILIATION_ABANDONED_MULTIPART_TTL_MS: z.coerce
      .number()
      .int()
      .min(60_000)
      .max(30 * 24 * 60 * 60 * 1000)
      .default(24 * 60 * 60 * 1000),
  })
  .superRefine(validateEncryptionKeyRing);

export const dashboardEnvSchema = baseServiceEnvSchema
  .merge(createHttpServerEnvSchema(3000))
  .merge(databaseEnvSchema)
  .merge(redisEnvSchema)
  .extend({
    MANAGEMENT_API_URL: z.preprocess(
      emptyToUndefined,
      z.string().url("MANAGEMENT_API_URL must be a valid URL").default("http://localhost:3001"),
    ),
  });

export type ManagementApiEnv = z.infer<typeof managementApiEnvSchema>;
export type S3GatewayEnv = z.infer<typeof s3GatewayEnvSchema>;
export type WorkerEnv = z.infer<typeof workerEnvSchema>;
export type DashboardEnv = z.infer<typeof dashboardEnvSchema>;

export interface EnvValidationIssue {
  path: string;
  message: string;
}

/**
 * Error thrown when environment validation fails.
 * Never embeds raw environment variable values in its message to avoid secret leakage.
 */
export class EnvValidationError extends Error {
  readonly serviceName: string;
  readonly issues: readonly EnvValidationIssue[];

  constructor(serviceName: string, issues: readonly EnvValidationIssue[]) {
    const details = issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    super(`Invalid environment configuration for ${serviceName}: ${details}`);
    this.name = "EnvValidationError";
    this.serviceName = serviceName;
    this.issues = issues;
  }
}

/**
 * Validates raw environment variables against a Zod schema and fails fast with redacted error messages.
 */
export function parseEnv<TSchema extends z.ZodType>(
  schema: TSchema,
  source: Record<string, string | undefined>,
  serviceName: string,
): z.infer<TSchema> {
  const result = schema.safeParse(source);
  if (!result.success) {
    const issues: EnvValidationIssue[] = result.error.issues.map((issue) => ({
      path: issue.path.length > 0 ? issue.path.join(".") : "(root)",
      message: issue.message,
    }));
    throw new EnvValidationError(serviceName, issues);
  }
  return result.data;
}
