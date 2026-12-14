import type { ProviderConnectionStatus, ProviderType } from "@buckit/db";

export const S3_PROVIDER_TYPES = ["S3_COMPATIBLE", "AWS_S3", "CLOUDFLARE_R2", "MINIO"] as const;

export type S3ProviderType = (typeof S3_PROVIDER_TYPES)[number];

export function isS3ProviderType(providerType: ProviderType): providerType is S3ProviderType {
  return (
    providerType === "S3_COMPATIBLE" ||
    providerType === "AWS_S3" ||
    providerType === "CLOUDFLARE_R2" ||
    providerType === "MINIO"
  );
}

export interface ProviderCapabilities {
  readonly supportsHealthCheck: boolean;
  readonly supportsQuota: boolean;
  readonly supportsOAuthRefresh: boolean;
  readonly supportsRangeRead: boolean;
  readonly supportsNativeMultipart: boolean;
  readonly supportsServerSideCopy: boolean;
  readonly supportsConditionalPut: boolean;
  readonly supportsFlexibleChecksums: boolean;
  readonly supportsPathStyle: boolean;
  readonly supportsVirtualHostedStyle: boolean;
  readonly preferredAddressingStyle: "path" | "virtual-hosted";
  readonly maxSingleObjectBytes: number | null;
  readonly minMultipartPartBytes: number | null;
  readonly maxMultipartParts: number | null;
  readonly consistencyModel: "strong" | "eventual";
}

export const PROVIDER_CAPABILITIES: Readonly<Record<ProviderType, ProviderCapabilities>> = {
  GOOGLE_DRIVE: {
    supportsHealthCheck: true,
    supportsQuota: true,
    supportsOAuthRefresh: true,
    supportsRangeRead: true,
    supportsNativeMultipart: false,
    supportsServerSideCopy: false,
    supportsConditionalPut: false,
    supportsFlexibleChecksums: false,
    supportsPathStyle: false,
    supportsVirtualHostedStyle: false,
    preferredAddressingStyle: "path",
    maxSingleObjectBytes: 5 * 1024 * 1024 * 1024 * 1024,
    minMultipartPartBytes: null,
    maxMultipartParts: null,
    consistencyModel: "eventual",
  },
  S3_COMPATIBLE: {
    supportsHealthCheck: true,
    supportsQuota: false,
    supportsOAuthRefresh: false,
    supportsRangeRead: true,
    supportsNativeMultipart: true,
    supportsServerSideCopy: true,
    supportsConditionalPut: true,
    supportsFlexibleChecksums: false,
    supportsPathStyle: true,
    supportsVirtualHostedStyle: true,
    preferredAddressingStyle: "path",
    maxSingleObjectBytes: 5 * 1024 * 1024 * 1024,
    minMultipartPartBytes: 5 * 1024 * 1024,
    maxMultipartParts: 10_000,
    consistencyModel: "strong",
  },
  AWS_S3: {
    supportsHealthCheck: true,
    supportsQuota: false,
    supportsOAuthRefresh: false,
    supportsRangeRead: true,
    supportsNativeMultipart: true,
    supportsServerSideCopy: true,
    supportsConditionalPut: true,
    supportsFlexibleChecksums: true,
    supportsPathStyle: true,
    supportsVirtualHostedStyle: true,
    preferredAddressingStyle: "virtual-hosted",
    maxSingleObjectBytes: 5 * 1024 * 1024 * 1024,
    minMultipartPartBytes: 5 * 1024 * 1024,
    maxMultipartParts: 10_000,
    consistencyModel: "strong",
  },
  CLOUDFLARE_R2: {
    supportsHealthCheck: true,
    supportsQuota: false,
    supportsOAuthRefresh: false,
    supportsRangeRead: true,
    supportsNativeMultipart: true,
    supportsServerSideCopy: true,
    supportsConditionalPut: true,
    supportsFlexibleChecksums: false,
    supportsPathStyle: true,
    supportsVirtualHostedStyle: false,
    preferredAddressingStyle: "path",
    maxSingleObjectBytes: 5 * 1024 * 1024 * 1024,
    minMultipartPartBytes: 5 * 1024 * 1024,
    maxMultipartParts: 10_000,
    consistencyModel: "strong",
  },
  MINIO: {
    supportsHealthCheck: true,
    supportsQuota: false,
    supportsOAuthRefresh: false,
    supportsRangeRead: true,
    supportsNativeMultipart: true,
    supportsServerSideCopy: true,
    supportsConditionalPut: true,
    supportsFlexibleChecksums: false,
    supportsPathStyle: true,
    supportsVirtualHostedStyle: true,
    preferredAddressingStyle: "path",
    maxSingleObjectBytes: 5 * 1024 * 1024 * 1024,
    minMultipartPartBytes: 5 * 1024 * 1024,
    maxMultipartParts: 10_000,
    consistencyModel: "strong",
  },
};

export type ProviderQuotaResult =
  | {
      supported: true;
      totalBytes: bigint | null;
      usedBytes: bigint | null;
      availableBytes: bigint | null;
      syncedAt: Date;
    }
  | {
      supported: false;
      reason: string;
    };

export interface ProviderHealthCheckResult {
  healthy: boolean;
  status: ProviderConnectionStatus;
  latencyMs: number;
  checkedAt: Date;
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
  retryAfterSeconds?: number | undefined;
  quota: ProviderQuotaResult;
}

/**
 * Storage provider contract implemented in Phase 3 for connection health,
 * capabilities, and quota inspection. Object streaming operations are deferred to Phase 4+.
 */
export interface StorageProviderContract<TConfig, TCredentials> {
  readonly providerType: ProviderType;
  readonly capabilities: ProviderCapabilities;
  checkHealth(context: {
    config: TConfig;
    credentials: TCredentials;
    abortSignal?: AbortSignal | undefined;
  }): Promise<ProviderHealthCheckResult>;
  getQuota(context: {
    config: TConfig;
    credentials: TCredentials;
    abortSignal?: AbortSignal | undefined;
  }): Promise<ProviderQuotaResult>;
}
