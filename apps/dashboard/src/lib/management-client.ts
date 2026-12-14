import type {
  AuditEventDto,
  BucketDto,
  CreatedS3AccessKeyResponseDto,
  ListObjectsPageResponseDto,
  MeResponseDto,
  OrgMemberDto,
  ProviderCapabilitiesDto,
  ProviderConnectionDto,
  ProviderType,
  ProjectDto,
  RoleKey,
  S3AccessKeyDto,
  SessionDto,
  StorageObjectDto,
  StoragePolicyDto,
  StoragePoolDto,
} from "./types";

export class ManagementApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly issues: Array<{ path: string; message: string }>;

  constructor(
    status: number,
    code: string,
    message: string,
    issues: Array<{ path: string; message: string }> = [],
  ) {
    super(message);
    this.name = "ManagementApiError";
    this.status = status;
    this.code = code;
    this.issues = issues;
  }
}

async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const response = await fetch(path, {
    ...init,
    headers,
    credentials: "include",
    cache: "no-store",
  });

  if (response.status === 204) {
    return undefined as T;
  }

  const text = await response.text();
  let parsed: Record<string, unknown> | null = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const code =
      parsed && typeof parsed["error"] === "string" ? parsed["error"] : `HTTP_${response.status}`;
    const message =
      parsed && typeof parsed["message"] === "string"
        ? parsed["message"]
        : response.statusText || "Request failed";
    const issues =
      parsed && Array.isArray(parsed["issues"])
        ? (parsed["issues"] as Array<{ path: string; message: string }>)
        : [];
    throw new ManagementApiError(response.status, code, message, issues);
  }

  return parsed as T;
}

