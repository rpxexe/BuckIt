export type RoleKey = "OWNER" | "ADMIN" | "MEMBER" | "READONLY";

export type ProviderType = "GOOGLE_DRIVE" | "S3_COMPATIBLE" | "AWS_S3" | "CLOUDFLARE_R2" | "MINIO";

export type ProviderConnectionStatus =
  "PENDING_OAUTH" | "CONNECTED" | "DEGRADED" | "ERROR" | "DISCONNECTED";

export type PoolAllocationPolicy = "MOST_AVAILABLE" | "ROUND_ROBIN" | "PRIORITY";
export type PoolStatus = "ACTIVE" | "PAUSED";
export type MemberStatus = "ACTIVE" | "DRAINING" | "DISABLED";
export type StoragePolicyMode = "PINNED_PROVIDER" | "PREFERRED_POOL" | "PREFERRED_PROVIDER_GROUP";
export type PlacementFailurePolicy = "FAIL_FAST" | "FALLBACK_TO_SECONDARY";
export type QuotaConfidence = "HIGH" | "MEDIUM" | "LOW" | "UNKNOWN";

export const ROLE_PERMISSIONS: Readonly<Record<RoleKey, ReadonlySet<string>>> = {
  OWNER: new Set([
    "org:read",
    "org:update",
    "org:delete",
    "member:read",
    "member:invite",
    "member:update_role",
    "member:remove",
    "project:read",
    "project:create",
    "project:update",
    "project:delete",
    "provider:read",
    "provider:create",
    "provider:update",
    "provider:delete",
    "pool:read",
    "pool:create",
    "pool:update",
    "pool:delete",
    "policy:read",
    "policy:create",
    "policy:update",
    "policy:delete",
    "bucket:read",
    "bucket:create",
    "bucket:update",
    "bucket:delete",
    "object:read",
    "object:write",
    "object:delete",
    "access_key:read",
    "access_key:create",
    "access_key:revoke",
    "audit:read",
  ]),
  ADMIN: new Set([
    "org:read",
    "org:update",
    "member:read",
    "member:invite",
    "member:update_role",
    "member:remove",
    "project:read",
    "project:create",
    "project:update",
    "project:delete",
    "provider:read",
    "provider:create",
    "provider:update",
    "provider:delete",
    "pool:read",
    "pool:create",
    "pool:update",
    "pool:delete",
    "policy:read",
    "policy:create",
    "policy:update",
    "policy:delete",
    "bucket:read",
    "bucket:create",
    "bucket:update",
    "bucket:delete",
    "object:read",
    "object:write",
    "object:delete",
    "access_key:read",
    "access_key:create",
    "access_key:revoke",
    "audit:read",
  ]),
  MEMBER: new Set([
    "org:read",
    "member:read",
    "project:read",
    "provider:read",
    "pool:read",
    "policy:read",
    "bucket:read",
    "bucket:create",
    "object:read",
    "object:write",
    "object:delete",
    "access_key:read",
    "audit:read",
  ]),
  READONLY: new Set([
    "org:read",
    "member:read",
    "project:read",
    "provider:read",
    "pool:read",
    "policy:read",
    "bucket:read",
    "object:read",
    "access_key:read",
  ]),
};

export function hasPermission(roleKey: RoleKey | undefined | null, permission: string): boolean {
  if (!roleKey) return false;
  return ROLE_PERMISSIONS[roleKey]?.has(permission) ?? false;
}

export interface OrganizationSummaryDto {
  id: string;
  name: string;
  slug: string;
  status: string;
  roleKey: RoleKey;
}

export interface MeResponseDto {
  user: {
    id: string;
    email: string;
    name: string;
  };
  session: {
    id: string;
    activeOrganizationId: string | null;
  };
  organizations: OrganizationSummaryDto[];
}

