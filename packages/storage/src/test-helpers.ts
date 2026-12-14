import { randomUUID } from "node:crypto";
import {
  Prisma,
  SYSTEM_ROLES,
  type Bucket,
  type BuckItPrismaClient,
  type IdempotencyRecord,
  type Membership,
  type ObjectSegment,
  type ObjectVersion,
  type Organization,
  type Project,
  type Role,
  type RoleKey,
  type StorageObject,
  type StoragePolicy,
  type StoragePolicyMember,
  type StoragePool,
  type StoragePoolMember,
  type StorageProviderConnection,
  type StorageReservation,
  type UploadOperation,
} from "@buckit/db";
import type { AuthenticatedActor } from "@buckit/identity";
import type { S3ProviderType } from "@buckit/providers";

function makePrismaError(code: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError(`Simulated Prisma error ${code}`, {
    code,
    clientVersion: "7.10.1",
  });
}

export function createTestActor(userId: string, email = "actor@org.test"): AuthenticatedActor {
  return {
    userId,
    sessionId: randomUUID(),
    email,
    name: "Test Actor",
    requestId: "req-test",
  };
}

export function createDriveConnection(
  params: Partial<StorageProviderConnection> & {
    id: string;
    organizationId: string;
    name: string;
    totalBytes: bigint;
    usedBytes: bigint;
  },
): StorageProviderConnection {
  const now = new Date();
  const avail = params.totalBytes > params.usedBytes ? params.totalBytes - params.usedBytes : 0n;
  return {
    id: params.id,
    organizationId: params.organizationId,
    projectId: params.projectId ?? null,
    name: params.name,
    providerType: "GOOGLE_DRIVE",
    status: params.status ?? "CONNECTED",
    publicConfig: params.publicConfig ?? {
      providerType: "GOOGLE_DRIVE",
      googleAccountEmail: `${params.name}@drive.test`,
      googleAccountId: `gid-${params.id}`,
    },
    credentialsEncrypted: params.credentialsEncrypted ?? null,
    encryptionKeyId: params.encryptionKeyId ?? "k1",
    tokenExpiresAt: params.tokenExpiresAt ?? new Date(now.getTime() + 3600_000),
    quotaTotalBytes: params.totalBytes,
    quotaUsedBytes: params.usedBytes,
    quotaAvailableBytes:
      params.quotaAvailableBytes !== undefined ? params.quotaAvailableBytes : avail,
    quotaSyncedAt: params.quotaSyncedAt !== undefined ? params.quotaSyncedAt : now,
    quotaConfidence: params.quotaConfidence ?? "HIGH",
    reservedBytes: params.reservedBytes ?? 0n,
    rateLimitedUntil: params.rateLimitedUntil ?? null,
    consecutiveFailures: params.consecutiveFailures ?? 0,
    lastHealthCheckAt: params.lastHealthCheckAt ?? now,
    lastHealthStatus: params.lastHealthStatus ?? "ok",
    lastErrorCode: params.lastErrorCode ?? null,
    lastErrorMessage: params.lastErrorMessage ?? null,
    createdById: params.createdById ?? null,
    createdAt: params.createdAt ?? now,
    updatedAt: params.updatedAt ?? now,
  };
}

