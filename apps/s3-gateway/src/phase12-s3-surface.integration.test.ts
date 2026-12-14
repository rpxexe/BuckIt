import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Readable, Writable } from "node:stream";
import {
  CopyObjectCommand,
  DeleteBucketCorsCommand,
  DeleteBucketLifecycleCommand,
  DeleteBucketPolicyCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  DeleteObjectTaggingCommand,
  GetBucketCorsCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketPolicyCommand,
  GetBucketVersioningCommand,
  GetObjectAclCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { EnvKeyManagementProvider, encryptJsonCredential } from "@buckit/crypto";
import {
  Prisma,
  SYSTEM_ROLES,
  type AuditEvent,
  type Bucket,
  type BuckItPrismaClient,
  type Membership,
  type MultipartUploadPart,
  type ObjectSegment,
  type ObjectVersion,
  type Organization,
  type Project,
  type Role,
  type RoleKey,
  type S3AccessKey,
  type StorageObject,
  type StoragePolicy,
  type StoragePolicyMember,
  type StoragePool,
  type StoragePoolMember,
  type StorageProviderConnection,
  type StorageReservation,
  type UploadOperation,
} from "@buckit/db";
import { S3AccessKeyService, type AuthenticatedActor } from "@buckit/identity";
import { createLogger } from "@buckit/logger";
import type { GoogleDriveDataTransport, S3DataTransport } from "@buckit/providers";
import {
  BucketLifecycleService,
  ObjectDataPlaneService,
  StoragePolicyService,
} from "@buckit/storage";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createS3GatewayServer } from "./app.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "s3-gateway-phase12-it", level: "silent", destination });
}

interface Phase12TestState {
  organizations: Map<string, Organization>;
  projects: Map<string, Project>;
  roles: Map<RoleKey, Role>;
  memberships: Membership[];
  s3AccessKeys: Map<string, S3AccessKey>;
  connections: Map<string, StorageProviderConnection>;
  pools: Map<string, StoragePool>;
  poolMembers: StoragePoolMember[];
  policies: Map<string, StoragePolicy>;
  policyMembers: StoragePolicyMember[];
  buckets: Map<string, Bucket>;
  objects: Map<string, StorageObject>;
  objectVersions: Map<string, ObjectVersion>;
  segments: Map<string, ObjectSegment>;
  uploads: Map<string, UploadOperation>;
  multipartParts: Map<string, MultipartUploadPart>;
  reservations: Map<string, StorageReservation>;
  auditEvents: AuditEvent[];
}

function normalizeNullableJsonUpdate(value: unknown): Prisma.JsonValue | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "object" && value === Prisma.DbNull) return null;
  return value;
}