export interface ProjectDto {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  description: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderCapabilitiesDto {
  supportsHealthCheck: boolean;
  supportsQuota: boolean;
  supportsOAuthRefresh: boolean;
  supportsRangeRead: boolean;
  supportsNativeMultipart: boolean;
  supportsServerSideCopy: boolean;
  supportsConditionalPut: boolean;
  supportsFlexibleChecksums: boolean;
  supportsPathStyle: boolean;
  supportsVirtualHostedStyle: boolean;
  preferredAddressingStyle: "path" | "virtual-hosted";
  maxSingleObjectBytes: number | null;
  minMultipartPartBytes: number | null;
  maxMultipartParts: number | null;
  consistencyModel: "strong" | "eventual";
}

export interface ProviderConnectionDto {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  providerType: ProviderType;
  status: ProviderConnectionStatus;
  publicConfig: Record<string, unknown>;
  capabilities: ProviderCapabilitiesDto;
  encryptionKeyId: string | null;
  tokenExpiresAt: string | null;
  quotaTotalBytes: string | null;
  quotaUsedBytes: string | null;
  quotaAvailableBytes: string | null;
  quotaSyncedAt: string | null;
  quotaConfidence: QuotaConfidence;
  quotaIsStale: boolean;
  quotaObservationAgeSeconds: number | null;
  quotaIsGuaranteed: false;
  quotaDisclaimer: string;
  reservedBytes: string;
  rateLimitedUntil: string | null;
  consecutiveFailures: number;
  lastHealthCheckAt: string | null;
  lastHealthStatus: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoragePoolMemberDto {
  id: string;
  poolId: string;
  providerConnectionId: string;
  priority: number;
  weight: number;
  status: MemberStatus;
  lastAllocatedAt: string | null;
  connection: ProviderConnectionDto;
}

export interface StoragePoolDto {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  allocationPolicy: PoolAllocationPolicy;
  status: PoolStatus;
  quotaStaleAfterSeconds: number;
  minFreeReserveBytes: string;
  roundRobinCursor: number;
  createdAt: string;
  updatedAt: string;
  totalEstimatedAvailableBytes: string;
  totalReservedBytes: string;
  isCapacityGuaranteed: false;
  disclaimer: string;
  members: StoragePoolMemberDto[];
}

export interface PolicyMemberDto {
  id: string;
  storagePolicyId: string;
  providerConnectionId: string;
  priority: number;
  weight: number;
  isPreferred: boolean;
  status: MemberStatus;
  lastAllocatedAt: string | null;
  connection: ProviderConnectionDto;
}

export interface StoragePolicyDto {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  description: string | null;
  isDefault: boolean;
  mode: StoragePolicyMode;
  allocationPolicy: PoolAllocationPolicy;
  failurePolicy: PlacementFailurePolicy;
  pinnedProviderConnectionId: string | null;
  preferredPoolId: string | null;
  quotaStaleAfterSeconds: number;
  minFreeReserveBytes: string;
  allowStaleQuota: boolean;
  roundRobinCursor: number;
  createdAt: string;
  updatedAt: string;
  members: PolicyMemberDto[];
}

export interface BucketDto {
  id: string;
  organizationId: string;
  projectId: string;
  name: string;
  defaultStoragePolicyId: string | null;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface ObjectSegmentDto {
  id: string;
  segmentIndex: number;
  partNumber: number | null;
  providerConnectionId: string;
  byteOffset: string;
  sizeBytes: string;
  remoteFileId: string | null;
  remoteObjectKey: string | null;
  remoteEtag: string | null;
  checksumSha256: string | null;
  status: string;
  isCurrent: boolean;
}

export interface StorageObjectDto {
  id: string;
  organizationId: string;
  bucketId: string;
  key: string;
  sizeBytes: string;
  contentType: string;
  etag: string | null;
  checksumSha256: string | null;
  currentVersion: string;
  status: string;
  committedAt: string | null;
  createdAt: string;
  updatedAt: string;
  segments?: ObjectSegmentDto[] | undefined;
}

export interface ListObjectsPageResponseDto {
  objects: StorageObjectDto[];
  nextCursor: string | null;
  isTruncated: boolean;
}

export interface S3AccessKeyDto {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  description: string | null;
  accessKeyId: string;
  secretLast4: string;
  encryptionKeyId: string;
  roleKey: RoleKey;
  status: "ACTIVE" | "REVOKED";
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreatedS3AccessKeyResponseDto {
  accessKey: S3AccessKeyDto;
  secretAccessKey: string;
}

export interface AuditEventDto {
  id: string;
  organizationId: string | null;
  actorUserId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  metadata: Record<string, unknown>;
  ipAddress: string | null;
  requestId: string | null;
  createdAt: string;
}

export interface OrgMemberDto {
  id: string;
  organizationId: string;
  userId: string;
  status: string;
  createdAt: string;
  role: {
    key: RoleKey;
    name: string;
  };
  user: {
    id: string;
    name: string;
    email: string;
    status: string;
  };
}

export interface SessionDto {
  id: string;
  ipAddress: string | null;
  userAgent: string | null;
  activeOrganizationId: string | null;
  expiresAt: string;
  createdAt: string;
  isCurrent: boolean;
}