export function createS3Connection(params: {
  id: string;
  organizationId: string;
  name: string;
  providerType?: S3ProviderType;
  status?: StorageProviderConnection["status"];
  consecutiveFailures?: number;
  rateLimitedUntil?: Date | null;
  forcePathStyle?: boolean;
  endpoint?: string;
  region?: string;
}): StorageProviderConnection {
  const now = new Date();
  const providerType = params.providerType ?? "S3_COMPATIBLE";
  return {
    id: params.id,
    organizationId: params.organizationId,
    projectId: null,
    name: params.name,
    providerType,
    status: params.status ?? "CONNECTED",
    publicConfig: {
      providerType,
      endpoint: params.endpoint ?? "https://s3.us-east-1.amazonaws.com",
      region: params.region ?? (providerType === "CLOUDFLARE_R2" ? "auto" : "us-east-1"),
      bucket: `bucket-${params.name}`,
      forcePathStyle: params.forcePathStyle ?? providerType !== "AWS_S3",
      accessKeyIdPreview: "AKIA****1234",
    },
    credentialsEncrypted: null,
    encryptionKeyId: "k1",
    tokenExpiresAt: null,
    quotaTotalBytes: null,
    quotaUsedBytes: null,
    quotaAvailableBytes: null,
    quotaSyncedAt: null,
    quotaConfidence: "UNKNOWN",
    reservedBytes: 0n,
    rateLimitedUntil: params.rateLimitedUntil ?? null,
    consecutiveFailures: params.consecutiveFailures ?? 0,
    lastHealthCheckAt: now,
    lastHealthStatus: "ok",
    lastErrorCode: null,
    lastErrorMessage: null,
    createdById: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function createStorageMockDb(seed?: {
  orgs?: Organization[];
  memberships?: Membership[];
  projects?: Project[];
  connections?: StorageProviderConnection[];
  pools?: StoragePool[];
  poolMembers?: StoragePoolMember[];
  nowFn?: () => Date;
}) {
  const now = seed?.nowFn ?? (() => new Date());
  const roles = new Map<RoleKey, Role>(
    SYSTEM_ROLES.map((def) => [
      def.key,
      {
        id: `role-${def.key}`,
        key: def.key,
        name: def.name,
        description: def.description,
        permissions: [...def.permissions],
        rank: def.rank,
        isSystem: true,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]),
  );

  const orgs = new Map((seed?.orgs ?? []).map((o) => [o.id, o]));
  const memberships = seed?.memberships ?? [];
  const projects = new Map((seed?.projects ?? []).map((p) => [p.id, p]));
  let connections = new Map((seed?.connections ?? []).map((c) => [c.id, { ...c }]));
  let pools = new Map((seed?.pools ?? []).map((p) => [p.id, { ...p }]));
  let poolMembers = new Map((seed?.poolMembers ?? []).map((m) => [m.id, { ...m }]));
  let policies = new Map<string, StoragePolicy>();
  let policyMembers = new Map<string, StoragePolicyMember>();
  let buckets = new Map<string, Bucket>();
  let objects = new Map<string, StorageObject>();
  let objectVersions = new Map<string, ObjectVersion>();
  let segments = new Map<string, ObjectSegment>();
  let reservations = new Map<string, StorageReservation>();
  let uploads = new Map<string, UploadOperation>();
  let idempotency = new Map<string, IdempotencyRecord>();
  const audits: Array<Record<string, unknown>> = [];

  const attachPolicyRelations = (p: StoragePolicy) => ({
    ...p,
    pinnedProviderConnection: p.pinnedProviderConnectionId
      ? (connections.get(p.pinnedProviderConnectionId) ?? null)
      : null,
    preferredPool: p.preferredPoolId
      ? (() => {
          const pool = pools.get(p.preferredPoolId);
          if (!pool) return null;
          return {
            ...pool,
            members: [...poolMembers.values()]
              .filter((m) => m.poolId === pool.id)
              .map((m) => ({
                ...m,
                providerConnection: connections.get(m.providerConnectionId)!,
              })),
          };
        })()
      : null,
    members: [...policyMembers.values()]
      .filter((m) => m.storagePolicyId === p.id)
      .map((m) => ({
        ...m,
        providerConnection: connections.get(m.providerConnectionId)!,
      })),
  });

  let txQueue: Promise<void> = Promise.resolve();

  const db = {
    $executeRaw: () => Promise.resolve(1),
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      let releaseLock!: () => void;
      const acquired = txQueue;
      txQueue = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      await acquired;

      // Snapshot state to model PostgreSQL rollback on thrown error
      const snapConnections = new Map([...connections.entries()].map(([k, v]) => [k, { ...v }]));
      const snapPools = new Map([...pools.entries()].map(([k, v]) => [k, { ...v }]));
      const snapPoolMembers = new Map([...poolMembers.entries()].map(([k, v]) => [k, { ...v }]));
      const snapPolicies = new Map([...policies.entries()].map(([k, v]) => [k, { ...v }]));
      const snapPolicyMembers = new Map(
        [...policyMembers.entries()].map(([k, v]) => [k, { ...v }]),
      );
      const snapBuckets = new Map([...buckets.entries()].map(([k, v]) => [k, { ...v }]));
      const snapObjects = new Map([...objects.entries()].map(([k, v]) => [k, { ...v }]));
      const snapObjectVersions = new Map([...objectVersions.entries()].map(([k, v]) => [k, { ...v }]));
      const snapSegments = new Map([...segments.entries()].map(([k, v]) => [k, { ...v }]));
      const snapReservations = new Map([...reservations.entries()].map(([k, v]) => [k, { ...v }]));
      const snapUploads = new Map([...uploads.entries()].map(([k, v]) => [k, { ...v }]));
      const snapIdem = new Map([...idempotency.entries()].map(([k, v]) => [k, { ...v }]));
      const snapAuditLen = audits.length;

      try {
        return await fn(db);
      } catch (err) {
        connections = snapConnections;
        pools = snapPools;
        poolMembers = snapPoolMembers;
        policies = snapPolicies;
        policyMembers = snapPolicyMembers;
        buckets = snapBuckets;
        objects = snapObjects;
        objectVersions = snapObjectVersions;
        segments = snapSegments;
        reservations = snapReservations;
        uploads = snapUploads;
        idempotency = snapIdem;
        audits.length = snapAuditLen;
        throw err;
      } finally {
        releaseLock();
      }
    },
    organization: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(orgs.get(where.id) ?? null),
    },
    role: {
      findUnique: ({ where }: { where: { key: RoleKey } }) =>
        Promise.resolve(roles.get(where.key) ?? null),
    },
    membership: {
      findFirst: ({
        where,
      }: {
        where: { organizationId: string; userId: string; status: string };
      }) => {
        const m = memberships.find(
          (entry) =>
            entry.organizationId === where.organizationId &&
            entry.userId === where.userId &&
            entry.status === where.status,
        );
        if (!m) return Promise.resolve(null);
        const org = orgs.get(m.organizationId);
        const role = [...roles.values()].find((r) => r.id === m.roleId);
        if (!org || !role) return Promise.resolve(null);
        return Promise.resolve({ ...m, role, organization: org });
      },
    },
    project: {
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const p = projects.get(where.id_organizationId.id);
        return Promise.resolve(
          p && p.organizationId === where.id_organizationId.organizationId ? p : null,
        );
      },
    },
    auditEvent: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        audits.push(data);
        return Promise.resolve({ id: randomUUID(), ...data, createdAt: now() });
      },
    },
    storageProviderConnection: {
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const c = connections.get(where.id_organizationId.id);
        return Promise.resolve(
          c && c.organizationId === where.id_organizationId.organizationId ? c : null,
        );
      },
      update: ({
        where,
        data,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Partial<StorageProviderConnection>;
      }) => {
        const existing = connections.get(where.id_organizationId.id);
        if (!existing || existing.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        const updated: StorageProviderConnection = { ...existing, ...data, updatedAt: now() };
        connections.set(updated.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePool: {
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const p = pools.get(where.id_organizationId.id);
        return Promise.resolve(
          p && p.organizationId === where.id_organizationId.organizationId ? p : null,
        );
      },
      update: ({
        where,
        data,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Partial<StoragePool>;
      }) => {
        const existing = pools.get(where.id_organizationId.id);
        if (!existing) return Promise.reject(makePrismaError("P2025"));
        const updated = { ...existing, ...data, updatedAt: now() };
        pools.set(updated.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePoolMember: {
      update: ({ where, data }: { where: { id: string }; data: Partial<StoragePoolMember> }) => {
        const existing = poolMembers.get(where.id);
        if (!existing) return Promise.reject(makePrismaError("P2025"));
        const updated = { ...existing, ...data, updatedAt: now() };
        poolMembers.set(updated.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePolicy: {
      findMany: ({ where }: { where: { organizationId: string; projectId?: string | null } }) =>
        Promise.resolve(
          [...policies.values()]
            .filter((p) => p.organizationId === where.organizationId)
            .map(attachPolicyRelations),
        ),
      findFirst: ({ where }: { where: { organizationId: string; isDefault?: boolean } }) => {
        const match = [...policies.values()].find(
          (p) =>
            p.organizationId === where.organizationId &&
            (where.isDefault === undefined || p.isDefault === where.isDefault),
        );
        return Promise.resolve(match ?? null);
      },
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const p = policies.get(where.id_organizationId.id);
        if (!p || p.organizationId !== where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        return Promise.resolve(attachPolicyRelations(p));
      },
      create: ({
        data,
      }: {
        data: Omit<StoragePolicy, "id" | "roundRobinCursor" | "createdAt" | "updatedAt">;
      }) => {
        if (
          [...policies.values()].some(
            (p) => p.organizationId === data.organizationId && p.name === data.name,
          )
        ) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const row: StoragePolicy = {
          id: randomUUID(),
          organizationId: data.organizationId,
          projectId: data.projectId ?? null,
          name: data.name,
          description: data.description ?? null,
          isDefault: data.isDefault ?? false,
          mode: data.mode,
          allocationPolicy: data.allocationPolicy ?? "MOST_AVAILABLE",
          pinnedProviderConnectionId: data.pinnedProviderConnectionId ?? null,
          preferredPoolId: data.preferredPoolId ?? null,
          quotaStaleAfterSeconds: data.quotaStaleAfterSeconds ?? 3600,
          minFreeReserveBytes: data.minFreeReserveBytes ?? 0n,
          allowStaleQuota: data.allowStaleQuota ?? false,
          failurePolicy:
            data.failurePolicy ??
            (data.mode === "PINNED_PROVIDER" ? "FAIL_FAST" : "FALLBACK_TO_SECONDARY"),
          roundRobinCursor: 0,
          createdById: data.createdById ?? null,
          createdAt: now(),
          updatedAt: now(),
        };
        policies.set(row.id, row);
        return Promise.resolve(row);
      },
      update: ({
        where,
        data,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Partial<StoragePolicy>;
      }) => {
        const existing = policies.get(where.id_organizationId.id);
        if (!existing || existing.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        const updated = { ...existing, ...data, updatedAt: now() };
        policies.set(updated.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: ({
        where,
        data,
      }: {
        where: {
          organizationId: string;
          projectId?: string | null;
          isDefault?: boolean;
          id?: { not: string };
        };
        data: Partial<StoragePolicy>;
      }) => {
        let count = 0;
        for (const p of policies.values()) {
          if (
            p.organizationId === where.organizationId &&
            (where.isDefault === undefined || p.isDefault === where.isDefault) &&
            (!where.id?.not || p.id !== where.id.not)
          ) {
            policies.set(p.id, { ...p, ...data, updatedAt: now() });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
      delete: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const existing = policies.get(where.id_organizationId.id);
        if (!existing || existing.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        policies.delete(existing.id);
        return Promise.resolve(existing);
      },
    },
    storagePolicyMember: {
      create: ({
        data,
      }: {
        data: Omit<StoragePolicyMember, "id" | "lastAllocatedAt" | "createdAt" | "updatedAt">;
      }) => {
        if (
          [...policyMembers.values()].some(
            (m) =>
              m.storagePolicyId === data.storagePolicyId &&
              m.providerConnectionId === data.providerConnectionId,
          )
        ) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const row: StoragePolicyMember = {
          id: randomUUID(),
          organizationId: data.organizationId,
          storagePolicyId: data.storagePolicyId,
          providerConnectionId: data.providerConnectionId,
          priority: data.priority ?? 100,
          weight: data.weight ?? 1,
          isPreferred: data.isPreferred ?? true,
          status: data.status ?? "ACTIVE",
          lastAllocatedAt: null,
          createdAt: now(),
          updatedAt: now(),
        };
        policyMembers.set(row.id, row);
        return Promise.resolve(row);
      },
      findFirst: ({
        where,
      }: {
        where: { storagePolicyId: string; providerConnectionId: string; organizationId: string };
      }) =>
        Promise.resolve(
          [...policyMembers.values()].find(
            (m) =>
              m.storagePolicyId === where.storagePolicyId &&
              m.providerConnectionId === where.providerConnectionId &&
              m.organizationId === where.organizationId,
          ) ?? null,
        ),
      update: ({ where, data }: { where: { id: string }; data: Partial<StoragePolicyMember> }) => {
        const existing = policyMembers.get(where.id);
        if (!existing) return Promise.reject(makePrismaError("P2025"));
        const updated = { ...existing, ...data, updatedAt: now() };
        policyMembers.set(updated.id, updated);
        return Promise.resolve(updated);
      },
      deleteMany: ({
        where,
      }: {
        where: { storagePolicyId: string; providerConnectionId: string; organizationId: string };
      }) => {
        let count = 0;
        for (const m of policyMembers.values()) {
          if (
            m.storagePolicyId === where.storagePolicyId &&
            m.providerConnectionId === where.providerConnectionId &&
            m.organizationId === where.organizationId
          ) {
            policyMembers.delete(m.id);
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
    },
    bucket: {
      findMany: ({
        where,
      }: {
        where: { organizationId: string; status: string; projectId?: string };
      }) =>
        Promise.resolve(
          [...buckets.values()].filter(
            (b) =>
              b.organizationId === where.organizationId &&
              b.status === where.status &&
              (!where.projectId || b.projectId === where.projectId),
          ),
        ),
      findFirst: ({ where }: { where: { id: string; organizationId: string; status: string } }) =>
        Promise.resolve(
          [...buckets.values()].find(
            (b) =>
              b.id === where.id &&
              b.organizationId === where.organizationId &&
              b.status === where.status,
          ) ?? null,
        ),
      findUnique: ({
        where,
      }: {
        where:
          | { id_organizationId: { id: string; organizationId: string } }
          | { organizationId_name: { organizationId: string; name: string } };
      }) => {
        if ("id_organizationId" in where) {
          const b = buckets.get(where.id_organizationId.id);
          return Promise.resolve(
            b && b.organizationId === where.id_organizationId.organizationId ? b : null,
          );
        }
        return Promise.resolve(
          [...buckets.values()].find(
            (b) =>
              b.organizationId === where.organizationId_name.organizationId &&
              b.name === where.organizationId_name.name,
          ) ?? null,
        );
      },
      create: ({ data }: { data: Omit<Bucket, "id" | "createdAt" | "updatedAt"> }) => {
        if (
          [...buckets.values()].some(
            (b) => b.organizationId === data.organizationId && b.name === data.name,
          )
        ) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const row: Bucket = {
          id: randomUUID(),
          organizationId: data.organizationId,
          projectId: data.projectId,
          name: data.name,
          defaultStoragePolicyId: data.defaultStoragePolicyId ?? null,
          status: data.status ?? "ACTIVE",
          versioningStatus: data.versioningStatus ?? "DISABLED",
          corsRules: data.corsRules ?? null,
          bucketPolicy: data.bucketPolicy ?? null,
          lifecycleRules: data.lifecycleRules ?? null,
          createdById: data.createdById ?? null,
          createdAt: now(),
          updatedAt: now(),
        };
        buckets.set(row.id, row);
        return Promise.resolve(row);
      },
      update: ({
        where,
        data,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Partial<Bucket>;
      }) => {
        const existing = buckets.get(where.id_organizationId.id);
        if (!existing || existing.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        const updated = { ...existing, ...data, updatedAt: now() };
        buckets.set(updated.id, updated);
        return Promise.resolve(updated);
      },
      delete: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const existing = buckets.get(where.id_organizationId.id);
        if (!existing || existing.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        buckets.delete(existing.id);
        return Promise.resolve(existing);
      },
    },
    storageObject: {
      findMany: ({
        where,
        take,
        orderBy,
      }: {
        where: {
          bucketId: string;
          organizationId: string;
          status: string;
          AND?: Array<{ key?: { startsWith?: string; gt?: string } }>;
          key?: { startsWith?: string; gt?: string };
        };
        take?: number;
        orderBy?: { key?: "asc" | "desc" };
      }) => {
        const filters = [...(where.key ? [{ key: where.key }] : []), ...(where.AND ?? [])];
        let rows = [...objects.values()].filter((o) => {
          if (
            o.bucketId !== where.bucketId ||
            o.organizationId !== where.organizationId ||
            o.status !== where.status
          ) {
            return false;
          }
          for (const cond of filters) {
            if (cond.key?.startsWith && !o.key.startsWith(cond.key.startsWith)) return false;
            if (cond.key?.gt !== undefined && !(o.key > cond.key.gt)) return false;
          }
          return true;
        });
        if (orderBy?.key === "asc") {
          rows.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        } else if (orderBy?.key === "desc") {
          rows.sort((a, b) => (a.key > b.key ? -1 : a.key < b.key ? 1 : 0));
        }
        if (take !== undefined) {
          rows = rows.slice(0, take);
        }
        return Promise.resolve(rows);
      },
      findFirst: ({
        where,
      }: {
        where: { bucketId: string; organizationId: string; status: string };
      }) =>
        Promise.resolve(
          [...objects.values()].find(
            (o) =>
              o.bucketId === where.bucketId &&
              o.organizationId === where.organizationId &&
              o.status === where.status,
          ) ?? null,
        ),
      findUnique: ({
        where,
        include,
      }: {
        where: { bucketId_key: { bucketId: string; key: string } };
        include?: { segments?: { where?: { isCurrent?: boolean } } };
      }) => {
        const obj = [...objects.values()].find(
          (o) => o.bucketId === where.bucketId_key.bucketId && o.key === where.bucketId_key.key,
        );
        if (!obj) return Promise.resolve(null);
        if (include?.segments) {
          const segs = [...segments.values()].filter(
            (s) =>
              s.objectId === obj.id && (include.segments?.where?.isCurrent ? s.isCurrent : true),
          );
          return Promise.resolve({ ...obj, segments: segs });
        }
        return Promise.resolve(obj);
      },
      create: ({ data }: { data: Omit<StorageObject, "id" | "createdAt" | "updatedAt"> }) => {
        if ([...objects.values()].some((o) => o.bucketId === data.bucketId && o.key === data.key)) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const row: StorageObject = {
          id: randomUUID(),
          organizationId: data.organizationId,
          bucketId: data.bucketId,
          key: data.key,
          currentVersion: data.currentVersion ?? 1n,
          latestVersionId: data.latestVersionId ?? null,
          sizeBytes: data.sizeBytes,
          contentType: data.contentType ?? "application/octet-stream",
          etag: data.etag ?? null,
          checksumSha256: data.checksumSha256 ?? null,
          metadata: data.metadata ?? {},
          tags: data.tags ?? {},
          status: data.status ?? "ACTIVE",
          latestUploadOperationId: data.latestUploadOperationId ?? null,
          createdById: data.createdById ?? null,
          createdAt: now(),
          updatedAt: now(),
        };
        objects.set(row.id, row);
        return Promise.resolve(row);
      },
      update: ({
        where,
        data,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Partial<StorageObject>;
      }) => {
        const existing = objects.get(where.id_organizationId.id);
        if (!existing || existing.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        const updated = { ...existing, ...data, updatedAt: now() };
        objects.set(updated.id, updated);
        return Promise.resolve(updated);
      },
    },
    objectVersion: {
      count: ({ where }: { where: { objectId?: string } }) =>
        Promise.resolve(
          [...objectVersions.values()].filter(
            (v) => where.objectId === undefined || v.objectId === where.objectId,
          ).length,
        ),
      findUnique: ({
        where,
      }: {
        where: { bucketId_key_s3VersionId: { bucketId: string; key: string; s3VersionId: string } };
      }) =>
        Promise.resolve(
          [...objectVersions.values()].find(
            (v) =>
              v.bucketId === where.bucketId_key_s3VersionId.bucketId &&
              v.key === where.bucketId_key_s3VersionId.key &&
              v.s3VersionId === where.bucketId_key_s3VersionId.s3VersionId,
          ) ?? null,
        ),
      findFirst: ({
        where,
      }: {
        where: { objectId?: string };
      }) => {
        const list = [...objectVersions.values()]
          .filter((v) => where.objectId === undefined || v.objectId === where.objectId)
          .sort((a, b) => (a.versionNumber > b.versionNumber ? -1 : 1));
        return Promise.resolve(list[0] ?? null);
      },
      findMany: ({
        where,
      }: {
        where: { bucketId?: string; organizationId?: string; key?: { startsWith?: string } };
      }) =>
        Promise.resolve(
          [...objectVersions.values()]
            .filter(
              (v) =>
                (where.bucketId === undefined || v.bucketId === where.bucketId) &&
                (where.organizationId === undefined || v.organizationId === where.organizationId) &&
                (where.key?.startsWith === undefined || v.key.startsWith(where.key.startsWith)),
            )
            .sort((a, b) => {
              if (a.key < b.key) return -1;
              if (a.key > b.key) return 1;
              return a.versionNumber > b.versionNumber ? -1 : a.versionNumber < b.versionNumber ? 1 : 0;
            }),
        ),
      create: ({ data }: { data: Omit<ObjectVersion, "id"> & { id?: string } }) => {
        const row: ObjectVersion = {
          id: data.id ?? randomUUID(),
          organizationId: data.organizationId,
          bucketId: data.bucketId,
          objectId: data.objectId,
          key: data.key,
          versionNumber: data.versionNumber,
          s3VersionId: data.s3VersionId,
          isDeleteMarker: data.isDeleteMarker ?? false,
          isLatest: data.isLatest ?? true,
          sizeBytes: data.sizeBytes ?? 0n,
          contentType: data.contentType ?? "application/octet-stream",
          etag: data.etag ?? null,
          checksumSha256: data.checksumSha256 ?? null,
          metadata: data.metadata ?? {},
          tags: data.tags ?? {},
          uploadOperationId: data.uploadOperationId ?? null,
          createdAt: data.createdAt ?? now(),
        };
        objectVersions.set(row.id, row);
        return Promise.resolve(row);
      },
      update: ({ where, data }: { where: { id: string }; data: Partial<ObjectVersion> }) => {
        const existing = objectVersions.get(where.id);
        if (!existing) return Promise.reject(makePrismaError("P2025"));
        const updated = { ...existing, ...data };
        objectVersions.set(updated.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: ({
        where,
        data,
      }: {
        where: { objectId?: string; isLatest?: boolean; isDeleteMarker?: boolean };
        data: Partial<ObjectVersion>;
      }) => {
        let count = 0;
        for (const [id, v] of objectVersions.entries()) {
          if (
            (where.objectId === undefined || v.objectId === where.objectId) &&
            (where.isLatest === undefined || v.isLatest === where.isLatest) &&
            (where.isDeleteMarker === undefined || v.isDeleteMarker === where.isDeleteMarker)
          ) {
            objectVersions.set(id, { ...v, ...data });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
      delete: ({ where }: { where: { id: string } }) => {
        const existing = objectVersions.get(where.id);
        if (!existing) return Promise.reject(makePrismaError("P2025"));
        objectVersions.delete(where.id);
        return Promise.resolve(existing);
      },
    },
    objectSegment: {
      findMany: ({
        where,
        include,
      }: {
        where: {
          objectId?: string;
          isCurrent?: boolean;
          version?: bigint;
          status?: string | { in: string[] };
          uploadOperationId?: string;
        };
        include?: { providerConnection?: boolean };
      }) => {
        const list = [...segments.values()].filter(
          (s) =>
            (where.objectId === undefined || s.objectId === where.objectId) &&
            (where.isCurrent === undefined || s.isCurrent === where.isCurrent) &&
            (where.version === undefined || s.version === where.version) &&
            (where.uploadOperationId === undefined ||
              s.uploadOperationId === where.uploadOperationId) &&
            (where.status === undefined ||
              (typeof where.status === "string"
                ? s.status === where.status
                : where.status.in.includes(s.status))),
        );
        if (include?.providerConnection) {
          return Promise.resolve(
            list.map((s) => ({
              ...s,
              providerConnection: connections.get(s.providerConnectionId)!,
            })),
          );
        }
        return Promise.resolve(list);
      },
      create: ({
        data,
      }: {
        data: Partial<ObjectSegment> & {
          organizationId: string;
          bucketId: string;
          uploadOperationId: string;
          providerConnectionId: string;
          sizeBytes: bigint;
        };
      }) => {
        const row: ObjectSegment = {
          id: randomUUID(),
          organizationId: data.organizationId,
          bucketId: data.bucketId,
          objectId: data.objectId ?? null,
          uploadOperationId: data.uploadOperationId,
          multipartUploadPartId: data.multipartUploadPartId ?? null,
          partNumber: data.partNumber ?? null,
          storageReservationId: data.storageReservationId ?? null,
          providerConnectionId: data.providerConnectionId,
          segmentIndex: data.segmentIndex ?? 0,
          byteOffset: data.byteOffset ?? 0n,
          sizeBytes: data.sizeBytes,
          remoteObjectKey: data.remoteObjectKey ?? null,
          remoteFileId: data.remoteFileId ?? null,
          remoteEtag: data.remoteEtag ?? null,
          checksumSha256: data.checksumSha256 ?? null,
          version: data.version ?? null,
          isCurrent: data.isCurrent ?? false,
          status: data.status ?? "PENDING",
          supersededAt: data.supersededAt ?? null,
          createdAt: now(),
          updatedAt: now(),
        };
        segments.set(row.id, row);
        return Promise.resolve(row);
      },
      update: ({ where, data }: { where: { id: string }; data: Partial<ObjectSegment> }) => {
        const existing = segments.get(where.id);
        if (!existing) return Promise.reject(makePrismaError("P2025"));
        const updated = { ...existing, ...data, updatedAt: now() };
        segments.set(updated.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: ({
        where,
        data,
      }: {
        where: {
          id?: { in: string[] };
          uploadOperationId?: string;
          objectId?: string;
          version?: bigint;
          status?: string;
          isCurrent?: boolean;
        };
        data: Partial<ObjectSegment>;
      }) => {
        let count = 0;
        for (const s of segments.values()) {
          if (
            (where.id === undefined || where.id.in.includes(s.id)) &&
            (where.uploadOperationId === undefined ||
              s.uploadOperationId === where.uploadOperationId) &&
            (where.objectId === undefined || s.objectId === where.objectId) &&
            (where.version === undefined || s.version === where.version) &&
            (where.status === undefined || s.status === where.status) &&
            (where.isCurrent === undefined || s.isCurrent === where.isCurrent)
          ) {
            segments.set(s.id, { ...s, ...data, updatedAt: now() });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
    },
    storageReservation: {
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const r = reservations.get(where.id_organizationId.id);
        return Promise.resolve(
          r && r.organizationId === where.id_organizationId.organizationId ? r : null,
        );
      },
      update: ({ where, data }: { where: { id: string }; data: Partial<StorageReservation> }) => {
        const r = reservations.get(where.id);
        if (!r) return Promise.reject(makePrismaError("P2025"));
        const updated = { ...r, ...data };
        reservations.set(updated.id, updated);
        return Promise.resolve(updated);
      },
      findMany: ({ where }: { where: { status: string; expiresAt: { lte: Date } } }) =>
        Promise.resolve(
          [...reservations.values()].filter(
            (r) =>
              r.status === where.status && r.expiresAt.getTime() <= where.expiresAt.lte.getTime(),
          ),
        ),
      create: ({
        data,
      }: {
        data: Omit<
          StorageReservation,
          "id" | "status" | "committedAt" | "releasedAt" | "createdAt"
        >;
      }) => {
        const row: StorageReservation = {
          id: randomUUID(),
          organizationId: data.organizationId,
          bucketId: data.bucketId,
          uploadOperationId: data.uploadOperationId,
          storagePolicyId: data.storagePolicyId ?? null,
          poolId: data.poolId ?? null,
          providerConnectionId: data.providerConnectionId,
          reservedBytes: data.reservedBytes,
          status: "ACTIVE",
          expiresAt: data.expiresAt,
          committedAt: null,
          releasedAt: null,
          createdAt: now(),
        };
        reservations.set(row.id, row);
        return Promise.resolve(row);
      },
      updateMany: ({
        where,
        data,
      }: {
        where: { id: string; status: string; expiresAt?: { lte: Date } };
        data: Partial<StorageReservation>;
      }) => {
        const existing = reservations.get(where.id);
        if (!existing || existing.status !== where.status) {
          return Promise.resolve({ count: 0 });
        }
        if (where.expiresAt && existing.expiresAt.getTime() > where.expiresAt.lte.getTime()) {
          return Promise.resolve({ count: 0 });
        }
        reservations.set(existing.id, { ...existing, ...data });
        return Promise.resolve({ count: 1 });
      },
    },
    multipartUploadPart: {
      updateMany: () => Promise.resolve({ count: 0 }),
    },
    uploadOperation: {
      findMany: ({
        where,
      }: {
        where: {
          bucketId?: string;
          organizationId?: string;
          uploadMode?: string;
          status?: string;
        };
      }) =>
        Promise.resolve(
          [...uploads.values()].filter(
            (u) =>
              (where.bucketId === undefined || u.bucketId === where.bucketId) &&
              (where.organizationId === undefined || u.organizationId === where.organizationId) &&
              (where.uploadMode === undefined || u.uploadMode === where.uploadMode) &&
              (where.status === undefined || u.status === where.status),
          ),
        ),
      findFirst: ({
        where,
      }: {
        where: { bucketId: string; organizationId: string; status: { in: string[] } };
      }) =>
        Promise.resolve(
          [...uploads.values()].find(
            (u) =>
              u.bucketId === where.bucketId &&
              u.organizationId === where.organizationId &&
              where.status.in.includes(u.status),
          ) ?? null,
        ),
      findUnique: ({
        where,
        include,
      }: {
        where: { id?: string; id_organizationId?: { id: string; organizationId: string } };
        include?: {
          segments?: boolean | { include?: { providerConnection?: boolean } };
          storageReservations?: unknown;
        };
      }) => {
        const id = where.id ?? where.id_organizationId?.id ?? "";
        const u = uploads.get(id);
        if (!u) return Promise.resolve(null);
        if (
          where.id_organizationId &&
          u.organizationId !== where.id_organizationId.organizationId
        ) {
          return Promise.resolve(null);
        }
        const includeSegConn =
          typeof include?.segments === "object" && include.segments.include?.providerConnection;
        return Promise.resolve({
          ...u,
          ...(include?.segments
            ? {
                segments: [...segments.values()]
                  .filter((s) => s.uploadOperationId === u.id)
                  .sort((a, b) => a.segmentIndex - b.segmentIndex)
                  .map((s) =>
                    includeSegConn
                      ? { ...s, providerConnection: connections.get(s.providerConnectionId)! }
                      : s,
                  ),
              }
            : {}),
          ...(include?.storageReservations
            ? {
                storageReservations: [...reservations.values()].filter(
                  (r) => r.uploadOperationId === u.id,
                ),
              }
            : {}),
        });
      },
      create: ({
        data,
      }: {
        data: Partial<UploadOperation> & {
          organizationId: string;
          bucketId: string;
          key: string;
          expectedBytes: bigint;
        };
      }) => {
        const row: UploadOperation = {
          id: randomUUID(),
          organizationId: data.organizationId,
          bucketId: data.bucketId,
          key: data.key,
          storagePolicyId: data.storagePolicyId ?? null,
          expectedBytes: data.expectedBytes,
          actualBytes: null,
          contentType: data.contentType ?? "application/octet-stream",
          metadata: data.metadata ?? {},
          expectedVersion: data.expectedVersion ?? null,
          ifNoneMatch: data.ifNoneMatch ?? false,
          targetVersion: null,
          status: data.status ?? "INITIATED",
          uploadMode: data.uploadMode ?? "SINGLE",
          abortedAt: data.abortedAt ?? null,
          failureCode: null,
          failureMessage: null,
          idempotencyKey: data.idempotencyKey ?? null,
          createdById: data.createdById ?? null,
          completedAt: null,
          createdAt: now(),
          updatedAt: now(),
        };
        uploads.set(row.id, row);
        return Promise.resolve(row);
      },
      update: ({
        where,
        data,
        include,
      }: {
        where: { id?: string; id_organizationId?: { id: string; organizationId: string } };
        data: Partial<UploadOperation>;
        include?: { segments?: unknown; storageReservations?: unknown };
      }) => {
        const id = where.id ?? where.id_organizationId?.id ?? "";
        const existing = uploads.get(id);
        if (!existing) return Promise.reject(makePrismaError("P2025"));
        const updated = { ...existing, ...data, updatedAt: now() };
        uploads.set(updated.id, updated);
        return Promise.resolve({
          ...updated,
          ...(include?.segments
            ? {
                segments: [...segments.values()]
                  .filter((s) => s.uploadOperationId === updated.id)
                  .sort((a, b) => a.segmentIndex - b.segmentIndex),
              }
            : {}),
          ...(include?.storageReservations
            ? {
                storageReservations: [...reservations.values()].filter(
                  (r) => r.uploadOperationId === updated.id,
                ),
              }
            : {}),
        });
      },
    },
    idempotencyRecord: {
      create: ({
        data,
      }: {
        data: Omit<
          IdempotencyRecord,
          | "id"
          | "responseStatusCode"
          | "responseBody"
          | "uploadOperationId"
          | "createdAt"
          | "updatedAt"
        >;
      }) => {
        if (
          [...idempotency.values()].some(
            (r) =>
              r.organizationId === data.organizationId &&
              r.operationType === data.operationType &&
              r.scopeKey === data.scopeKey &&
              r.idempotencyKey === data.idempotencyKey,
          )
        ) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const row: IdempotencyRecord = {
          id: randomUUID(),
          organizationId: data.organizationId,
          operationType: data.operationType,
          scopeKey: data.scopeKey,
          idempotencyKey: data.idempotencyKey,
          requestHash: data.requestHash,
          status: data.status,
          responseStatusCode: null,
          responseBody: null,
          uploadOperationId: null,
          expiresAt: data.expiresAt,
          createdAt: now(),
          updatedAt: now(),
        };
        idempotency.set(row.id, row);
        return Promise.resolve(row);
      },
      findUnique: ({
        where,
      }: {
        where: {
          organizationId_operationType_scopeKey_idempotencyKey: {
            organizationId: string;
            operationType: string;
            scopeKey: string;
            idempotencyKey: string;
          };
        };
      }) => {
        const k = where.organizationId_operationType_scopeKey_idempotencyKey;
        return Promise.resolve(
          [...idempotency.values()].find(
            (r) =>
              r.organizationId === k.organizationId &&
              r.operationType === k.operationType &&
              r.scopeKey === k.scopeKey &&
              r.idempotencyKey === k.idempotencyKey,
          ) ?? null,
        );
      },
      update: ({
        where,
        data,
      }: {
        where: { id: string };
        data: Omit<Partial<IdempotencyRecord>, "responseBody"> & {
          responseBody?: Prisma.JsonValue | typeof Prisma.DbNull | null;
        };
      }) => {
        const existing = idempotency.get(where.id);
        if (!existing) return Promise.reject(makePrismaError("P2025"));
        let resolvedBody: Prisma.JsonValue | null = existing.responseBody;
        if (data.responseBody !== undefined) {
          resolvedBody =
            data.responseBody === Prisma.DbNull
              ? null
              : (data.responseBody as Prisma.JsonValue | null);
        }
        const updated: IdempotencyRecord = {
          ...existing,
          status: data.status ?? existing.status,
          responseStatusCode:
            data.responseStatusCode !== undefined
              ? data.responseStatusCode
              : existing.responseStatusCode,
          uploadOperationId:
            data.uploadOperationId !== undefined
              ? data.uploadOperationId
              : existing.uploadOperationId,
          expiresAt: data.expiresAt ?? existing.expiresAt,
          responseBody: resolvedBody,
          updatedAt: now(),
        };
        idempotency.set(updated.id, updated);
        return Promise.resolve(updated);
      },
      deleteMany: ({ where }: { where: { id: string } }) => {
        const had = idempotency.delete(where.id);
        return Promise.resolve({ count: had ? 1 : 0 });
      },
    },
  };

  return {
    prisma: db as unknown as BuckItPrismaClient,
    state: {
      connections,
      pools,
      policies,
      buckets,
      objects,
      segments,
      reservations,
      uploads,
      idempotency,
      audits,
    },
    getConnection: (id: string) => connections.get(id),
    getAllSegments: () => [...segments.values()],
    getAllObjects: () => [...objects.values()],
  };
}
