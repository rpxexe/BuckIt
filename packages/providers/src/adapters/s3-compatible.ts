import { Readable } from "node:stream";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { redactStringSecrets } from "@buckit/logger";
import { TimeoutError, retryWithBackoff, withTimeout, type TelemetryRegistry } from "@buckit/telemetry";
import {
  PROVIDER_CAPABILITIES,
  type ProviderCapabilities,
  type ProviderHealthCheckResult,
  type ProviderQuotaResult,
  type S3ProviderType,
  type StorageProviderContract,
} from "../contract.js";
import type { S3ChecksumMode, S3Credentials, S3PublicConfig } from "../schemas.js";
import { resolveAndValidateEndpointHost, type DnsLookupFn } from "../ssrf.js";

export interface S3TransportResilienceOptions {
  allowPrivateEndpoints?: boolean | undefined;
  requestTimeoutMs?: number | undefined;
  maxRetries?: number | undefined;
  retryBaseMs?: number | undefined;
  retryMaxMs?: number | undefined;
  dnsLookup?: DnsLookupFn | undefined;
  metrics?: TelemetryRegistry | undefined;
}

function isTransientS3TransportError(error: unknown): boolean {
  if (error instanceof TimeoutError) return true;
  if (!error || typeof error !== "object") return false;
  const errObj = error as {
    name?: unknown;
    code?: unknown;
    Code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const status = errObj.$metadata?.httpStatusCode;
  if (typeof status === "number") {
    if (status === 429 || status === 408 || status >= 500) return true;
    if (status >= 400 && status < 500) return false;
  }
  const rawCode = errObj.Code ?? errObj.code ?? errObj.name;
  const code = typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : "";
  if (
    code === "SlowDown" ||
    code === "Throttling" ||
    code === "TooManyRequests" ||
    code === "ServiceUnavailable" ||
    code === "InternalError" ||
    code === "RequestTimeout" ||
    code === "ECONNRESET" ||
    code === "ETIMEDOUT" ||
    code === "ECONNREFUSED" ||
    code === "EPIPE" ||
    code === "TimeoutError"
  ) {
    return true;
  }
  return false;
}

export interface S3ProviderDialect {
  readonly providerType: S3ProviderType;
  readonly defaultRegion: string;
  readonly defaultForcePathStyle: boolean;
  readonly requestChecksumCalculation: S3ChecksumMode;
  readonly responseChecksumValidation: S3ChecksumMode;
  readonly unsupportedQuotaReason: string;
}

export const S3_PROVIDER_DIALECTS: Readonly<Record<S3ProviderType, S3ProviderDialect>> = {
  S3_COMPATIBLE: {
    providerType: "S3_COMPATIBLE",
    defaultRegion: "us-east-1",
    defaultForcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    unsupportedQuotaReason: "S3-compatible providers do not expose a standard bucket quota API",
  },
  AWS_S3: {
    providerType: "AWS_S3",
    defaultRegion: "us-east-1",
    defaultForcePathStyle: false,
    requestChecksumCalculation: "WHEN_SUPPORTED",
    responseChecksumValidation: "WHEN_SUPPORTED",
    unsupportedQuotaReason: "AWS S3 does not expose a bucket capacity quota API over S3 API",
  },
  CLOUDFLARE_R2: {
    providerType: "CLOUDFLARE_R2",
    defaultRegion: "auto",
    defaultForcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    unsupportedQuotaReason: "Cloudflare R2 does not expose an S3 bucket capacity quota API",
  },
  MINIO: {
    providerType: "MINIO",
    defaultRegion: "us-east-1",
    defaultForcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    unsupportedQuotaReason: "MinIO bucket quota is not exposed via standard S3 HeadBucket APIs",
  },
};

export function buildS3ClientOptions(
  providerType: S3ProviderType,
  config: Pick<S3PublicConfig, "endpoint" | "region" | "forcePathStyle" | "checksumMode">,
  credentials: S3Credentials,
  maxAttempts = 2,
): S3ClientConfig {
  const dialect = S3_PROVIDER_DIALECTS[providerType];
  const requestChecksumCalculation = config.checksumMode ?? dialect.requestChecksumCalculation;
  const responseChecksumValidation = config.checksumMode ?? dialect.responseChecksumValidation;

  return {
    endpoint: config.endpoint,
    region: config.region || dialect.defaultRegion,
    forcePathStyle: config.forcePathStyle,
    requestChecksumCalculation,
    responseChecksumValidation,
    credentials: {
      accessKeyId: credentials.accessKeyId,
      secretAccessKey: credentials.secretAccessKey,
    },
    maxAttempts,
  };
}

export interface S3HealthTransport {
  headBucket(params: {
    providerType?: S3ProviderType | undefined;
    endpoint: string;
    region: string;
    bucket: string;
    forcePathStyle: boolean;
    checksumMode?: S3ChecksumMode | undefined;
    accessKeyId: string;
    secretAccessKey: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<void>;
}

export class DefaultS3HealthTransport implements S3HealthTransport {
  private readonly options: S3TransportResilienceOptions;

  constructor(options: S3TransportResilienceOptions = {}) {
    this.options = options;
  }

  async headBucket(params: {
    providerType?: S3ProviderType | undefined;
    endpoint: string;
    region: string;
    bucket: string;
    forcePathStyle: boolean;
    checksumMode?: S3ChecksumMode | undefined;
    accessKeyId: string;
    secretAccessKey: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<void> {
    await resolveAndValidateEndpointHost(params.endpoint, {
      allowPrivateEndpoints: this.options.allowPrivateEndpoints,
      dnsLookup: this.options.dnsLookup,
    });

    const providerType = params.providerType ?? "S3_COMPATIBLE";
    const timeoutMs = this.options.requestTimeoutMs ?? 5000;
    const maxRetries = this.options.maxRetries ?? 2;

    await retryWithBackoff(
      async () => {
        const client = createS3Client(
          providerType,
          {
            endpoint: params.endpoint,
            region: params.region,
            forcePathStyle: params.forcePathStyle,
            ...(params.checksumMode !== undefined ? { checksumMode: params.checksumMode } : {}),
          },
          {
            accessKeyId: params.accessKeyId,
            secretAccessKey: params.secretAccessKey,
          },
          1,
        );
        try {
          await withTimeout(
            (signal) =>
              client.send(new HeadBucketCommand({ Bucket: params.bucket }), {
                abortSignal: signal,
              }),
            timeoutMs,
            "s3.headBucket",
            params.abortSignal,
          );
        } finally {
          client.destroy();
        }
      },
      {
        operation: "s3.headBucket",
        maxAttempts: maxRetries,
        baseDelayMs: this.options.retryBaseMs ?? 100,
        maxDelayMs: this.options.retryMaxMs ?? 1000,
        shouldRetry: isTransientS3TransportError,
        abortSignal: params.abortSignal,
      },
    );
  }
}

export interface S3DataTransport {
  putObjectStream(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    body: Readable | Uint8Array;
    contentLength?: number | undefined;
    contentType?: string | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<{ etag?: string | undefined }>;
  createMultipartUpload(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    contentType?: string | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<{ uploadId: string }>;
  uploadPart(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    uploadId: string;
    partNumber: number;
    body: Uint8Array;
    abortSignal?: AbortSignal | undefined;
  }): Promise<{ etag: string }>;
  completeMultipartUpload(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    uploadId: string;
    parts: Array<{ partNumber: number; etag: string }>;
    abortSignal?: AbortSignal | undefined;
  }): Promise<{ etag?: string | undefined }>;
  abortMultipartUpload(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    uploadId: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<void>;
  getObjectStream(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    range?: { start: bigint; end: bigint } | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<{
    stream: Readable;
    contentLength?: bigint | undefined;
    contentType?: string | undefined;
    etag?: string | undefined;
  }>;
  deleteObject(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<void>;
}

function createS3Client(
  providerType: S3ProviderType,
  config: Pick<S3PublicConfig, "endpoint" | "region" | "forcePathStyle" | "checksumMode">,
  credentials: S3Credentials,
  maxAttempts = 1,
): S3Client {
  return new S3Client(buildS3ClientOptions(providerType, config, credentials, maxAttempts));
}

function toNodeReadable(body: unknown): Readable {
  if (!body) {
    return Readable.from([]);
  }
  if (body instanceof Readable) {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Readable.from([body]);
  }
  if (typeof (body as { transformToWebStream?: unknown }).transformToWebStream === "function") {
    const webStream = (
      body as { transformToWebStream: () => NodeWebReadableStream<Uint8Array> }
    ).transformToWebStream();
    return Readable.fromWeb(webStream);
  }
  if (typeof (body as { getReader?: unknown }).getReader === "function") {
    return Readable.fromWeb(body as NodeWebReadableStream<Uint8Array>);
  }
  return Readable.from([]);
}

export class DefaultS3DataTransport implements S3DataTransport {
  private readonly options: S3TransportResilienceOptions;

  constructor(options: S3TransportResilienceOptions = {}) {
    this.options = options;
  }

  private async validateEndpoint(endpoint: string): Promise<void> {
    await resolveAndValidateEndpointHost(endpoint, {
      allowPrivateEndpoints: this.options.allowPrivateEndpoints,
      dnsLookup: this.options.dnsLookup,
    });
  }

  async putObjectStream(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    body: Readable | Uint8Array;
    contentLength?: number | undefined;
    contentType?: string | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<{ etag?: string | undefined }> {
    await this.validateEndpoint(params.config.endpoint);
    const timeoutMs = this.options.requestTimeoutMs ?? 30_000;
    const sendOnce = async () => {
      const client = createS3Client(
        params.providerType ?? "S3_COMPATIBLE",
        params.config,
        params.credentials,
      );
      try {
        const out = await withTimeout(
          (signal) =>
            client.send(
              new PutObjectCommand({
                Bucket: params.config.bucket,
                Key: params.key,
                Body: params.body,
                ...(params.contentLength !== undefined
                  ? { ContentLength: params.contentLength }
                  : {}),
                ...(params.contentType !== undefined ? { ContentType: params.contentType } : {}),
              }),
              { abortSignal: signal },
            ),
          timeoutMs,
          "s3.putObject",
          params.abortSignal,
        );
        return { etag: out.ETag };
      } finally {
        client.destroy();
      }
    };

    // Only retry when body is a replayable Uint8Array buffer (streams cannot be replayed safely)
    if (params.body instanceof Uint8Array) {
      return retryWithBackoff(() => sendOnce(), {
        operation: "s3.putObject",
        maxAttempts: this.options.maxRetries ?? 3,
        baseDelayMs: this.options.retryBaseMs ?? 150,
        maxDelayMs: this.options.retryMaxMs ?? 3000,
        shouldRetry: isTransientS3TransportError,
        abortSignal: params.abortSignal,
        onRetry: () => {
          this.options.metrics?.incCounter(
            "buckit_provider_retries_total",
            "Bounded provider retry attempts",
            1,
            { operation: "putObject", providerType: params.providerType ?? "S3_COMPATIBLE" },
          );
        },
      });
    }
    return sendOnce();
  }

  async createMultipartUpload(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    contentType?: string | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<{ uploadId: string }> {
    await this.validateEndpoint(params.config.endpoint);
    const timeoutMs = this.options.requestTimeoutMs ?? 15_000;
    return retryWithBackoff(
      async () => {
        const client = createS3Client(
          params.providerType ?? "S3_COMPATIBLE",
          params.config,
          params.credentials,
        );
        try {
          const out = await withTimeout(
            (signal) =>
              client.send(
                new CreateMultipartUploadCommand({
                  Bucket: params.config.bucket,
                  Key: params.key,
                  ...(params.contentType !== undefined ? { ContentType: params.contentType } : {}),
                }),
                { abortSignal: signal },
              ),
            timeoutMs,
            "s3.createMultipartUpload",
            params.abortSignal,
          );
          if (!out.UploadId) {
            throw new Error("Remote S3 provider did not return an UploadId");
          }
          return { uploadId: out.UploadId };
        } finally {
          client.destroy();
        }
      },
      {
        operation: "s3.createMultipartUpload",
        maxAttempts: this.options.maxRetries ?? 3,
        baseDelayMs: this.options.retryBaseMs ?? 150,
        maxDelayMs: this.options.retryMaxMs ?? 3000,
        shouldRetry: isTransientS3TransportError,
        abortSignal: params.abortSignal,
      },
    );
  }

  async uploadPart(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    uploadId: string;
    partNumber: number;
    body: Uint8Array;
    abortSignal?: AbortSignal | undefined;
  }): Promise<{ etag: string }> {
    const client = createS3Client(
      params.providerType ?? "S3_COMPATIBLE",
      params.config,
      params.credentials,
    );
    try {
      const out = await client.send(
        new UploadPartCommand({
          Bucket: params.config.bucket,
          Key: params.key,
          UploadId: params.uploadId,
          PartNumber: params.partNumber,
          Body: params.body,
          ContentLength: params.body.byteLength,
        }),
        params.abortSignal ? { abortSignal: params.abortSignal } : {},
      );
      if (!out.ETag) {
        throw new Error(`Remote S3 UploadPart ${params.partNumber} did not return an ETag`);
      }
      return { etag: out.ETag };
    } finally {
      client.destroy();
    }
  }

  async completeMultipartUpload(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    uploadId: string;
    parts: Array<{ partNumber: number; etag: string }>;
    abortSignal?: AbortSignal | undefined;
  }): Promise<{ etag?: string | undefined }> {
    const client = createS3Client(
      params.providerType ?? "S3_COMPATIBLE",
      params.config,
      params.credentials,
    );
    try {
      const out = await client.send(
        new CompleteMultipartUploadCommand({
          Bucket: params.config.bucket,
          Key: params.key,
          UploadId: params.uploadId,
          MultipartUpload: {
            Parts: params.parts
              .slice()
              .sort((a, b) => a.partNumber - b.partNumber)
              .map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
          },
        }),
        params.abortSignal ? { abortSignal: params.abortSignal } : {},
      );
      return { etag: out.ETag };
    } finally {
      client.destroy();
    }
  }

  async abortMultipartUpload(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    uploadId: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<void> {
    await this.validateEndpoint(params.config.endpoint);
    const timeoutMs = this.options.requestTimeoutMs ?? 15_000;
    await retryWithBackoff(
      async () => {
        const client = createS3Client(
          params.providerType ?? "S3_COMPATIBLE",
          params.config,
          params.credentials,
        );
        try {
          await withTimeout(
            (signal) =>
              client.send(
                new AbortMultipartUploadCommand({
                  Bucket: params.config.bucket,
                  Key: params.key,
                  UploadId: params.uploadId,
                }),
                { abortSignal: signal },
              ),
            timeoutMs,
            "s3.abortMultipartUpload",
            params.abortSignal,
          );
        } finally {
          client.destroy();
        }
      },
      {
        operation: "s3.abortMultipartUpload",
        maxAttempts: this.options.maxRetries ?? 3,
        baseDelayMs: this.options.retryBaseMs ?? 150,
        maxDelayMs: this.options.retryMaxMs ?? 3000,
        shouldRetry: isTransientS3TransportError,
        abortSignal: params.abortSignal,
      },
    );
  }

  async getObjectStream(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    range?: { start: bigint; end: bigint } | undefined;
    abortSignal?: AbortSignal | undefined;
  }): Promise<{
    stream: Readable;
    contentLength?: bigint | undefined;
    contentType?: string | undefined;
    etag?: string | undefined;
  }> {
    await this.validateEndpoint(params.config.endpoint);
    const timeoutMs = this.options.requestTimeoutMs ?? 30_000;
    return retryWithBackoff(
      async () => {
        const client = createS3Client(
          params.providerType ?? "S3_COMPATIBLE",
          params.config,
          params.credentials,
        );
        let handedOff = false;
        try {
          const out = await withTimeout(
            (signal) =>
              client.send(
                new GetObjectCommand({
                  Bucket: params.config.bucket,
                  Key: params.key,
                  ...(params.range
                    ? { Range: `bytes=${params.range.start.toString()}-${params.range.end.toString()}` }
                    : {}),
                }),
                { abortSignal: signal },
              ),
            timeoutMs,
            "s3.getObject",
            params.abortSignal,
          );
          const stream = toNodeReadable(out.Body);
          handedOff = true;
          stream.once("close", () => client.destroy());
          stream.once("error", () => client.destroy());
          return {
            stream,
            contentLength: out.ContentLength !== undefined ? BigInt(out.ContentLength) : undefined,
            contentType: out.ContentType,
            etag: out.ETag,
          };
        } finally {
          if (!handedOff) {
            client.destroy();
          }
        }
      },
      {
        operation: "s3.getObject",
        maxAttempts: this.options.maxRetries ?? 3,
        baseDelayMs: this.options.retryBaseMs ?? 150,
        maxDelayMs: this.options.retryMaxMs ?? 3000,
        shouldRetry: isTransientS3TransportError,
        abortSignal: params.abortSignal,
        onRetry: () => {
          this.options.metrics?.incCounter(
            "buckit_provider_retries_total",
            "Bounded provider retry attempts",
            1,
            { operation: "getObject", providerType: params.providerType ?? "S3_COMPATIBLE" },
          );
        },
      },
    );
  }

  async deleteObject(params: {
    providerType?: S3ProviderType | undefined;
    config: S3PublicConfig;
    credentials: S3Credentials;
    key: string;
    abortSignal?: AbortSignal | undefined;
  }): Promise<void> {
    await this.validateEndpoint(params.config.endpoint);
    const timeoutMs = this.options.requestTimeoutMs ?? 15_000;
    await retryWithBackoff(
      async () => {
        const client = createS3Client(
          params.providerType ?? "S3_COMPATIBLE",
          params.config,
          params.credentials,
        );
        try {
          await withTimeout(
            (signal) =>
              client.send(
                new DeleteObjectCommand({
                  Bucket: params.config.bucket,
                  Key: params.key,
                }),
                { abortSignal: signal },
              ),
            timeoutMs,
            "s3.deleteObject",
            params.abortSignal,
          );
        } finally {
          client.destroy();
        }
      },
      {
        operation: "s3.deleteObject",
        maxAttempts: this.options.maxRetries ?? 3,
        baseDelayMs: this.options.retryBaseMs ?? 150,
        maxDelayMs: this.options.retryMaxMs ?? 3000,
        shouldRetry: isTransientS3TransportError,
        abortSignal: params.abortSignal,
        onRetry: () => {
          this.options.metrics?.incCounter(
            "buckit_provider_retries_total",
            "Bounded provider retry attempts",
            1,
            { operation: "deleteObject", providerType: params.providerType ?? "S3_COMPATIBLE" },
          );
        },
      },
    );
  }
}

function buildS3QuotaUnsupported(providerType: S3ProviderType): ProviderQuotaResult {
  return {
    supported: false,
    reason: S3_PROVIDER_DIALECTS[providerType].unsupportedQuotaReason,
  };
}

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

function isS3RateLimitError(error: unknown, errorCode: string): boolean {
  if (
    errorCode === "SlowDown" ||
    errorCode === "TooManyRequests" ||
    errorCode === "Throttling" ||
    errorCode === "RequestLimitExceeded"
  ) {
    return true;
  }
  if (error && typeof error === "object") {
    const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata
      ?.httpStatusCode;
    if (status === 429) {
      return true;
    }
  }
  return false;
}

export class BaseS3ProviderAdapter implements StorageProviderContract<
  S3PublicConfig,
  S3Credentials
> {
  readonly providerType: S3ProviderType;
  readonly capabilities: ProviderCapabilities;
  private readonly transport: S3HealthTransport;
  private readonly quotaResult: ProviderQuotaResult;

  constructor(
    providerType: S3ProviderType = "S3_COMPATIBLE",
    transport: S3HealthTransport = new DefaultS3HealthTransport(),
  ) {
    this.providerType = providerType;
    this.capabilities = PROVIDER_CAPABILITIES[providerType];
    this.transport = transport;
    this.quotaResult = buildS3QuotaUnsupported(providerType);
  }

  async checkHealth(context: {
    config: S3PublicConfig;
    credentials: S3Credentials;
    abortSignal?: AbortSignal | undefined;
  }): Promise<ProviderHealthCheckResult> {
    const startedAt = performance.now();
    const checkedAt = new Date();
    const checksumMode =
      context.config.checksumMode ??
      S3_PROVIDER_DIALECTS[this.providerType].requestChecksumCalculation;

    try {
      await this.transport.headBucket({
        providerType: this.providerType,
        endpoint: context.config.endpoint,
        region: context.config.region,
        bucket: context.config.bucket,
        forcePathStyle: context.config.forcePathStyle,
        checksumMode,
        accessKeyId: context.credentials.accessKeyId,
        secretAccessKey: context.credentials.secretAccessKey,
        abortSignal: context.abortSignal,
      });

      return {
        healthy: true,
        status: "CONNECTED",
        latencyMs: Math.round(performance.now() - startedAt),
        checkedAt,
        quota: this.quotaResult,
      };
    } catch (error) {
      const errorCode = extractS3ErrorCode(error);
      const rateLimited = isS3RateLimitError(error, errorCode);
      return {
        healthy: false,
        status: rateLimited ? "DEGRADED" : "ERROR",
        latencyMs: Math.round(performance.now() - startedAt),
        checkedAt,
        errorCode,
        errorMessage: sanitizeS3ErrorMessage(error, context.credentials),
        ...(rateLimited ? { retryAfterSeconds: 30 } : {}),
        quota: this.quotaResult,
      };
    }
  }

  async getQuota(): Promise<ProviderQuotaResult> {
    return Promise.resolve(this.quotaResult);
  }
}

export class S3CompatibleProviderAdapter extends BaseS3ProviderAdapter {
  constructor(transport: S3HealthTransport = new DefaultS3HealthTransport()) {
    super("S3_COMPATIBLE", transport);
  }
}