export const managementClient = {
  // ── Auth & Session ────────────────────────────────────────────────────────
  signInEmail(payload: { email: string; password: string }) {
    return apiRequest<unknown>("/api/auth/sign-in/email", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  signUpEmail(payload: { name: string; email: string; password: string }) {
    return apiRequest<unknown>("/api/auth/sign-up/email", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  signOut() {
    return apiRequest<unknown>("/api/auth/sign-out", {
      method: "POST",
      body: JSON.stringify({}),
    });
  },
  getMe() {
    return apiRequest<MeResponseDto>("/api/v1/me");
  },
  listSessions() {
    return apiRequest<{ sessions: SessionDto[] }>("/api/v1/sessions");
  },
  revokeSession(sessionId: string) {
    return apiRequest<void>(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
    });
  },
  revokeOtherSessions() {
    return apiRequest<{ revokedCount: number }>("/api/v1/sessions/others", {
      method: "DELETE",
    });
  },

  // ── Organizations, Projects & Members ─────────────────────────────────────
  createOrganization(payload: { name: string; slug?: string | undefined }) {
    return apiRequest<{ organization: { id: string; name: string; slug: string } }>(
      "/api/v1/orgs",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  },
  switchOrganization(orgId: string) {
    return apiRequest<unknown>(`/api/v1/orgs/${encodeURIComponent(orgId)}/switch`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  },
  updateOrganization(orgId: string, payload: { name: string }) {
    return apiRequest<unknown>(`/api/v1/orgs/${encodeURIComponent(orgId)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    });
  },
  listProjects(orgId: string) {
    return apiRequest<{ projects: ProjectDto[] }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/projects`,
    );
  },
  createProject(orgId: string, payload: { name: string; description?: string | undefined }) {
    return apiRequest<{ project: ProjectDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/projects`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  },
  listMembers(orgId: string) {
    return apiRequest<{ members: OrgMemberDto[] }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/members`,
    );
  },
  addMember(orgId: string, payload: { email: string; roleKey: RoleKey }) {
    return apiRequest<{ member: OrgMemberDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/members`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
  },
  updateMemberRole(orgId: string, userId: string, payload: { roleKey: RoleKey }) {
    return apiRequest<{ member: OrgMemberDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(payload),
      },
    );
  },
  removeMember(orgId: string, userId: string) {
    return apiRequest<void>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/members/${encodeURIComponent(userId)}`,
      {
        method: "DELETE",
      },
    );
  },

  // ── Providers ─────────────────────────────────────────────────────────────
  getProviderCapabilities() {
    return apiRequest<{ capabilities: Record<ProviderType, ProviderCapabilitiesDto> }>(
      "/api/v1/providers/capabilities",
    );
  },
  listProviders(orgId: string) {
    return apiRequest<{ providers: ProviderConnectionDto[] }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers`,
    );
  },
  createAwsS3Provider(
    orgId: string,
    payload: {
      name: string;
      projectId?: string | null | undefined;
      region: string;
      endpoint?: string | undefined;
      bucket: string;
      forcePathStyle?: boolean | undefined;
      accessKeyId: string;
      secretAccessKey: string;
      verifyOnCreate?: boolean | undefined;
    },
  ) {
    return apiRequest<{ provider: ProviderConnectionDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers/aws-s3`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },
  createCloudflareR2Provider(
    orgId: string,
    payload: {
      name: string;
      projectId?: string | null | undefined;
      accountId?: string | undefined;
      endpoint?: string | undefined;
      region?: string | undefined;
      bucket: string;
      accessKeyId: string;
      secretAccessKey: string;
      verifyOnCreate?: boolean | undefined;
    },
  ) {
    return apiRequest<{ provider: ProviderConnectionDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers/cloudflare-r2`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },
  createMinioProvider(
    orgId: string,
    payload: {
      name: string;
      projectId?: string | null | undefined;
      endpoint: string;
      region: string;
      bucket: string;
      forcePathStyle?: boolean | undefined;
      accessKeyId: string;
      secretAccessKey: string;
      verifyOnCreate?: boolean | undefined;
    },
  ) {
    return apiRequest<{ provider: ProviderConnectionDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers/minio`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },
  createS3CompatibleProvider(
    orgId: string,
    payload: {
      name: string;
      projectId?: string | null | undefined;
      endpoint: string;
      region: string;
      bucket: string;
      forcePathStyle: boolean;
      accessKeyId: string;
      secretAccessKey: string;
      verifyOnCreate?: boolean | undefined;
    },
  ) {
    return apiRequest<{ provider: ProviderConnectionDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers/s3`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },
  startGoogleDriveOAuth(
    orgId: string,
    payload: { name: string; projectId?: string | null | undefined },
  ) {
    return apiRequest<{ authorizationUrl: string; expiresAt: string }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers/google-drive/oauth/start`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },
  completeGoogleDriveOAuth(orgId: string, payload: { code: string; state: string }) {
    return apiRequest<{ provider: ProviderConnectionDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers/google-drive/oauth/callback`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },
  checkProviderHealth(orgId: string, providerId: string) {
    return apiRequest<{ connection: ProviderConnectionDto; healthy: boolean; latencyMs: number }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers/${encodeURIComponent(providerId)}/health-check`,
      { method: "POST", body: JSON.stringify({}) },
    );
  },
  refreshProviderToken(orgId: string, providerId: string) {
    return apiRequest<{ provider: ProviderConnectionDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers/${encodeURIComponent(providerId)}/refresh-token`,
      { method: "POST", body: JSON.stringify({}) },
    );
  },
  rotateProviderKey(orgId: string, providerId: string) {
    return apiRequest<{ provider: ProviderConnectionDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers/${encodeURIComponent(providerId)}/rotate-key`,
      { method: "POST", body: JSON.stringify({}) },
    );
  },
  disconnectProvider(orgId: string, providerId: string) {
    return apiRequest<{ provider: ProviderConnectionDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/providers/${encodeURIComponent(providerId)}`,
      { method: "DELETE" },
    );
  },

  // ── Drive Pools ───────────────────────────────────────────────────────────
  listPools(orgId: string) {
    return apiRequest<{ pools: StoragePoolDto[] }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/pools`,
    );
  },
  createPool(
    orgId: string,
    payload: {
      name: string;
      projectId?: string | null | undefined;
      allocationPolicy: "MOST_AVAILABLE" | "ROUND_ROBIN" | "PRIORITY";
      quotaStaleAfterSeconds?: number | undefined;
      minFreeReserveBytes?: string | undefined;
    },
  ) {
    return apiRequest<{ pool: StoragePoolDto }>(`/api/v1/orgs/${encodeURIComponent(orgId)}/pools`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  updatePool(
    orgId: string,
    poolId: string,
    payload: {
      name?: string | undefined;
      status?: "ACTIVE" | "PAUSED" | undefined;
      allocationPolicy?: "MOST_AVAILABLE" | "ROUND_ROBIN" | "PRIORITY" | undefined;
    },
  ) {
    return apiRequest<{ pool: StoragePoolDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/pools/${encodeURIComponent(poolId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    );
  },
  deletePool(orgId: string, poolId: string) {
    return apiRequest<void>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/pools/${encodeURIComponent(poolId)}`,
      { method: "DELETE" },
    );
  },
  addPoolMember(
    orgId: string,
    poolId: string,
    payload: {
      providerConnectionId: string;
      priority?: number | undefined;
      weight?: number | undefined;
    },
  ) {
    return apiRequest<{ pool: StoragePoolDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/pools/${encodeURIComponent(poolId)}/members`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },
  updatePoolMember(
    orgId: string,
    poolId: string,
    connectionId: string,
    payload: {
      status?: "ACTIVE" | "DRAINING" | "DISABLED" | undefined;
      priority?: number | undefined;
    },
  ) {
    return apiRequest<{ pool: StoragePoolDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/pools/${encodeURIComponent(poolId)}/members/${encodeURIComponent(connectionId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    );
  },
  removePoolMember(orgId: string, poolId: string, connectionId: string) {
    return apiRequest<{ pool: StoragePoolDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/pools/${encodeURIComponent(poolId)}/members/${encodeURIComponent(connectionId)}`,
      { method: "DELETE" },
    );
  },
  refreshPool(orgId: string, poolId: string, mode: "sync" | "async" = "sync") {
    return apiRequest<{ mode: string; pool?: StoragePoolDto; queuedCount?: number }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/pools/${encodeURIComponent(poolId)}/refresh`,
      { method: "POST", body: JSON.stringify({ mode }) },
    );
  },

  // ── Storage Policies ──────────────────────────────────────────────────────
  listPolicies(orgId: string, projectId?: string) {
    const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    return apiRequest<{ policies: StoragePolicyDto[] }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/storage-policies${q}`,
    );
  },
  createPolicy(orgId: string, payload: Record<string, unknown>) {
    return apiRequest<{ policy: StoragePolicyDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/storage-policies`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },
  updatePolicy(orgId: string, policyId: string, payload: Record<string, unknown>) {
    return apiRequest<{ policy: StoragePolicyDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/storage-policies/${encodeURIComponent(policyId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    );
  },
  deletePolicy(orgId: string, policyId: string) {
    return apiRequest<void>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/storage-policies/${encodeURIComponent(policyId)}`,
      { method: "DELETE" },
    );
  },

  // ── Buckets & Objects ─────────────────────────────────────────────────────
  listBuckets(orgId: string, projectId?: string) {
    const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    return apiRequest<{ buckets: BucketDto[] }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/buckets${q}`,
    );
  },
  createBucket(
    orgId: string,
    payload: {
      name: string;
      projectId: string;
      defaultStoragePolicyId?: string | null | undefined;
    },
  ) {
    return apiRequest<{ bucket: BucketDto }>(`/api/v1/orgs/${encodeURIComponent(orgId)}/buckets`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },
  updateBucket(
    orgId: string,
    bucketId: string,
    payload: { defaultStoragePolicyId: string | null },
  ) {
    return apiRequest<{ bucket: BucketDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/buckets/${encodeURIComponent(bucketId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    );
  },
  deleteBucket(orgId: string, bucketId: string) {
    return apiRequest<void>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/buckets/${encodeURIComponent(bucketId)}`,
      { method: "DELETE" },
    );
  },
  listObjectsPage(
    orgId: string,
    bucketId: string,
    params?: {
      prefix?: string | undefined;
      cursor?: string | undefined;
      limit?: number | undefined;
    },
  ) {
    const search = new URLSearchParams();
    if (params?.prefix) search.set("prefix", params.prefix);
    if (params?.cursor) search.set("cursor", params.cursor);
    if (params?.limit) search.set("limit", String(params.limit));
    const qs = search.toString();
    return apiRequest<ListObjectsPageResponseDto>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/buckets/${encodeURIComponent(bucketId)}/objects${qs ? `?${qs}` : ""}`,
    );
  },
  getObject(orgId: string, bucketId: string, key: string) {
    return apiRequest<{ object: StorageObjectDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/buckets/${encodeURIComponent(bucketId)}/object?key=${encodeURIComponent(key)}`,
    );
  },
  deleteObject(orgId: string, bucketId: string, key: string) {
    return apiRequest<{ object: StorageObjectDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/buckets/${encodeURIComponent(bucketId)}/object?key=${encodeURIComponent(key)}`,
      { method: "DELETE" },
    );
  },

  // ── S3 Access Keys & Audit Activity ───────────────────────────────────────
  listAccessKeys(orgId: string, projectId?: string) {
    const q = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
    return apiRequest<{ accessKeys: S3AccessKeyDto[] }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/access-keys${q}`,
    );
  },
  createAccessKey(
    orgId: string,
    payload: {
      name: string;
      description?: string | undefined;
      projectId?: string | null | undefined;
      roleKey: RoleKey;
      expiresAt?: string | null | undefined;
    },
  ) {
    return apiRequest<CreatedS3AccessKeyResponseDto>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/access-keys`,
      { method: "POST", body: JSON.stringify(payload) },
    );
  },
  revokeAccessKey(orgId: string, keyId: string) {
    return apiRequest<{ accessKey: S3AccessKeyDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/access-keys/${encodeURIComponent(keyId)}`,
      { method: "DELETE" },
    );
  },
  rotateAccessKeyEncryption(orgId: string, keyId: string) {
    return apiRequest<{ accessKey: S3AccessKeyDto }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/access-keys/${encodeURIComponent(keyId)}/rotate-key`,
      { method: "POST", body: JSON.stringify({}) },
    );
  },
  listAuditEvents(
    orgId: string,
    params?: { action?: string | undefined; limit?: number | undefined },
  ) {
    const search = new URLSearchParams();
    if (params?.action) search.set("action", params.action);
    if (params?.limit) search.set("limit", String(params.limit));
    const qs = search.toString();
    return apiRequest<{ events: AuditEventDto[] }>(
      `/api/v1/orgs/${encodeURIComponent(orgId)}/audit-events${qs ? `?${qs}` : ""}`,
    );
  },
};
