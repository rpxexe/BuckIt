import type { ProviderConnectionStatus, ProviderType, QuotaConfidence } from "@buckit/db";

export const DEFAULT_QUOTA_STALE_AFTER_SECONDS = 3600;

export const PERSONAL_DRIVE_CAPACITY_DISCLAIMER =
  "Estimated from last observed provider quota; pooled personal Google Drive accounts do not guarantee commercial storage capacity or rate limits.";

export interface QuotaSnapshotInput {
  providerType: ProviderType;
  status: ProviderConnectionStatus;
  quotaTotalBytes: bigint | null;
  quotaUsedBytes: bigint | null;
  quotaAvailableBytes: bigint | null;
  reservedBytes: bigint;
  quotaSyncedAt: Date | null;
  rateLimitedUntil: Date | null;
  staleAfterSeconds?: number | undefined;
  minFreeReserveBytes?: bigint | undefined;
  now?: Date | undefined;
}

export interface EvaluatedQuotaSnapshot {
  confidence: QuotaConfidence;
  isStale: boolean;
  isRateLimited: boolean;
  ageSeconds: number | null;
  observedAvailableBytes: bigint | null;
  effectiveEstimatedAvailableBytes: bigint | null;
  isGuaranteed: false;
  disclaimer: string;
}

/**
 * Evaluates quota freshness, confidence, and estimated available headroom.
 * Never reports stale or personal Drive quota as guaranteed capacity.
 */
export function evaluateQuotaSnapshot(input: QuotaSnapshotInput): EvaluatedQuotaSnapshot {
  const now = input.now ?? new Date();
  const staleAfterSeconds = input.staleAfterSeconds ?? DEFAULT_QUOTA_STALE_AFTER_SECONDS;
  const minReserve = input.minFreeReserveBytes ?? 0n;
  const isRateLimited =
    input.rateLimitedUntil !== null && input.rateLimitedUntil.getTime() > now.getTime();

  if (input.providerType !== "GOOGLE_DRIVE") {
    return {
      confidence: "UNKNOWN",
      isStale: true,
      isRateLimited,
      ageSeconds: null,
      observedAvailableBytes: null,
      effectiveEstimatedAvailableBytes: null,
      isGuaranteed: false,
      disclaimer: PERSONAL_DRIVE_CAPACITY_DISCLAIMER,
    };
  }

  const ageSeconds =
    input.quotaSyncedAt !== null
      ? Math.max(0, Math.floor((now.getTime() - input.quotaSyncedAt.getTime()) / 1000))
      : null;

  const observedAvailable = input.quotaAvailableBytes;
  const effectiveAvailable =
    observedAvailable !== null
      ? observedAvailable > input.reservedBytes + minReserve
        ? observedAvailable - input.reservedBytes - minReserve
        : 0n
      : null;

  if (
    input.quotaSyncedAt === null ||
    observedAvailable === null ||
    ageSeconds === null ||
    input.status === "DISCONNECTED" ||
    input.status === "PENDING_OAUTH"
  ) {
    return {
      confidence: "UNKNOWN",
      isStale: true,
      isRateLimited,
      ageSeconds,
      observedAvailableBytes: observedAvailable,
      effectiveEstimatedAvailableBytes: effectiveAvailable,
      isGuaranteed: false,
      disclaimer: PERSONAL_DRIVE_CAPACITY_DISCLAIMER,
    };
  }

  if (ageSeconds > staleAfterSeconds) {
    return {
      confidence: "STALE",
      isStale: true,
      isRateLimited,
      ageSeconds,
      observedAvailableBytes: observedAvailable,
      effectiveEstimatedAvailableBytes: effectiveAvailable,
      isGuaranteed: false,
      disclaimer: PERSONAL_DRIVE_CAPACITY_DISCLAIMER,
    };
  }

  let confidence: QuotaConfidence;
  if (input.status === "ERROR") {
    confidence = "UNKNOWN";
  } else if (
    input.status === "DEGRADED" ||
    isRateLimited ||
    ageSeconds > Math.floor(staleAfterSeconds / 2)
  ) {
    confidence = "LOW";
  } else if (ageSeconds > Math.min(300, Math.floor(staleAfterSeconds / 4))) {
    confidence = "MEDIUM";
  } else {
    confidence = "HIGH";
  }

  return {
    confidence,
    isStale: false,
    isRateLimited,
    ageSeconds,
    observedAvailableBytes: observedAvailable,
    effectiveEstimatedAvailableBytes: effectiveAvailable,
    isGuaranteed: false,
    disclaimer: PERSONAL_DRIVE_CAPACITY_DISCLAIMER,
  };
}
