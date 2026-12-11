import type { ProviderConnectionStatus, ProviderType } from "@buckit/db";

export interface ProviderCapabilities {
  readonly supportsHealthCheck: boolean;
  readonly supportsQuota: boolean;
  readonly supportsOAuthRefresh: boolean;
  readonly supportsRangeRead: boolean;
  readonly supportsNativeMultipart: boolean;
  readonly supportsServerSideCopy: boolean;
  readonly supportsConditionalPut: boolean;
  readonly maxSingleObjectBytes: number | null;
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
    maxSingleObjectBytes: 5 * 1024 * 1024 * 1024 * 1024,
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
    maxSingleObjectBytes: 5 * 1024 * 1024 * 1024,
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