function createPhase12InMemoryPrisma(nowFn: () => Date): {
  prisma: BuckItPrismaClient;
  state: Phase12TestState;
} {
  const initNow = nowFn();
  const state: Phase12TestState = {
    organizations: new Map(),
    projects: new Map(),
    roles: new Map(),
    memberships: [],
    s3AccessKeys: new Map(),
    connections: new Map(),
    pools: new Map(),
    poolMembers: [],
    policies: new Map(),
    policyMembers: [],
    buckets: new Map(),
    objects: new Map(),
    objectVersions: new Map(),
    segments: new Map(),
    uploads: new Map(),
    multipartParts: new Map(),
    reservations: new Map(),
    auditEvents: [],
  };

  for (const def of SYSTEM_ROLES) {
    state.roles.set(def.key, {
      id: randomUUID(),
      key: def.key,
      name: def.name,
      description: def.description,
      permissions: [...def.permissions],
      rank: def.rank,
      isSystem: true,
      createdAt: initNow,
      updatedAt: initNow,
    });
  }

  const attachPolicyDetails = (policy: StoragePolicy) => ({
    ...policy,
    pinnedProviderConnection: policy.pinnedProviderConnectionId
      ? (state.connections.get(policy.pinnedProviderConnectionId) ?? null)
      : null,
    preferredPool: policy.preferredPoolId
      ? (() => {
          const pool = state.pools.get(policy.preferredPoolId);
          if (!pool) return null;
          return {
            ...pool,
            members: state.poolMembers
              .filter((m) => m.poolId === pool.id)
              .map((m) => ({
                ...m,
                providerConnection: state.connections.get(m.providerConnectionId)!,
              })),
          };
        })()
      : null,
    members: state.policyMembers
      .filter((m) => m.storagePolicyId === policy.id)
      .map((m) => ({
        ...m,
        providerConnection: state.connections.get(m.providerConnectionId)!,
      })),
  });

  const db = {
    $transaction: <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
    $executeRaw: () => Promise.resolve(1),
    membership: {
      findFirst: (args: { where: { organizationId: string; userId: string; status?: string } }) => {
        const m = state.memberships.find(
          (e) =>
            e.organizationId === args.where.organizationId &&
            e.userId === args.where.userId &&
            (args.where.status === undefined || e.status === args.where.status),
        );
        if (!m) return Promise.resolve(null);
        return Promise.resolve({
          ...m,
          organization: state.organizations.get(args.where.organizationId)!,
          role: [...state.roles.values()].find((r) => r.id === m.roleId)!,
        });
      },
    },
    project: {
      findUnique: (args: {
        where: { id_organizationId?: { id: string; organizationId: string } };
      }) => {
        if (!args.where.id_organizationId) return Promise.resolve(null);
        const p = state.projects.get(args.where.id_organizationId.id);
        return Promise.resolve(
          p && p.organizationId === args.where.id_organizationId.organizationId ? p : null,
        );
      },
      findFirst: (args: { where: { organizationId: string; status?: string } }) => {
        const match = [...state.projects.values()]
          .filter(
            (p) =>
              p.organizationId === args.where.organizationId &&
              (args.where.status === undefined || p.status === args.where.status),
          )
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
        return Promise.resolve(match ?? null);
      },
    },
    s3AccessKey: {
      findMany: (args: { where: { organizationId: string; projectId?: string } }) =>
        Promise.resolve(
          [...state.s3AccessKeys.values()].filter(
            (k) =>
              k.organizationId === args.where.organizationId &&
              (args.where.projectId === undefined || k.projectId === args.where.projectId),
          ),
        ),
      findUnique: (args: {
        where: {
          accessKeyId?: string;
          id_organizationId?: { id: string; organizationId: string };
        };
      }) => {
        let row: S3AccessKey | undefined;
        if (args.where.accessKeyId) {
          row = [...state.s3AccessKeys.values()].find(
            (k) => k.accessKeyId === args.where.accessKeyId,
          );
        } else if (args.where.id_organizationId) {
          const found = state.s3AccessKeys.get(args.where.id_organizationId.id);
          if (found && found.organizationId === args.where.id_organizationId.organizationId) {
            row = found;
          }
        }
        if (!row) return Promise.resolve(null);
        const org = state.organizations.get(row.organizationId)!;
        const proj = row.projectId ? (state.projects.get(row.projectId) ?? null) : null;
        return Promise.resolve({
          ...row,
          organization: { id: org.id, name: org.name, slug: org.slug, status: org.status },
          project: proj ? { id: proj.id, status: proj.status } : null,
        });
      },
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: S3AccessKey = {
          id: (d["id"] as string | undefined) ?? randomUUID(),
          organizationId: d["organizationId"] as string,
          projectId: (d["projectId"] as string | null) ?? null,
          name: d["name"] as string,
          description: (d["description"] as string | null) ?? null,
          accessKeyId: d["accessKeyId"] as string,
          secretLast4: d["secretLast4"] as string,
          secretVerifierHash: d["secretVerifierHash"] as string,
          secretMaterialEncrypted: d["secretMaterialEncrypted"] as Prisma.JsonValue,
          encryptionKeyId: d["encryptionKeyId"] as string,
          roleKey: d["roleKey"] as RoleKey,
          status: "ACTIVE",
          expiresAt: (d["expiresAt"] as Date | null) ?? null,
          lastUsedAt: null,
          revokedAt: null,
          revokedById: null,
          createdById: (d["createdById"] as string | null) ?? null,
          createdAt: nowFn(),
          updatedAt: nowFn(),
        };
        state.s3AccessKeys.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: {
        where: { id?: string; id_organizationId?: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const keyId = args.where.id ?? args.where.id_organizationId?.id;
        const row = keyId ? state.s3AccessKeys.get(keyId) : undefined;
        if (!row) return Promise.resolve(null);
        const updated = { ...row, ...args.data, updatedAt: nowFn() };
        state.s3AccessKeys.set(row.id, updated);
        return Promise.resolve(updated);
      },
    },
    storageProviderConnection: {
      findUnique: (args: {
        where: { id_organizationId?: { id: string; organizationId: string } };
      }) => {
        if (!args.where.id_organizationId) return Promise.resolve(null);
        const c = state.connections.get(args.where.id_organizationId.id);
        return Promise.resolve(
          c && c.organizationId === args.where.id_organizationId.organizationId ? c : null,
        );
      },
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const c = state.connections.get(args.where.id_organizationId.id);
        if (!c || c.organizationId !== args.where.id_organizationId.organizationId) {
          return Promise.reject(new Error("Connection not found"));
        }
        const updated = { ...c, ...args.data, updatedAt: nowFn() };
        state.connections.set(c.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePool: {
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const p = state.pools.get(args.where.id_organizationId.id)!;
        const updated = { ...p, ...args.data, updatedAt: nowFn() };
        state.pools.set(p.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePoolMember: {
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = state.poolMembers.findIndex((m) => m.id === args.where.id);
        if (idx >= 0) {
          state.poolMembers[idx] = { ...state.poolMembers[idx]!, ...args.data };
          return Promise.resolve(state.poolMembers[idx]);
        }
        return Promise.resolve(null);
      },
    },
    storagePolicy: {
      findFirst: (args: {
        where: {
          organizationId: string;
          isDefault?: boolean;
          OR?: Array<{ projectId: string | null }>;
        };
      }) => {
        const list = [...state.policies.values()].filter((p) => {
          if (p.organizationId !== args.where.organizationId) return false;
          if (args.where.isDefault !== undefined && p.isDefault !== args.where.isDefault) {
            return false;
          }
          if (args.where.OR) {
            return args.where.OR.some((clause) => p.projectId === clause.projectId);
          }
          return true;
        });
        list.sort((a, b) => {
          if (a.projectId && !b.projectId) return -1;
          if (!a.projectId && b.projectId) return 1;
          return a.createdAt.getTime() - b.createdAt.getTime();
        });
        return Promise.resolve(list[0] ?? null);
      },
      findUnique: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        include?: unknown;
      }) => {
        const p = state.policies.get(args.where.id_organizationId.id);
        if (!p || p.organizationId !== args.where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        return Promise.resolve(args.include ? attachPolicyDetails(p) : p);
      },
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const p = state.policies.get(args.where.id_organizationId.id)!;
        const updated = { ...p, ...args.data, updatedAt: nowFn() };
        state.policies.set(p.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePolicyMember: {
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = state.policyMembers.findIndex((m) => m.id === args.where.id);
        if (idx >= 0) {
          state.policyMembers[idx] = { ...state.policyMembers[idx]!, ...args.data };
          return Promise.resolve(state.policyMembers[idx]);
        }
        return Promise.resolve(null);
      },
    },
    bucket: {
      findMany: (args: {
        where: {
          organizationId?: string;
          status?: string;
          projectId?: string;
          name?: string;
          NOT?: { lifecycleRules?: unknown };
        };
        take?: number;
      }) => {
        const filtered = [...state.buckets.values()].filter(
          (b) =>
            (args.where.organizationId === undefined ||
              b.organizationId === args.where.organizationId) &&
            (args.where.status === undefined || b.status === args.where.status) &&
            (args.where.projectId === undefined || b.projectId === args.where.projectId) &&
            (args.where.name === undefined || b.name === args.where.name) &&
            (!args.where.NOT?.lifecycleRules || b.lifecycleRules !== null),
        );
        return Promise.resolve(args.take !== undefined ? filtered.slice(0, args.take) : filtered);
      },
      findUnique: (args: {
        where: {
          id_organizationId?: { id: string; organizationId: string };
          organizationId_name?: { organizationId: string; name: string };
        };
      }) => {
        if (args.where.id_organizationId) {
          const b = state.buckets.get(args.where.id_organizationId.id);
          return Promise.resolve(
            b && b.organizationId === args.where.id_organizationId.organizationId ? b : null,
          );
        }
        if (args.where.organizationId_name) {
          const { organizationId, name } = args.where.organizationId_name;
          return Promise.resolve(
            [...state.buckets.values()].find(
              (b) => b.organizationId === organizationId && b.name === name,
            ) ?? null,
          );
        }
        return Promise.resolve(null);
      },
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: Bucket = {
          id: randomUUID(),
          organizationId: d["organizationId"] as string,
          projectId: d["projectId"] as string,
          name: d["name"] as string,
          defaultStoragePolicyId: (d["defaultStoragePolicyId"] as string | null) ?? null,
          status: "ACTIVE",
          versioningStatus: (d["versioningStatus"] as Bucket["versioningStatus"]) ?? "DISABLED",
          corsRules: normalizeNullableJsonUpdate(d["corsRules"]) ?? null,
          bucketPolicy: normalizeNullableJsonUpdate(d["bucketPolicy"]) ?? null,
          lifecycleRules: normalizeNullableJsonUpdate(d["lifecycleRules"]) ?? null,
          createdById: null,
          createdAt: nowFn(),
          updatedAt: nowFn(),
        };
        state.buckets.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const b = state.buckets.get(args.where.id_organizationId.id);
        if (!b || b.organizationId !== args.where.id_organizationId.organizationId) {
          return Promise.reject(new Error("Bucket not found"));
        }
        const next: Bucket = {
          ...b,
          ...args.data,
          corsRules:
            "corsRules" in args.data
              ? (normalizeNullableJsonUpdate(args.data["corsRules"]) ?? null)
              : b.corsRules,
          bucketPolicy:
            "bucketPolicy" in args.data
              ? (normalizeNullableJsonUpdate(args.data["bucketPolicy"]) ?? null)
              : b.bucketPolicy,
          lifecycleRules:
            "lifecycleRules" in args.data
              ? (normalizeNullableJsonUpdate(args.data["lifecycleRules"]) ?? null)
              : b.lifecycleRules,
          updatedAt: nowFn(),
        };
        state.buckets.set(b.id, next);
        return Promise.resolve(next);
      },
    },
    storageObject: {
      findUnique: (args: {
        where: {
          bucketId_key?: { bucketId: string; key: string };
          id_organizationId?: { id: string; organizationId: string };
        };
        include?: { segments?: unknown };
      }) => {
        let obj: StorageObject | undefined;
        if (args.where.bucketId_key) {
          const { bucketId, key } = args.where.bucketId_key;
          obj = [...state.objects.values()].find((o) => o.bucketId === bucketId && o.key === key);
        } else if (args.where.id_organizationId) {
          const { id, organizationId } = args.where.id_organizationId;
          const found = state.objects.get(id);
          if (found && found.organizationId === organizationId) {
            obj = found;
          }
        }
        if (!obj) return Promise.resolve(null);
        if (args.include?.segments) {
          const segFilter =
            typeof args.include.segments === "object"
              ? (args.include.segments as { where?: { isCurrent?: boolean; status?: string } }).where
              : undefined;
          const segs = [...state.segments.values()]
            .filter(
              (s) =>
                s.objectId === obj.id &&
                (segFilter?.isCurrent === undefined || s.isCurrent === segFilter.isCurrent) &&
                (segFilter?.status === undefined || s.status === segFilter.status),
            )
            .sort((a, b) => a.segmentIndex - b.segmentIndex)
            .map((s) => ({
              ...s,
              providerConnection: state.connections.get(s.providerConnectionId)!,
            }));
          return Promise.resolve({ ...obj, segments: segs });
        }
        return Promise.resolve(obj);
      },
      findMany: (args: {
        where: {
          bucketId: string;
          organizationId: string;
          status?: string;
          key?: { startsWith?: string; gt?: string };
        };
        take?: number;
      }) => {
        const prefix = args.where.key?.startsWith;
        const gt = args.where.key?.gt;
        const filtered = [...state.objects.values()]
          .filter(
            (o) =>
              o.bucketId === args.where.bucketId &&
              o.organizationId === args.where.organizationId &&
              (args.where.status === undefined || o.status === args.where.status) &&
              (prefix === undefined || o.key.startsWith(prefix)) &&
              (gt === undefined || o.key > gt),
          )
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        return Promise.resolve(args.take !== undefined ? filtered.slice(0, args.take) : filtered);
      },
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: StorageObject = {
          id: randomUUID(),
          organizationId: d["organizationId"] as string,
          bucketId: d["bucketId"] as string,
          key: d["key"] as string,
          currentVersion: (d["currentVersion"] as bigint) ?? 1n,
          latestVersionId: (d["latestVersionId"] as string | null) ?? null,
          sizeBytes: d["sizeBytes"] as bigint,
          contentType: (d["contentType"] as string) ?? "application/octet-stream",
          etag: (d["etag"] as string | null) ?? null,
          checksumSha256: (d["checksumSha256"] as string | null) ?? null,
          metadata: (d["metadata"] as Prisma.JsonValue) ?? {},
          tags: (d["tags"] as Prisma.JsonValue) ?? {},
          status: (d["status"] as StorageObject["status"]) ?? "ACTIVE",
          latestUploadOperationId: (d["latestUploadOperationId"] as string | null) ?? null,
          createdById: (d["createdById"] as string | null) ?? null,
          createdAt: nowFn(),
          updatedAt: nowFn(),
        };
        state.objects.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const row = state.objects.get(args.where.id_organizationId.id)!;
        const updated = { ...row, ...args.data, updatedAt: nowFn() };
        state.objects.set(row.id, updated);
        return Promise.resolve(updated);
      },
    },
    objectVersion: {
      count: (args: { where: { objectId?: string } }) =>
        Promise.resolve(
          [...state.objectVersions.values()].filter(
            (v) => args.where.objectId === undefined || v.objectId === args.where.objectId,
          ).length,
        ),
      findUnique: (args: {
        where: { bucketId_key_s3VersionId: { bucketId: string; key: string; s3VersionId: string } };
      }) =>
        Promise.resolve(
          [...state.objectVersions.values()].find(
            (v) =>
              v.bucketId === args.where.bucketId_key_s3VersionId.bucketId &&
              v.key === args.where.bucketId_key_s3VersionId.key &&
              v.s3VersionId === args.where.bucketId_key_s3VersionId.s3VersionId,
          ) ?? null,
        ),
      findFirst: (args: { where: { objectId?: string } }) => {
        const list = [...state.objectVersions.values()]
          .filter((v) => args.where.objectId === undefined || v.objectId === args.where.objectId)
          .sort((a, b) => (a.versionNumber > b.versionNumber ? -1 : 1));
        return Promise.resolve(list[0] ?? null);
      },
      findMany: (args: {
        where: { bucketId?: string; organizationId?: string; key?: { startsWith?: string } };
      }) =>
        Promise.resolve(
          [...state.objectVersions.values()]
            .filter(
              (v) =>
                (args.where.bucketId === undefined || v.bucketId === args.where.bucketId) &&
                (args.where.organizationId === undefined ||
                  v.organizationId === args.where.organizationId) &&
                (args.where.key?.startsWith === undefined ||
                  v.key.startsWith(args.where.key.startsWith)),
            )
            .sort((a, b) => {
              if (a.key < b.key) return -1;
              if (a.key > b.key) return 1;
              return a.versionNumber > b.versionNumber
                ? -1
                : a.versionNumber < b.versionNumber
                  ? 1
                  : 0;
            }),
        ),
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: ObjectVersion = {
          id: (d["id"] as string | undefined) ?? randomUUID(),
          organizationId: d["organizationId"] as string,
          bucketId: d["bucketId"] as string,
          objectId: d["objectId"] as string,
          key: d["key"] as string,
          versionNumber: d["versionNumber"] as bigint,
          s3VersionId: d["s3VersionId"] as string,
          isDeleteMarker: Boolean(d["isDeleteMarker"]),
          isLatest: d["isLatest"] !== undefined ? Boolean(d["isLatest"]) : true,
          sizeBytes: (d["sizeBytes"] as bigint) ?? 0n,
          contentType: (d["contentType"] as string) ?? "application/octet-stream",
          etag: (d["etag"] as string | null) ?? null,
          checksumSha256: (d["checksumSha256"] as string | null) ?? null,
          metadata: (d["metadata"] as Prisma.JsonValue) ?? {},
          tags: (d["tags"] as Prisma.JsonValue) ?? {},
          uploadOperationId: (d["uploadOperationId"] as string | null) ?? null,
          createdAt: (d["createdAt"] as Date | undefined) ?? nowFn(),
        };
        state.objectVersions.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const existing = state.objectVersions.get(args.where.id);
        if (!existing) return Promise.reject(new Error("ObjectVersion not found"));
        const updated = { ...existing, ...args.data };
        state.objectVersions.set(updated.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: (args: {
        where: { objectId?: string; isLatest?: boolean; isDeleteMarker?: boolean };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, v] of state.objectVersions.entries()) {
          if (
            (args.where.objectId === undefined || v.objectId === args.where.objectId) &&
            (args.where.isLatest === undefined || v.isLatest === args.where.isLatest) &&
            (args.where.isDeleteMarker === undefined ||
              v.isDeleteMarker === args.where.isDeleteMarker)
          ) {
            state.objectVersions.set(id, { ...v, ...args.data });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
      delete: (args: { where: { id: string } }) => {
        const existing = state.objectVersions.get(args.where.id);
        if (!existing) return Promise.reject(new Error("ObjectVersion not found"));
        state.objectVersions.delete(args.where.id);
        return Promise.resolve(existing);
      },
    },
    uploadOperation: {
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: UploadOperation = {
          id: randomUUID(),
          organizationId: d["organizationId"] as string,
          bucketId: d["bucketId"] as string,
          key: d["key"] as string,
          storagePolicyId: (d["storagePolicyId"] as string | null) ?? null,
          expectedBytes: d["expectedBytes"] as bigint,
          actualBytes: null,
          contentType: (d["contentType"] as string) ?? "application/octet-stream",
          metadata: (d["metadata"] as Prisma.JsonValue) ?? {},
          expectedVersion: (d["expectedVersion"] as bigint | null) ?? null,
          ifNoneMatch: Boolean(d["ifNoneMatch"]),
          targetVersion: null,
          status: (d["status"] as UploadOperation["status"]) ?? "INITIATED",
          uploadMode: (d["uploadMode"] as UploadOperation["uploadMode"]) ?? "SINGLE",
          abortedAt: null,
          failureCode: null,
          failureMessage: null,
          idempotencyKey: null,
          createdById: null,
          completedAt: null,
          createdAt: nowFn(),
          updatedAt: nowFn(),
        };
        state.uploads.set(row.id, row);
        return Promise.resolve(row);
      },
      findUnique: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        include?: { segments?: unknown; storageReservations?: unknown };
      }) => {
        const row = state.uploads.get(args.where.id_organizationId.id);
        if (!row || row.organizationId !== args.where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        if (args.include) {
          return Promise.resolve({
            ...row,
            segments: [...state.segments.values()]
              .filter((s) => s.uploadOperationId === row.id)
              .sort((a, b) => a.segmentIndex - b.segmentIndex),
            storageReservations: [...state.reservations.values()].filter(
              (r) => r.uploadOperationId === row.id,
            ),
          });
        }
        return Promise.resolve(row);
      },
      findMany: (args: {
        where: { bucketId?: string; organizationId?: string; uploadMode?: string; status?: string };
      }) =>
        Promise.resolve(
          [...state.uploads.values()].filter(
            (u) =>
              (args.where.bucketId === undefined || u.bucketId === args.where.bucketId) &&
              (args.where.organizationId === undefined ||
                u.organizationId === args.where.organizationId) &&
              (args.where.uploadMode === undefined || u.uploadMode === args.where.uploadMode) &&
              (args.where.status === undefined || u.status === args.where.status),
          ),
        ),
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const row = state.uploads.get(args.where.id_organizationId.id)!;
        const updated = { ...row, ...args.data, updatedAt: nowFn() };
        state.uploads.set(row.id, updated);
        return Promise.resolve(updated);
      },
    },
    multipartUploadPart: {
      findMany: (args: { where: { uploadOperationId?: string } }) =>
        Promise.resolve(
          [...state.multipartParts.values()].filter(
            (p) =>
              args.where.uploadOperationId === undefined ||
              p.uploadOperationId === args.where.uploadOperationId,
          ),
        ),
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: MultipartUploadPart = {
          id: randomUUID(),
          organizationId: d["organizationId"] as string,
          bucketId: (d["bucketId"] as string | undefined) ?? "",
          uploadOperationId: d["uploadOperationId"] as string,
          attemptId: (d["attemptId"] as string | undefined) ?? "",
          partNumber: d["partNumber"] as number,
          sizeBytes: (d["sizeBytes"] as bigint) ?? 0n,
          etag: (d["etag"] as string | undefined) ?? "",
          checksumSha256: (d["checksumSha256"] as string | null) ?? null,
          status: (d["status"] as MultipartUploadPart["status"]) ?? "INITIATED",
          createdAt: nowFn(),
          updatedAt: nowFn(),
        };
        state.multipartParts.set(row.id, row);
        return Promise.resolve(row);
      },
      updateMany: (args: {
        where: { uploadOperationId?: string };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, part] of state.multipartParts.entries()) {
          if (
            args.where.uploadOperationId === undefined ||
            part.uploadOperationId === args.where.uploadOperationId
          ) {
            state.multipartParts.set(id, { ...part, ...args.data, updatedAt: nowFn() });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
    },
    objectSegment: {
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: ObjectSegment = {
          id: randomUUID(),
          organizationId: d["organizationId"] as string,
          bucketId: d["bucketId"] as string,
          objectId: null,
          uploadOperationId: d["uploadOperationId"] as string,
          multipartUploadPartId: (d["multipartUploadPartId"] as string | null) ?? null,
          partNumber: (d["partNumber"] as number | null) ?? null,
          storageReservationId: (d["storageReservationId"] as string | null) ?? null,
          providerConnectionId: d["providerConnectionId"] as string,
          segmentIndex: d["segmentIndex"] as number,
          byteOffset: (d["byteOffset"] as bigint) ?? 0n,
          sizeBytes: d["sizeBytes"] as bigint,
          remoteObjectKey: null,
          remoteFileId: null,
          remoteEtag: null,
          checksumSha256: null,
          version: null,
          isCurrent: false,
          status: (d["status"] as ObjectSegment["status"]) ?? "PENDING",
          supersededAt: null,
          createdAt: nowFn(),
          updatedAt: nowFn(),
        };
        state.segments.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = state.segments.get(args.where.id)!;
        const updated = { ...row, ...args.data, updatedAt: nowFn() };
        state.segments.set(row.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: (args: {
        where: {
          id?: { in: string[] };
          uploadOperationId?: string;
          objectId?: string;
          version?: bigint;
          status?: string;
          isCurrent?: boolean;
        };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, seg] of state.segments.entries()) {
          const matchesId = args.where.id === undefined || args.where.id.in.includes(seg.id);
          const matchesUpload =
            args.where.uploadOperationId === undefined ||
            seg.uploadOperationId === args.where.uploadOperationId;
          const matchesObj =
            args.where.objectId === undefined || seg.objectId === args.where.objectId;
          const matchesVer = args.where.version === undefined || seg.version === args.where.version;
          const matchesStatus =
            args.where.status === undefined || seg.status === args.where.status;
          const matchesCurr =
            args.where.isCurrent === undefined || seg.isCurrent === args.where.isCurrent;
          if (
            matchesId &&
            matchesUpload &&
            matchesObj &&
            matchesVer &&
            matchesStatus &&
            matchesCurr
          ) {
            state.segments.set(id, { ...seg, ...args.data, updatedAt: nowFn() });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
      findMany: (args: {
        where: {
          objectId?: string;
          isCurrent?: boolean;
          version?: bigint;
          uploadOperationId?: string;
          status?: string | { in: string[] };
        };
        include?: { providerConnection?: boolean };
      }) => {
        const list = [...state.segments.values()]
          .filter(
            (s) =>
              (args.where.objectId === undefined || s.objectId === args.where.objectId) &&
              (args.where.isCurrent === undefined || s.isCurrent === args.where.isCurrent) &&
              (args.where.version === undefined || s.version === args.where.version) &&
              (args.where.uploadOperationId === undefined ||
                s.uploadOperationId === args.where.uploadOperationId) &&
              (args.where.status === undefined ||
                (typeof args.where.status === "string"
                  ? s.status === args.where.status
                  : args.where.status.in.includes(s.status))),
          )
          .sort((a, b) => a.segmentIndex - b.segmentIndex);
        if (args.include?.providerConnection) {
          return Promise.resolve(
            list.map((s) => ({
              ...s,
              providerConnection: state.connections.get(s.providerConnectionId)!,
            })),
          );
        }
        return Promise.resolve(list);
      },
    },
    storageReservation: {
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: StorageReservation = {
          id: randomUUID(),
          organizationId: d["organizationId"] as string,
          bucketId: d["bucketId"] as string,
          uploadOperationId: d["uploadOperationId"] as string,
          storagePolicyId: (d["storagePolicyId"] as string | null) ?? null,
          poolId: (d["poolId"] as string | null) ?? null,
          providerConnectionId: d["providerConnectionId"] as string,
          reservedBytes: d["reservedBytes"] as bigint,
          status: (d["status"] as StorageReservation["status"]) ?? "ACTIVE",
          expiresAt: d["expiresAt"] as Date,
          committedAt: null,
          releasedAt: null,
          createdAt: nowFn(),
        };
        state.reservations.set(row.id, row);
        return Promise.resolve(row);
      },
      findUnique: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const row = state.reservations.get(args.where.id_organizationId.id);
        return Promise.resolve(
          row && row.organizationId === args.where.id_organizationId.organizationId ? row : null,
        );
      },
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = state.reservations.get(args.where.id)!;
        const updated = { ...row, ...args.data };
        state.reservations.set(row.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: (args: {
        where: { id?: string; uploadOperationId?: string; status?: string };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, r] of state.reservations.entries()) {
          if (
            (args.where.id === undefined || r.id === args.where.id) &&
            (args.where.uploadOperationId === undefined ||
              r.uploadOperationId === args.where.uploadOperationId) &&
            (args.where.status === undefined || r.status === args.where.status)
          ) {
            state.reservations.set(id, { ...r, ...args.data });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
    },
    auditEvent: {
      create: (args: { data: Record<string, unknown> }) => {
        const row: AuditEvent = {
          id: randomUUID(),
          organizationId: (args.data["organizationId"] as string | null) ?? null,
          actorUserId: (args.data["actorUserId"] as string | null) ?? null,
          actorSessionId: (args.data["actorSessionId"] as string | null) ?? null,
          action: args.data["action"] as string,
          targetType: args.data["targetType"] as string,
          targetId: args.data["targetId"] as string,
          metadata: (args.data["metadata"] as Prisma.JsonValue) ?? {},
          ipAddress: null,
          userAgent: null,
          requestId: (args.data["requestId"] as string | null) ?? null,
          createdAt: nowFn(),
        };
        state.auditEvents.push(row);
        return Promise.resolve(row);
      },
    },
  };

  return { prisma: db as unknown as BuckItPrismaClient, state };
}

class InMemoryS3DataTransport implements S3DataTransport {
  readonly objects = new Map<string, Buffer>();

  async putObjectStream(params: { config: { bucket: string }; key: string; body: Readable | Uint8Array }) {
    let buf: Buffer;
    if (params.body instanceof Uint8Array) {
      buf = Buffer.from(params.body);
    } else {
      const chunks: Buffer[] = [];
      for await (const c of params.body) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
      }
      buf = Buffer.concat(chunks);
    }
    this.objects.set(`${params.config.bucket}/${params.key}`, buf);
    return { etag: `"${createHash("md5").update(buf).digest("hex")}"` };
  }

  createMultipartUpload() {
    return Promise.resolve({ uploadId: `mp-${randomUUID()}` });
  }

  uploadPart() {
    return Promise.resolve({ etag: `"${randomUUID()}"` });
  }

  completeMultipartUpload() {
    return Promise.resolve({ etag: `"${randomUUID()}-1"` });
  }

  abortMultipartUpload() {
    return Promise.resolve();
  }

  getObjectStream(params: {
    config: { bucket: string };
    key: string;
    range?: { start: bigint; end: bigint } | undefined;
  }) {
    const full = this.objects.get(`${params.config.bucket}/${params.key}`);
    if (!full) return Promise.reject(new Error("NoSuchKey"));
    const slice = params.range
      ? full.subarray(Number(params.range.start), Number(params.range.end) + 1)
      : full;
    return Promise.resolve({
      stream: Readable.from([slice]),
      contentLength: BigInt(slice.byteLength),
      contentType: "application/octet-stream",
    });
  }

  deleteObject(params: { config: { bucket: string }; key: string }) {
    this.objects.delete(`${params.config.bucket}/${params.key}`);
    return Promise.resolve();
  }
}

const noopDriveTransport: GoogleDriveDataTransport = {
  uploadFileStream: () => Promise.reject(new Error("unused")),
  downloadFileStream: () => Promise.reject(new Error("unused")),
  deleteFile: () => Promise.resolve(),
};

describe("Phase 12 S3 API surface (AWS SDK v3 & Presigner integration)", () => {
  const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");
  const s3Transport = new InMemoryS3DataTransport();
  let currentNow = new Date();
  let prisma: BuckItPrismaClient;
  let state: Phase12TestState;
  let server: ReturnType<typeof createS3GatewayServer>;
  let endpoint: string;

  let orgAId: string;
  let proj1Id: string;
  let proj2Id: string;
  let adminClient: S3Client;
  let readonlyClient: S3Client;
  let proj1Client: S3Client;
  let bucketName: string;
  let proj2BucketName: string;

  beforeAll(async () => {
    const setup = createPhase12InMemoryPrisma(() => currentNow);
    prisma = setup.prisma;
    state = setup.state;

    server = createS3GatewayServer({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      region: "us-east-1",
      s3DataTransport: s3Transport,
      driveDataTransport: noopDriveTransport,
      now: () => currentNow,
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    endpoint = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  beforeEach(async () => {
    currentNow = new Date();
    state.organizations.clear();
    state.projects.clear();
    state.memberships = [];
    state.s3AccessKeys.clear();
    state.connections.clear();
    state.pools.clear();
    state.poolMembers = [];
    state.policies.clear();
    state.policyMembers = [];
    state.buckets.clear();
    state.objects.clear();
    state.objectVersions.clear();
    state.segments.clear();
    state.uploads.clear();
    state.multipartParts.clear();
    state.reservations.clear();
    state.auditEvents = [];
    s3Transport.objects.clear();

    orgAId = randomUUID();
    proj1Id = randomUUID();
    proj2Id = randomUUID();
    const adminUserId = randomUUID();
    bucketName = "phase12-main-bucket";
    proj2BucketName = "phase12-proj2-bucket";

    state.organizations.set(orgAId, {
      id: orgAId,
      name: "Phase12 Org",
      slug: "phase12-org",
      status: "ACTIVE",
      createdAt: currentNow,
      updatedAt: currentNow,
    });
    state.projects.set(proj1Id, {
      id: proj1Id,
      organizationId: orgAId,
      name: "Project 1",
      slug: "project-1",
      description: null,
      status: "ACTIVE",
      createdById: adminUserId,
      createdAt: currentNow,
      updatedAt: currentNow,
    });
    state.projects.set(proj2Id, {
      id: proj2Id,
      organizationId: orgAId,
      name: "Project 2",
      slug: "project-2",
      description: null,
      status: "ACTIVE",
      createdById: adminUserId,
      createdAt: new Date(currentNow.getTime() + 10),
      updatedAt: currentNow,
    });
    state.memberships.push({
      id: randomUUID(),
      organizationId: orgAId,
      userId: adminUserId,
      roleId: state.roles.get("ADMIN")!.id,
      status: "ACTIVE",
      createdAt: currentNow,
      updatedAt: currentNow,
    });

    const connId = randomUUID();
    const encryptedCred = await encryptJsonCredential(
      kms,
      { accessKeyId: "AKIA_REMOTE", secretAccessKey: "secret_remote" },
      `provider-conn:${orgAId}:${connId}`,
    );
    state.connections.set(connId, {
      id: connId,
      organizationId: orgAId,
      projectId: null,
      name: "Primary AWS S3",
      providerType: "S3_COMPATIBLE",
      status: "CONNECTED",
      publicConfig: {
        endpoint: "https://s3.remote.test",
        region: "us-east-1",
        bucket: "remote-phase12-bucket",
        forcePathStyle: true,
        accessKeyIdPreview: "AKIA...",
      },
      credentialsEncrypted: encryptedCred,
      encryptionKeyId: "k1",
      tokenExpiresAt: null,
      quotaTotalBytes: 10n * 1024n * 1024n * 1024n,
      quotaUsedBytes: 0n,
      quotaAvailableBytes: 10n * 1024n * 1024n * 1024n,
      quotaSyncedAt: currentNow,
      quotaConfidence: "HIGH",
      reservedBytes: 0n,
      rateLimitedUntil: null,
      consecutiveFailures: 0,
      lastHealthCheckAt: currentNow,
      lastHealthStatus: "ok",
      lastErrorCode: null,
      lastErrorMessage: null,
      createdById: adminUserId,
      createdAt: currentNow,
      updatedAt: currentNow,
    });

    const policyId = randomUUID();
    state.policies.set(policyId, {
      id: policyId,
      organizationId: orgAId,
      projectId: null,
      name: "Default S3 Policy",
      description: null,
      isDefault: true,
      mode: "PINNED_PROVIDER",
      allocationPolicy: "MOST_AVAILABLE",
      pinnedProviderConnectionId: connId,
      preferredPoolId: null,
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      allowStaleQuota: true,
      failurePolicy: "FAIL_FAST",
      roundRobinCursor: 0,
      createdById: null,
      createdAt: currentNow,
      updatedAt: currentNow,
    });

    state.buckets.set("b1", {
      id: "b1",
      organizationId: orgAId,
      projectId: proj1Id,
      name: bucketName,
      defaultStoragePolicyId: policyId,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: adminUserId,
      createdAt: currentNow,
      updatedAt: currentNow,
    });

    state.buckets.set("b2", {
      id: "b2",
      organizationId: orgAId,
      projectId: proj2Id,
      name: proj2BucketName,
      defaultStoragePolicyId: policyId,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: adminUserId,
      createdAt: currentNow,
      updatedAt: currentNow,
    });

    const keyService = new S3AccessKeyService({ prisma, kms });
    const adminActor: AuthenticatedActor = {
      userId: adminUserId,
      sessionId: "sess-1",
      email: "admin@phase12.test",
      name: "Phase12 Admin",
    };

    const adminKey = await keyService.createAccessKey(adminActor, orgAId, {
      name: "admin-key",
      roleKey: "ADMIN",
    });
    const roKey = await keyService.createAccessKey(adminActor, orgAId, {
      name: "ro-key",
      roleKey: "READONLY",
    });
    const p1Key = await keyService.createAccessKey(adminActor, orgAId, {
      name: "proj1-key",
      roleKey: "ADMIN",
      projectId: proj1Id,
    });

    const makeClient = (accessKeyId: string, secretAccessKey: string) =>
      new S3Client({
        region: "us-east-1",
        endpoint,
        forcePathStyle: true,
        credentials: { accessKeyId, secretAccessKey },
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      });

    adminClient = makeClient(adminKey.accessKey.accessKeyId, adminKey.secretAccessKey);
    readonlyClient = makeClient(roKey.accessKey.accessKeyId, roKey.secretAccessKey);
    proj1Client = makeClient(p1Key.accessKey.accessKeyId, p1Key.secretAccessKey);
  });

  it("validates presigned GET/PUT signature, expiry, RBAC, project scope, response overrides, and bucket policies", async () => {
    const payload = Buffer.from("presigned-hello,world\n");
    const putUrl = await getSignedUrl(
      adminClient,
      new PutObjectCommand({
        Bucket: bucketName,
        Key: "exports/report.csv",
        ContentType: "text/plain",
      }),
      { expiresIn: 300, signingDate: currentNow },
    );

    const putRes = await fetch(putUrl, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: payload,
    });
    expect(putRes.status).toBe(200);
    expect(putRes.headers.get("etag")).toBeTruthy();

    const getUrl = await getSignedUrl(
      adminClient,
      new GetObjectCommand({
        Bucket: bucketName,
        Key: "exports/report.csv",
        ResponseContentType: "text/csv",
        ResponseContentDisposition: 'attachment; filename="report.csv"',
      }),
      { expiresIn: 300, signingDate: currentNow },
    );

    const getRes = await fetch(getUrl);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("text/csv");
    expect(getRes.headers.get("content-disposition")).toBe('attachment; filename="report.csv"');
    expect(Buffer.from(await getRes.arrayBuffer())).toEqual(payload);

    // 1. Signature tampering -> 403 SignatureDoesNotMatch
    const tampered = getUrl.replace("report.csv", "other.csv");
    const tamperedRes = await fetch(tampered);
    expect(tamperedRes.status).toBe(403);
    expect(await tamperedRes.text()).toContain("SignatureDoesNotMatch");

    // 2. RBAC permission check -> READONLY key presigned PUT is denied (403 AccessDenied)
    const roPutUrl = await getSignedUrl(
      readonlyClient,
      new PutObjectCommand({ Bucket: bucketName, Key: "exports/ro-denied.txt" }),
      { expiresIn: 300, signingDate: currentNow },
    );
    const roPutRes = await fetch(roPutUrl, { method: "PUT", body: "nope" });
    expect(roPutRes.status).toBe(403);
    expect(await roPutRes.text()).toContain("AccessDenied");

    // READONLY presigned GET is allowed
    const roGetUrl = await getSignedUrl(
      readonlyClient,
      new GetObjectCommand({ Bucket: bucketName, Key: "exports/report.csv" }),
      { expiresIn: 300, signingDate: currentNow },
    );
    expect((await fetch(roGetUrl)).status).toBe(200);

    // 3. Project scope isolation -> proj1Key presigned GET against proj2Bucket -> 403 AccessDenied
    const crossProjGetUrl = await getSignedUrl(
      proj1Client,
      new GetObjectCommand({ Bucket: proj2BucketName, Key: "secret.txt" }),
      { expiresIn: 300, signingDate: currentNow },
    );
    const crossProjRes = await fetch(crossProjGetUrl);
    expect(crossProjRes.status).toBe(403);
    expect(await crossProjRes.text()).toContain("AccessDenied");

    // 4. Bucket policy denying presigned auth scheme while permitting header-signed GET
    await adminClient.send(
      new PutBucketPolicyCommand({
        Bucket: bucketName,
        Policy: JSON.stringify({
          Version: "2012-10-17",
          Statement: [
            {
              Sid: "DenyPresignedGets",
              Effect: "Deny",
              Principal: "*",
              Action: "s3:GetObject",
              Resource: `arn:aws:s3:::${bucketName}/*`,
              Condition: {
                StringEquals: { "buckit:AuthScheme": "presigned" },
              },
            },
          ],
        }),
      }),
    );

    const policyDeniedPresign = await fetch(getUrl);
    expect(policyDeniedPresign.status).toBe(403);
    expect(await policyDeniedPresign.text()).toContain("AccessDenied");

    const headerSignedGet = await adminClient.send(
      new GetObjectCommand({ Bucket: bucketName, Key: "exports/report.csv" }),
    );
    expect(Buffer.from(await headerSignedGet.Body!.transformToByteArray())).toEqual(payload);

    await adminClient.send(new DeleteBucketPolicyCommand({ Bucket: bucketName }));

    // 5. Expiry check -> advance clock past expiresIn (300s) -> 403 AccessDenied ("Request has expired")
    currentNow = new Date(currentNow.getTime() + 305_000);
    const expiredRes = await fetch(getUrl);
    expect(expiredRes.status).toBe(403);
    const expiredXml = await expiredRes.text();
    expect(expiredXml).toContain("AccessDenied");
    expect(expiredXml).toContain("expired");
  });

  it("supports bucket CORS configuration, unauthenticated OPTIONS preflight, and Origin response headers", async () => {
    await adminClient.send(
      new PutObjectCommand({ Bucket: bucketName, Key: "cors.txt", Body: "cors-ok" }),
    );

    await adminClient.send(
      new PutBucketCorsCommand({
        Bucket: bucketName,
        CORSConfiguration: {
          CORSRules: [
            {
              ID: "allow-app",
              AllowedOrigins: ["https://app.example.com"],
              AllowedMethods: ["GET", "PUT", "HEAD"],
              AllowedHeaders: ["content-type", "x-amz-*"],
              ExposeHeaders: ["ETag", "x-amz-version-id"],
              MaxAgeSeconds: 1800,
            },
          ],
        },
      }),
    );

    const gotCors = await adminClient.send(new GetBucketCorsCommand({ Bucket: bucketName }));
    expect(gotCors.CORSRules).toHaveLength(1);
    expect(gotCors.CORSRules?.[0]?.AllowedOrigins).toEqual(["https://app.example.com"]);
    expect(gotCors.CORSRules?.[0]?.MaxAgeSeconds).toBe(1800);

    // Unauthenticated CORS preflight OPTIONS
    const preflightRes = await fetch(`${endpoint}/${bucketName}/cors.txt`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://app.example.com",
        "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers": "content-type,x-amz-tagging",
      },
    });
    expect(preflightRes.status).toBe(200);
    expect(preflightRes.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(preflightRes.headers.get("access-control-allow-methods")).toContain("PUT");
    expect(preflightRes.headers.get("access-control-max-age")).toBe("1800");

    // Disallowed origin rejected with 403
    const evilPreflight = await fetch(`${endpoint}/${bucketName}/cors.txt`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example.com",
        "Access-Control-Request-Method": "GET",
      },
    });
    expect(evilPreflight.status).toBe(403);

    // Actual presigned GET carries CORS headers
    const presigned = await getSignedUrl(
      adminClient,
      new GetObjectCommand({ Bucket: bucketName, Key: "cors.txt" }),
      { expiresIn: 120, signingDate: currentNow },
    );
    const corsGet = await fetch(presigned, { headers: { Origin: "https://app.example.com" } });
    expect(corsGet.status).toBe(200);
    expect(corsGet.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(corsGet.headers.get("access-control-expose-headers")).toContain("ETag");

    await adminClient.send(new DeleteBucketCorsCommand({ Bucket: bucketName }));
    await expect(
      adminClient.send(new GetBucketCorsCommand({ Bucket: bucketName })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  });

  it("validates and enforces bucket policies including Deny, MalformedPolicy, and deletion", async () => {
    await adminClient.send(
      new PutObjectCommand({ Bucket: bucketName, Key: "protected.txt", Body: "keep-me" }),
    );

    await expect(
      adminClient.send(
        new PutBucketPolicyCommand({ Bucket: bucketName, Policy: "{not-valid-json" }),
      ),
    ).rejects.toMatchObject({ name: "MalformedPolicy" });

    const policyDoc = JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        {
          Sid: "ProtectObjects",
          Effect: "Deny",
          Principal: "*",
          Action: "s3:DeleteObject",
          Resource: `arn:aws:s3:::${bucketName}/protected*`,
        },
      ],
    });

    await adminClient.send(new PutBucketPolicyCommand({ Bucket: bucketName, Policy: policyDoc }));
    const fetchedPolicy = await adminClient.send(
      new GetBucketPolicyCommand({ Bucket: bucketName }),
    );
    expect(JSON.parse(fetchedPolicy.Policy ?? "{}")).toMatchObject({
      Version: "2012-10-17",
    });

    await expect(
      adminClient.send(new DeleteObjectCommand({ Bucket: bucketName, Key: "protected.txt" })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });

    await adminClient.send(new DeleteBucketPolicyCommand({ Bucket: bucketName }));
    await expect(
      adminClient.send(new GetBucketPolicyCommand({ Bucket: bucketName })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });

    const deleted = await adminClient.send(
      new DeleteObjectCommand({ Bucket: bucketName, Key: "protected.txt" }),
    );
    expect(deleted.$metadata.httpStatusCode).toBe(204);
  });

  it("supports object tagging on PutObject, HeadObject, PutObjectTagging, GetObjectTagging, DeleteObjectTagging", async () => {
    await adminClient.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: "tagged.txt",
        Body: "tagged-body",
        Tagging: "env=prod&team=core",
      }),
    );

    const head = await adminClient.send(
      new HeadObjectCommand({ Bucket: bucketName, Key: "tagged.txt" }),
    );
    expect(head.TagCount).toBe(2);

    const got = await adminClient.send(
      new GetObjectTaggingCommand({ Bucket: bucketName, Key: "tagged.txt" }),
    );
    expect(got.TagSet).toEqual([
      { Key: "env", Value: "prod" },
      { Key: "team", Value: "core" },
    ]);

    await adminClient.send(
      new PutObjectTaggingCommand({
        Bucket: bucketName,
        Key: "tagged.txt",
        Tagging: { TagSet: [{ Key: "stage", Value: "canary" }] },
      }),
    );
    const updated = await adminClient.send(
      new GetObjectTaggingCommand({ Bucket: bucketName, Key: "tagged.txt" }),
    );
    expect(updated.TagSet).toEqual([{ Key: "stage", Value: "canary" }]);

    // AWS allows at most 10 tags per object
    await expect(
      adminClient.send(
        new PutObjectTaggingCommand({
          Bucket: bucketName,
          Key: "tagged.txt",
          Tagging: {
            TagSet: Array.from({ length: 11 }, (_, idx) => ({
              Key: `k${idx}`,
              Value: `v${idx}`,
            })),
          },
        }),
      ),
    ).rejects.toMatchObject({ name: "InvalidTag" });

    await adminClient.send(
      new DeleteObjectTaggingCommand({ Bucket: bucketName, Key: "tagged.txt" }),
    );
    const afterDelete = await adminClient.send(
      new GetObjectTaggingCommand({ Bucket: bucketName, Key: "tagged.txt" }),
    );
    expect(afterDelete.TagSet ?? []).toEqual([]);
  });

  it("supports bucket versioning, versioned GET/TAG, ListObjectVersions, delete markers, and Suspended mode", async () => {
    const initialVer = await adminClient.send(
      new GetBucketVersioningCommand({ Bucket: bucketName }),
    );
    expect(initialVer.Status).toBeUndefined();

    await adminClient.send(
      new PutBucketVersioningCommand({
        Bucket: bucketName,
        VersioningConfiguration: { Status: "Enabled" },
      }),
    );
    const enabledVer = await adminClient.send(
      new GetBucketVersioningCommand({ Bucket: bucketName }),
    );
    expect(enabledVer.Status).toBe("Enabled");

    const put1 = await adminClient.send(
      new PutObjectCommand({ Bucket: bucketName, Key: "doc.txt", Body: "version-one" }),
    );
    const v1 = put1.VersionId!;
    expect(v1).toBeTruthy();

    currentNow = new Date(currentNow.getTime() + 1000);
    const put2 = await adminClient.send(
      new PutObjectCommand({ Bucket: bucketName, Key: "doc.txt", Body: "version-two" }),
    );
    const v2 = put2.VersionId!;
    expect(v2).toBeTruthy();
    expect(v2).not.toBe(v1);

    // Version-scoped tagging on v1
    await adminClient.send(
      new PutObjectTaggingCommand({
        Bucket: bucketName,
        Key: "doc.txt",
        VersionId: v1,
        Tagging: { TagSet: [{ Key: "rev", Value: "v1" }] },
      }),
    );
    const v1Tags = await adminClient.send(
      new GetObjectTaggingCommand({ Bucket: bucketName, Key: "doc.txt", VersionId: v1 }),
    );
    expect(v1Tags.TagSet).toEqual([{ Key: "rev", Value: "v1" }]);

    // Reading latest returns v2, reading ?versionId=v1 returns v1
    const latestObj = await adminClient.send(
      new GetObjectCommand({ Bucket: bucketName, Key: "doc.txt" }),
    );
    expect(await latestObj.Body!.transformToString()).toBe("version-two");

    const oldObj = await adminClient.send(
      new GetObjectCommand({ Bucket: bucketName, Key: "doc.txt", VersionId: v1 }),
    );
    expect(await oldObj.Body!.transformToString()).toBe("version-one");

    // Unversioned delete creates delete marker
    currentNow = new Date(currentNow.getTime() + 1000);
    const delMarkerRes = await adminClient.send(
      new DeleteObjectCommand({ Bucket: bucketName, Key: "doc.txt" }),
    );
    expect(delMarkerRes.DeleteMarker).toBe(true);
    const dmId = delMarkerRes.VersionId!;

    await expect(
      adminClient.send(new GetObjectCommand({ Bucket: bucketName, Key: "doc.txt" })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });

    await expect(
      adminClient.send(new GetObjectCommand({ Bucket: bucketName, Key: "doc.txt", VersionId: dmId })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 405 } });

    const listedVersions = await adminClient.send(
      new ListObjectVersionsCommand({ Bucket: bucketName }),
    );
    expect(listedVersions.Versions).toHaveLength(2);
    expect(listedVersions.DeleteMarkers).toHaveLength(1);
    expect(listedVersions.DeleteMarkers?.[0]?.IsLatest).toBe(true);

    // Delete the delete marker permanently -> restores v2 as current
    await adminClient.send(
      new DeleteObjectCommand({ Bucket: bucketName, Key: "doc.txt", VersionId: dmId }),
    );
    const restoredObj = await adminClient.send(
      new GetObjectCommand({ Bucket: bucketName, Key: "doc.txt" }),
    );
    expect(await restoredObj.Body!.transformToString()).toBe("version-two");

    // Suspend versioning -> null version created
    await adminClient.send(
      new PutBucketVersioningCommand({
        Bucket: bucketName,
        VersioningConfiguration: { Status: "Suspended" },
      }),
    );
    const suspendedVer = await adminClient.send(
      new GetBucketVersioningCommand({ Bucket: bucketName }),
    );
    expect(suspendedVer.Status).toBe("Suspended");

    await adminClient.send(
      new PutObjectCommand({ Bucket: bucketName, Key: "doc.txt", Body: "version-null" }),
    );
    const afterSuspendList = await adminClient.send(
      new ListObjectVersionsCommand({ Bucket: bucketName, Prefix: "doc.txt" }),
    );
    expect(afterSuspendList.Versions?.some((v) => v.VersionId === "null")).toBe(true);
  });

  it("supports lifecycle rule CRUD, rejects Transition with 501, and executes background expiration", async () => {
    // Reject unsupported Transition actions explicitly
    await expect(
      adminClient.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket: bucketName,
          LifecycleConfiguration: {
            Rules: [
              {
                ID: "unsupported-glacier",
                Status: "Enabled",
                Filter: { Prefix: "archive/" },
                Transitions: [{ Days: 30, StorageClass: "GLACIER" }],
              },
            ],
          },
        }),
      ),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 501 } });

    await adminClient.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: bucketName,
        LifecycleConfiguration: {
          Rules: [
            {
              ID: "expire-tmp",
              Status: "Enabled",
              Filter: { Prefix: "tmp/" },
              Expiration: { Days: 7 },
              NoncurrentVersionExpiration: { NoncurrentDays: 30 },
              AbortIncompleteMultipartUpload: { DaysAfterInitiation: 3 },
            },
          ],
        },
      }),
    );

    const gotLifecycle = await adminClient.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: bucketName }),
    );
    expect(gotLifecycle.Rules).toHaveLength(1);
    expect(gotLifecycle.Rules?.[0]?.ID).toBe("expire-tmp");
    expect(gotLifecycle.Rules?.[0]?.Expiration?.Days).toBe(7);

    // Put aged temp object and fresh keep object
    await adminClient.send(
      new PutObjectCommand({ Bucket: bucketName, Key: "tmp/stale.log", Body: "stale" }),
    );
    await adminClient.send(
      new PutObjectCommand({ Bucket: bucketName, Key: "keep/data.log", Body: "keep" }),
    );

    const policyService = new StoragePolicyService({ prisma });
    const dataPlane = new ObjectDataPlaneService({ prisma, policyService });
    const lifecycleService = new BucketLifecycleService({ prisma, dataPlane });

    const futureDate = new Date(currentNow.getTime() + 8 * 24 * 60 * 60 * 1000);
    const summary = await lifecycleService.evaluateBucketLifecycle({
      organizationId: orgAId,
      bucketId: "b1",
      now: futureDate,
    });
    expect(summary.bucketsEvaluated).toBe(1);
    expect(summary.expiredCurrentCount).toBe(1);

    await expect(
      adminClient.send(new HeadObjectCommand({ Bucket: bucketName, Key: "tmp/stale.log" })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
    const keptHead = await adminClient.send(
      new HeadObjectCommand({ Bucket: bucketName, Key: "keep/data.log" }),
    );
    expect(keptHead.ContentLength).toBe(4);

    await adminClient.send(new DeleteBucketLifecycleCommand({ Bucket: bucketName }));
    await expect(
      adminClient.send(new GetBucketLifecycleConfigurationCommand({ Bucket: bucketName })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  });

  it("returns 501 NotImplemented for deferred S3 operations without claiming universal compatibility", async () => {
    await adminClient.send(
      new PutObjectCommand({ Bucket: bucketName, Key: "a.txt", Body: "abc" }),
    );

    const assert501 = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        throw new Error("Expected 501 NotImplemented");
      } catch (err) {
        expect(err).toBeInstanceOf(S3ServiceException);
        const s3Err = err as S3ServiceException;
        expect(s3Err.$metadata.httpStatusCode).toBe(501);
        expect(s3Err.name).toBe("NotImplemented");
      }
    };

    await assert501(() =>
      adminClient.send(new GetObjectAclCommand({ Bucket: bucketName, Key: "a.txt" })),
    );
    await assert501(() =>
      adminClient.send(
        new CopyObjectCommand({
          Bucket: bucketName,
          Key: "b.txt",
          CopySource: `${bucketName}/a.txt`,
        }),
      ),
    );
    await assert501(() =>
      adminClient.send(
        new DeleteObjectsCommand({
          Bucket: bucketName,
          Delete: { Objects: [{ Key: "a.txt" }] },
        }),
      ),
    );
  });
});
