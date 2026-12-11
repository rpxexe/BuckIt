import { HeadBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { redactStringSecrets } from "@buckit/logger";
import {
  PROVIDER_CAPABILITIES,
  type ProviderHealthCheckResult,
  type ProviderQuotaResult,
  type StorageProviderContract,
} from "../contract.js";
import type { S3Credentials, S3PublicConfig } from "../schemas.js";

export interface S3HealthTransport {
  headBucket(params: {
    endpoint: string;
    region: string;
    bucket: string;
    forcePathStyle: boolean;
    accessKeyId: string;
    secretAccessKey: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<void>;
}

export class DefaultS3HealthTransport implements S3HealthTransport {
  async headBucket(params: {
    endpoint: string;
    region: string;
    bucket: string;
    forcePathStyle: boolean;
    accessKeyId: string;
    secretAccessKey: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<void> {
    const client = new S3Client({
      endpoint: params.endpoint,
      region: params.region,
      forcePathStyle: params.forcePathStyle,
      credentials: {
        accessKeyId: params.accessKeyId,
        secretAccessKey: params.secretAccessKey,
      },
      maxAttempts: 2,
    });

    try {
      const signal = params.abortSignal ?? AbortSignal.timeout(5000);
      await client.send(new HeadBucketCommand({ Bucket: params.bucket }), {
        abortSignal: signal,
      });
    } finally {
      client.destroy();
    }
  }
}

const S3_QUOTA_UNSUPPORTED: ProviderQuotaResult = {
  supported: false,
  reason: "S3-compatible providers do not expose a standard bucket quota API",
};

function sanitizeS3ErrorMessage(error: unknown, credentials: S3Credentials): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactStringSecrets(raw)
    .replaceAll(credentials.accessKeyId, "[REDACTED]")
    .replaceAll(credentials.secretAccessKey, "[REDACTED]");
}

function extractS3ErrorCode(error: unknown): string {
  if (error && typeof error === "object") {
    const record = error as { name?: unknown; Code?: unknown; code?: unknown };
    if (typeof record.Code === "string" && record.Code.length > 0) return record.Code;
    if (typeof record.code === "string" && record.code.length > 0) return record.code;
    if (typeof record.name === "string" && record.name.length > 0) return record.name;
  }
  return "S3_HEALTH_CHECK_FAILED";
}

export class S3CompatibleProviderAdapter implements StorageProviderContract<
  S3PublicConfig,
  S3Credentials
> {
  readonly providerType = "S3_COMPATIBLE" as const;
  readonly capabilities = PROVIDER_CAPABILITIES.S3_COMPATIBLE;
  private readonly transport: S3HealthTransport;

  constructor(transport: S3HealthTransport = new DefaultS3HealthTransport()) {
    this.transport = transport;
  }

  async checkHealth(context: {
    config: S3PublicConfig;
    credentials: S3Credentials;
    abortSignal?: AbortSignal | undefined;
  }): Promise<ProviderHealthCheckResult> {
    const startedAt = performance.now();
    const checkedAt = new Date();

    try {
      await this.transport.headBucket({
        endpoint: context.config.endpoint,
        region: context.config.region,
        bucket: context.config.bucket,
        forcePathStyle: context.config.forcePathStyle,
        accessKeyId: context.credentials.accessKeyId,
        secretAccessKey: context.credentials.secretAccessKey,
        abortSignal: context.abortSignal,
      });

      return {
        healthy: true,
        status: "CONNECTED",
        latencyMs: Math.round(performance.now() - startedAt),
        checkedAt,
        quota: S3_QUOTA_UNSUPPORTED,
      };
    } catch (error) {
      return {
        healthy: false,
        status: "ERROR",
        latencyMs: Math.round(performance.now() - startedAt),
        checkedAt,
        errorCode: extractS3ErrorCode(error),
        errorMessage: sanitizeS3ErrorMessage(error, context.credentials),
        quota: S3_QUOTA_UNSUPPORTED,
      };
    }
  }

  async getQuota(): Promise<ProviderQuotaResult> {
    return Promise.resolve(S3_QUOTA_UNSUPPORTED);
  }
}
