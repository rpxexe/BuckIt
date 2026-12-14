import type { ProviderType } from "./types";

export function formatBytes(raw: string | number | bigint | null | undefined): string {
  if (raw === null || raw === undefined) return "—";
  let value: number;
  if (typeof raw === "bigint") {
    value = Number(raw);
  } else if (typeof raw === "string") {
    if (raw.trim() === "") return "—";
    value = Number(raw);
  } else {
    value = raw;
  }
  if (!Number.isFinite(value) || value < 0) return "—";
  if (value === 0) return "0 B";

  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  const idx = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  const scaled = value / 1024 ** idx;
  const decimals = idx === 0 ? 0 : scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
  return `${scaled.toFixed(decimals)} ${units[idx]}`;
}

export function formatDateTime(value: string | Date | null | undefined): string {
  if (!value) return "Never";
  const d = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return "Invalid date";
  return d.toISOString().replace("T", " ").slice(0, 19) + " UTC";
}

export function formatRelativeTime(
  value: string | Date | null | undefined,
  now = Date.now(),
): string {
  if (!value) return "Never";
  const d = typeof value === "string" ? new Date(value) : value;
  const ts = d.getTime();
  if (Number.isNaN(ts)) return "Invalid";
  const diffSec = Math.round((now - ts) / 1000);
  if (Math.abs(diffSec) < 5) return "Just now";
  if (diffSec >= 0) {
    if (diffSec < 60) return `${diffSec}s ago`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return `${Math.floor(diffSec / 86400)}d ago`;
  }
  const absSec = Math.abs(diffSec);
  if (absSec < 60) return `in ${absSec}s`;
  if (absSec < 3600) return `in ${Math.floor(absSec / 60)}m`;
  if (absSec < 86400) return `in ${Math.floor(absSec / 3600)}h`;
  return `in ${Math.floor(absSec / 86400)}d`;
}

export function providerLabel(providerType: ProviderType): string {
  switch (providerType) {
    case "GOOGLE_DRIVE":
      return "Google Drive";
    case "AWS_S3":
      return "AWS S3";
    case "CLOUDFLARE_R2":
      return "Cloudflare R2";
    case "MINIO":
      return "MinIO";
    case "S3_COMPATIBLE":
      return "S3-Compatible";
  }
}

export function readConfigString(
  config: Record<string, unknown>,
  key: string,
  fallback = "",
): string {
  const value = config[key];
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

export function statusBadgeVariant(
  status: string,
): "success" | "warning" | "destructive" | "secondary" | "default" {
  switch (status) {
    case "CONNECTED":
    case "ACTIVE":
      return "success";
    case "DEGRADED":
    case "DRAINING":
    case "PENDING_OAUTH":
    case "PAUSED":
      return "warning";
    case "ERROR":
    case "REVOKED":
    case "DISABLED":
      return "destructive";
    case "DISCONNECTED":
      return "secondary";
    default:
      return "default";
  }
}

export function computeUsagePercentage(
  usedRaw: string | null | undefined,
  totalRaw: string | null | undefined,
): number {
  if (!usedRaw || !totalRaw) return 0;
  const used = Number(usedRaw);
  const total = Number(totalRaw);
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, (used / total) * 100));
}
