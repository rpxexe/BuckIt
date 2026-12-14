import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Readable, Writable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { EnvKeyManagementProvider, encryptJsonCredential } from "@buckit/crypto";
import {
  type Prisma,
  SYSTEM_ROLES,
  type AuditEvent,
  type Bucket,
  type BuckItPrismaClient,
  type Membership,
  type ObjectSegment,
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
import {
  GoogleDriveTransportError,
  type GoogleDriveDataTransport,
  type S3DataTransport,
} from "@buckit/providers";
import { computeSigV4Signature, parseSigV4Request } from "@buckit/s3-protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createS3GatewayServer } from "./app.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "s3-gateway-obj-it", level: "silent", destination });
}

interface DataPlaneTestState {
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
  segments: Map<string, ObjectSegment>;
  uploads: Map<string, UploadOperation>;
  reservations: Map<string, StorageReservation>;
  auditEvents: AuditEvent[];
}

function createPhase7InMemoryPrisma(): { prisma: BuckItPrismaClient; state: DataPlaneTestState } {
  const now = new Date();
  const state: DataPlaneTestState = {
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
    segments: new Map(),
    uploads: new Map(),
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
      createdAt: now,
      updatedAt: now,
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
          id: d["id"] as string,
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
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        state.s3AccessKeys.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: { where: { id?: string }; data: Record<string, unknown> }) => {
        const row = args.where.id ? state.s3AccessKeys.get(args.where.id) : undefined;
        if (!row) return Promise.resolve(null);
        const updated = { ...row, ...args.data, updatedAt: new Date() };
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
        const updated = { ...c, ...args.data, updatedAt: new Date() };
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
        const updated = { ...p, ...args.data, updatedAt: new Date() };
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
        const updated = { ...p, ...args.data, updatedAt: new Date() };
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
        where: { organizationId: string; status?: string; projectId?: string };
      }) =>
        Promise.resolve(
          [...state.buckets.values()].filter(
            (b) =>
              b.organizationId === args.where.organizationId &&
              (args.where.status === undefined || b.status === args.where.status) &&
              (args.where.projectId === undefined || b.projectId === args.where.projectId),
          ),
        ),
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
          versioningStatus: "DISABLED",
          corsRules: null,
          bucketPolicy: null,
          lifecycleRules: null,
          createdById: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        state.buckets.set(row.id, row);
        return Promise.resolve(row);
      },
    },
    storageObject: {
      findUnique: (args: {
        where: { bucketId_key?: { bucketId: string; key: string } };
        include?: { segments?: boolean | { where?: { isCurrent?: boolean; status?: string } } };
      }) => {
        if (!args.where.bucketId_key) return Promise.resolve(null);
        const { bucketId, key } = args.where.bucketId_key;
        const obj = [...state.objects.values()].find(
          (o) => o.bucketId === bucketId && o.key === key,
        );
        if (!obj) return Promise.resolve(null);
        if (args.include?.segments) {
          const segFilter =
            typeof args.include.segments === "object" ? args.include.segments.where : undefined;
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
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        state.objects.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const row = state.objects.get(args.where.id_organizationId.id)!;
        const updated = { ...row, ...args.data, updatedAt: new Date() };
        state.objects.set(row.id, updated);
        return Promise.resolve(updated);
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
          createdAt: new Date(),
          updatedAt: new Date(),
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
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const row = state.uploads.get(args.where.id_organizationId.id)!;
        const updated = { ...row, ...args.data, updatedAt: new Date() };
        state.uploads.set(row.id, updated);
        return Promise.resolve(updated);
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
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        state.segments.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = state.segments.get(args.where.id)!;
        const updated = { ...row, ...args.data, updatedAt: new Date() };
        state.segments.set(row.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: (args: {
        where: { uploadOperationId?: string; objectId?: string; isCurrent?: boolean };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, seg] of state.segments.entries()) {
          const matchesUpload =
            args.where.uploadOperationId === undefined ||
            seg.uploadOperationId === args.where.uploadOperationId;
          const matchesObj =
            args.where.objectId === undefined || seg.objectId === args.where.objectId;
          const matchesCurr =
            args.where.isCurrent === undefined || seg.isCurrent === args.where.isCurrent;
          if (matchesUpload && matchesObj && matchesCurr) {
            state.segments.set(id, { ...seg, ...args.data, updatedAt: new Date() });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
      findMany: (args: { where: { objectId?: string; isCurrent?: boolean } }) => {
        return Promise.resolve(
          [...state.segments.values()]
            .filter(
              (s) =>
                (args.where.objectId === undefined || s.objectId === args.where.objectId) &&
                (args.where.isCurrent === undefined || s.isCurrent === args.where.isCurrent),
            )
            .sort((a, b) => a.segmentIndex - b.segmentIndex),
        );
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
          createdAt: new Date(),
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
        where: { id: string; status: string };
        data: Record<string, unknown>;
      }) => {
        const row = state.reservations.get(args.where.id);
        if (!row || row.status !== args.where.status) {
          return Promise.resolve({ count: 0 });
        }
        state.reservations.set(row.id, { ...row, ...args.data });
        return Promise.resolve({ count: 1 });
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
          createdAt: new Date(),
        };
        state.auditEvents.push(row);
        return Promise.resolve(row);
      },
    },
  };

  return { prisma: db as unknown as BuckItPrismaClient, state };
}

class InMemoryGoogleDriveDataTransport implements GoogleDriveDataTransport {
  readonly filesByToken = new Map<string, Map<string, Buffer>>();
  currentInFlight = 0;
  maxInFlight = 0;
  delayMs = 0;
  failOnUploadCall?: number | undefined;
  uploadCallCount = 0;
  failDelete = false;
  corruptReturnedSizeOnCall?: number | undefined;

  resetControls(): void {
    this.currentInFlight = 0;
    this.maxInFlight = 0;
    this.delayMs = 0;
    this.failOnUploadCall = undefined;
    this.uploadCallCount = 0;
    this.failDelete = false;
    this.corruptReturnedSizeOnCall = undefined;
  }

  async uploadFileStream(params: {
    accessToken: string;
    name: string;
    mimeType?: string;
    stream: Readable;
    knownLength?: bigint;
    abortSignal?: AbortSignal;
  }) {
    const callIdx = ++this.uploadCallCount;
    this.currentInFlight += 1;
    if (this.currentInFlight > this.maxInFlight) {
      this.maxInFlight = this.currentInFlight;
    }

    try {
      const chunks: Buffer[] = [];
      for await (const chunk of params.stream) {
        if (params.abortSignal?.aborted) {
          throw new GoogleDriveTransportError("ABORTED", 499, "Upload aborted");
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      if (this.delayMs > 0) {
        await new Promise((r) => setTimeout(r, this.delayMs));
      }
      if (params.abortSignal?.aborted) {
        throw new GoogleDriveTransportError("ABORTED", 499, "Upload aborted");
      }
      if (this.failOnUploadCall === callIdx) {
        throw new GoogleDriveTransportError("DRIVE_ERROR", 500, "Simulated Drive outage");
      }

      const data = Buffer.concat(chunks);
      const fileId = `gd-${randomUUID()}`;
      let accountMap = this.filesByToken.get(params.accessToken);
      if (!accountMap) {
        accountMap = new Map();
        this.filesByToken.set(params.accessToken, accountMap);
      }
      accountMap.set(fileId, data);

      const reportedSize =
        this.corruptReturnedSizeOnCall === callIdx
          ? BigInt(data.byteLength + 10)
          : BigInt(data.byteLength);

      return {
        fileId,
        sizeBytes: reportedSize,
        md5Checksum: createHash("md5").update(data).digest("hex"),
      };
    } finally {
      this.currentInFlight -= 1;
    }
  }

  downloadFileStream(params: {
    accessToken: string;
    fileId: string;
    range?: { start: bigint; end: bigint };
  }) {
    const accountMap = this.filesByToken.get(params.accessToken);
    const data = accountMap?.get(params.fileId);
    if (!data) {
      return Promise.reject(
        new GoogleDriveTransportError("DRIVE_FILE_NOT_FOUND", 404, "Drive file not found"),
      );
    }

    const slice = params.range
      ? data.subarray(Number(params.range.start), Number(params.range.end) + 1)
      : data;

    // Emit in small chunks to verify streaming reconstruction
    const stream = new Readable({
      read() {
        for (let i = 0; i < slice.byteLength; i += 8192) {
          this.push(slice.subarray(i, i + 8192));
        }
        this.push(null);
      },
    });
    return Promise.resolve({
      stream,
      contentLength: BigInt(slice.byteLength),
      contentType: "application/octet-stream",
    });
  }

  deleteFile(params: { accessToken: string; fileId: string }): Promise<void> {
    if (this.failDelete) {
      return Promise.reject(
        new GoogleDriveTransportError("DRIVE_DELETE_FAILED", 500, "Simulated delete failure"),
      );
    }
    this.filesByToken.get(params.accessToken)?.delete(params.fileId);
    return Promise.resolve();
  }
}

class InMemoryS3DataTransport implements S3DataTransport {
  readonly objects = new Map<string, Buffer>();
  readonly multiparts = new Map<string, Map<number, Buffer>>();
  readonly seenProviderTypes: Array<{ op: string; providerType: string | undefined; key: string }> =
    [];
  multipartCount = 0;
  abortedUploads: string[] = [];

  async putObjectStream(params: {
    providerType?: string | undefined;
    config: { bucket: string };
    key: string;
    body: Readable | Uint8Array;
  }) {
    this.seenProviderTypes.push({
      op: "putObject",
      providerType: params.providerType,
      key: params.key,
    });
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

  createMultipartUpload(params: {
    providerType?: string | undefined;
    config: { bucket: string };
    key: string;
  }) {
    this.seenProviderTypes.push({
      op: "createMultipart",
      providerType: params.providerType,
      key: params.key,
    });
    this.multipartCount += 1;
    const uploadId = `mp-${randomUUID()}`;
    this.multiparts.set(uploadId, new Map());
    return Promise.resolve({ uploadId });
  }

  uploadPart(params: { uploadId: string; partNumber: number; body: Uint8Array }) {
    const parts = this.multiparts.get(params.uploadId);
    if (!parts) return Promise.reject(new Error("Missing uploadId"));
    const buf = Buffer.from(params.body);
    parts.set(params.partNumber, buf);
    return Promise.resolve({ etag: `"${createHash("md5").update(buf).digest("hex")}"` });
  }

  completeMultipartUpload(params: {
    config: { bucket: string };
    key: string;
    uploadId: string;
    parts: Array<{ partNumber: number; etag: string }>;
  }) {
    const parts = this.multiparts.get(params.uploadId);
    if (!parts) return Promise.reject(new Error("Missing uploadId"));
    const ordered = params.parts
      .slice()
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((p) => parts.get(p.partNumber)!);
    const full = Buffer.concat(ordered);
    this.objects.set(`${params.config.bucket}/${params.key}`, full);
    this.multiparts.delete(params.uploadId);
    return Promise.resolve({
      etag: `"${createHash("md5").update(full).digest("hex")}-${ordered.length}"`,
    });
  }

  abortMultipartUpload(params: { uploadId: string }) {
    this.multiparts.delete(params.uploadId);
    this.abortedUploads.push(params.uploadId);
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

async function readSdkStream(body: unknown): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function makeS3Client(
  endpoint: string,
  accessKeyId: string,
  secretAccessKey: string,
  options?: { requestChecksumCalculation?: "WHEN_SUPPORTED" | "WHEN_REQUIRED" },
) {
  return new S3Client({
    endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 1,
    ...(options?.requestChecksumCalculation
      ? { requestChecksumCalculation: options.requestChecksumCalculation }
      : {}),
  });
}

async function expectS3Status(
  promise: Promise<unknown>,
  expectedStatus: number,
  expectedCode?: string,
) {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(S3ServiceException);
  const s3Err = caught as S3ServiceException;
  expect(s3Err.$metadata.httpStatusCode, `${s3Err.name}: ${s3Err.message}`).toBe(expectedStatus);
  if (expectedCode) {
    expect(s3Err.name).toBe(expectedCode);
  }
}

describe("Phase 7 S3 object streaming operations, segmentation, rollback & cross-tenant authz", () => {
  const { prisma, state } = createPhase7InMemoryPrisma();
  const key1 = randomBytes(32).toString("hex");
  const kms = EnvKeyManagementProvider.fromConfig(`k1:${key1}`, "k1");
  const accessKeyService = new S3AccessKeyService({ prisma, kms });
  const driveTransport = new InMemoryGoogleDriveDataTransport();
  const s3Transport = new InMemoryS3DataTransport();

  const DRIVE_SEG_SIZE = 64 * 1024; // 64 KiB segments
  const S3_PART_SIZE = 32 * 1024; // 32 KiB parts for test speed
  const CONCURRENCY = 2;

  const server = createS3GatewayServer({
    logger: createSilentLogger(),
    checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
    prisma,
    kms,
    region: "us-east-1",
    driveSegmentSizeBytes: DRIVE_SEG_SIZE,
    s3PartSizeBytes: S3_PART_SIZE,
    uploadConcurrency: CONCURRENCY,
    driveDataTransport: driveTransport,
    s3DataTransport: s3Transport,
  });

  let endpoint = "";
  let hostHeader = "";

  const orgAId = randomUUID();
  const orgBId = randomUUID();
  const projA1Id = randomUUID();
  const projA2Id = randomUUID();
  const projB1Id = randomUUID();
  const ownerAId = randomUUID();
  const ownerBId = randomUUID();

  const driveConnIds = [randomUUID(), randomUUID(), randomUUID()] as const;
  const s3ConnId = randomUUID();
  const poolId = randomUUID();
  const drivePolicyId = randomUUID();
  const s3PolicyId = randomUUID();
  const driveBucketId = randomUUID();
  const proj2BucketId = randomUUID();
  const s3BucketId = randomUUID();
  const orgBBucketId = randomUUID();

  let adminKey: { accessKeyId: string; secretAccessKey: string };
  let memberKey: { accessKeyId: string; secretAccessKey: string };
  let readonlyKey: { accessKeyId: string; secretAccessKey: string };
  let proj1Key: { accessKeyId: string; secretAccessKey: string };
  let orgBKey: { accessKeyId: string; secretAccessKey: string };

  beforeAll(async () => {
    const now = new Date();
    state.organizations.set(orgAId, {
      id: orgAId,
      name: "Acme Storage",
      slug: "acme",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    state.organizations.set(orgBId, {
      id: orgBId,
      name: "Globex Media",
      slug: "globex",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });

    state.projects.set(projA1Id, {
      id: projA1Id,
      organizationId: orgAId,
      name: "Core",
      slug: "core",
      description: null,
      status: "ACTIVE",
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });
    state.projects.set(projA2Id, {
      id: projA2Id,
      organizationId: orgAId,
      name: "Secondary",
      slug: "secondary",
      description: null,
      status: "ACTIVE",
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });
    state.projects.set(projB1Id, {
      id: projB1Id,
      organizationId: orgBId,
      name: "Globex Core",
      slug: "globex-core",
      description: null,
      status: "ACTIVE",
      createdById: ownerBId,
      createdAt: now,
      updatedAt: now,
    });

    const ownerRole = state.roles.get("OWNER")!;
    state.memberships.push(
      {
        id: randomUUID(),
        organizationId: orgAId,
        userId: ownerAId,
        roleId: ownerRole.id,
        status: "ACTIVE",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: randomUUID(),
        organizationId: orgBId,
        userId: ownerBId,
        roleId: ownerRole.id,
        status: "ACTIVE",
        createdAt: now,
        updatedAt: now,
      },
    );

    // 3 Google Drive accounts in a ROUND_ROBIN pool, each with 600 KiB quota
    // (1.5 MiB upload CANNOT fit on any single account, forcing multi-account segmentation!)
    for (let i = 0; i < 3; i += 1) {
      const connId = driveConnIds[i]!;
      const env = await encryptJsonCredential(
        kms,
        { accessToken: `drive-tok-${i + 1}`, refreshToken: `drive-rt-${i + 1}` },
        `provider-conn:${orgAId}:${connId}`,
      );
      state.connections.set(connId, {
        id: connId,
        organizationId: orgAId,
        projectId: null,
        name: `Drive Account ${i + 1}`,
        providerType: "GOOGLE_DRIVE",
        status: "CONNECTED",
        publicConfig: { googleAccountEmail: `drive${i + 1}@acme.test`, scopes: [] },
        credentialsEncrypted: env,
        encryptionKeyId: "k1",
        tokenExpiresAt: new Date(now.getTime() + 3600_000),
        quotaTotalBytes: 600n * 1024n,
        quotaUsedBytes: 0n,
        quotaAvailableBytes: 600n * 1024n,
        quotaSyncedAt: now,
        quotaConfidence: "HIGH",
        reservedBytes: 0n,
        rateLimitedUntil: null,
        consecutiveFailures: 0,
        lastHealthCheckAt: now,
        lastHealthStatus: "ok",
        lastErrorCode: null,
        lastErrorMessage: null,
        createdById: ownerAId,
        createdAt: new Date(now.getTime() + i),
        updatedAt: now,
      });
      state.poolMembers.push({
        id: randomUUID(),
        organizationId: orgAId,
        poolId,
        providerConnectionId: connId,
        priority: i + 1,
        weight: 1,
        status: "ACTIVE",
        lastAllocatedAt: null,
        createdAt: new Date(now.getTime() + i),
        updatedAt: now,
      });
    }

    state.pools.set(poolId, {
      id: poolId,
      organizationId: orgAId,
      projectId: null,
      name: "Drive Pool",
      allocationPolicy: "ROUND_ROBIN",
      status: "ACTIVE",
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      roundRobinCursor: 0,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    // Native S3_COMPATIBLE connection
    const s3Env = await encryptJsonCredential(
      kms,
      { accessKeyId: "REMOTEAK", secretAccessKey: "REMOTESECRET1234" },
      `provider-conn:${orgAId}:${s3ConnId}`,
    );
    state.connections.set(s3ConnId, {
      id: s3ConnId,
      organizationId: orgAId,
      projectId: null,
      name: "Upstream S3",
      providerType: "S3_COMPATIBLE",
      status: "CONNECTED",
      publicConfig: {
        endpoint: "https://s3.remote.test",
        region: "us-east-1",
        bucket: "remote-backing-bucket",
        forcePathStyle: true,
        accessKeyIdPreview: "REMO...",
      },
      credentialsEncrypted: s3Env,
      encryptionKeyId: "k1",
      tokenExpiresAt: null,
      quotaTotalBytes: null,
      quotaUsedBytes: null,
      quotaAvailableBytes: null,
      quotaSyncedAt: null,
      quotaConfidence: "UNKNOWN",
      reservedBytes: 0n,
      rateLimitedUntil: null,
      consecutiveFailures: 0,
      lastHealthCheckAt: now,
      lastHealthStatus: "ok",
      lastErrorCode: null,
      lastErrorMessage: null,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    state.policies.set(drivePolicyId, {
      id: drivePolicyId,
      organizationId: orgAId,
      projectId: null,
      name: "Drive Pool Policy",
      description: null,
      isDefault: true,
      mode: "PREFERRED_POOL",
      allocationPolicy: "ROUND_ROBIN",
      pinnedProviderConnectionId: null,
      preferredPoolId: poolId,
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      allowStaleQuota: false,
      failurePolicy: "FALLBACK_TO_SECONDARY",
      roundRobinCursor: 0,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    state.policies.set(s3PolicyId, {
      id: s3PolicyId,
      organizationId: orgAId,
      projectId: null,
      name: "Pinned S3 Policy",
      description: null,
      isDefault: false,
      mode: "PINNED_PROVIDER",
      allocationPolicy: "MOST_AVAILABLE",
      pinnedProviderConnectionId: s3ConnId,
      preferredPoolId: null,
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      allowStaleQuota: false,
      failurePolicy: "FAIL_FAST",
      roundRobinCursor: 0,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    state.buckets.set(driveBucketId, {
      id: driveBucketId,
      organizationId: orgAId,
      projectId: projA1Id,
      name: "drive-bucket",
      defaultStoragePolicyId: drivePolicyId,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });
    state.buckets.set(proj2BucketId, {
      id: proj2BucketId,
      organizationId: orgAId,
      projectId: projA2Id,
      name: "proj2-bucket",
      defaultStoragePolicyId: drivePolicyId,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });
    state.buckets.set(s3BucketId, {
      id: s3BucketId,
      organizationId: orgAId,
      projectId: projA1Id,
      name: "native-s3-bucket",
      defaultStoragePolicyId: s3PolicyId,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });
    state.buckets.set(orgBBucketId, {
      id: orgBBucketId,
      organizationId: orgBId,
      projectId: projB1Id,
      name: "globex-bucket",
      defaultStoragePolicyId: null,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: ownerBId,
      createdAt: now,
      updatedAt: now,
    });

    const actorA: AuthenticatedActor = {
      userId: ownerAId,
      sessionId: randomUUID(),
      email: "owner@acme.test",
      name: "Acme Owner",
    };
    const actorB: AuthenticatedActor = {
      userId: ownerBId,
      sessionId: randomUUID(),
      email: "owner@globex.test",
      name: "Globex Owner",
    };

    const issuedAdmin = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "admin",
      roleKey: "ADMIN",
    });
    adminKey = {
      accessKeyId: issuedAdmin.accessKey.accessKeyId,
      secretAccessKey: issuedAdmin.secretAccessKey,
    };
    const issuedMember = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "member",
      roleKey: "MEMBER",
    });
    memberKey = {
      accessKeyId: issuedMember.accessKey.accessKeyId,
      secretAccessKey: issuedMember.secretAccessKey,
    };
    const issuedReadonly = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "readonly",
      roleKey: "READONLY",
    });
    readonlyKey = {
      accessKeyId: issuedReadonly.accessKey.accessKeyId,
      secretAccessKey: issuedReadonly.secretAccessKey,
    };
    const issuedProj1 = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "proj1-admin",
      projectId: projA1Id,
      roleKey: "ADMIN",
    });
    proj1Key = {
      accessKeyId: issuedProj1.accessKey.accessKeyId,
      secretAccessKey: issuedProj1.secretAccessKey,
    };
    const issuedOrgB = await accessKeyService.createAccessKey(actorB, orgBId, {
      name: "orgb-owner",
      roleKey: "OWNER",
    });
    orgBKey = {
      accessKeyId: issuedOrgB.accessKey.accessKeyId,
      secretAccessKey: issuedOrgB.secretAccessKey,
    };

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    hostHeader = `127.0.0.1:${port}`;
    endpoint = `http://${hostHeader}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve())),
    );
  });

  beforeEach(() => {
    driveTransport.resetControls();
  });

  it("streams a large 1.5 MiB stream across 3 Google Drive accounts with bounded concurrency, manifest verification, GetObject/Range reconstruction, ListObjectsV2 pagination & DeleteObject", async () => {
    const client = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);
    driveTransport.delayMs = 5;

    // 1.5 MiB + 123 bytes = 1,572,987 bytes (24 full 64 KiB segments + 1 final partial segment = 25 segments)
    // Exceeds each individual 600 KiB Drive account quota, proving multi-account distribution!
    const totalLength = 1536 * 1024 + 123;
    const expectedData = randomBytes(totalLength);
    const expectedSha = createHash("sha256").update(expectedData).digest("hex");

    // Emit from a Readable stream in 16 KiB chunks with unknown Content-Length (streaming backpressure test)
    let emittedBytes = 0;
    const inputStream = new Readable({
      read() {
        if (emittedBytes >= expectedData.byteLength) {
          this.push(null);
          return;
        }
        const nextEnd = Math.min(emittedBytes + 16384, expectedData.byteLength);
        const slice = expectedData.subarray(emittedBytes, nextEnd);
        emittedBytes = nextEnd;
        this.push(slice);
      },
    });

    const putRes = await client.send(
      new PutObjectCommand({
        Bucket: "drive-bucket",
        Key: "large/archive.bin",
        Body: inputStream,
        ContentLength: totalLength,
        ContentType: "application/octet-stream",
        Metadata: { origin: "stream-test" },
      }),
    );
    expect(putRes.ETag).toBeTruthy();

    // Bounded concurrency respected
    expect(driveTransport.maxInFlight).toBeGreaterThanOrEqual(1);
    expect(driveTransport.maxInFlight).toBeLessThanOrEqual(CONCURRENCY);

    // Verify 25 ordered, verified segments spread across all 3 Drive accounts
    const objRow = [...state.objects.values()].find(
      (o) => o.bucketId === driveBucketId && o.key === "large/archive.bin" && o.status === "ACTIVE",
    )!;
    expect(objRow.sizeBytes).toBe(BigInt(totalLength));
    expect(objRow.checksumSha256).toBe(expectedSha);

    const committedSegs = [...state.segments.values()]
      .filter((s) => s.objectId === objRow.id && s.isCurrent && s.status === "COMMITTED")
      .sort((a, b) => a.segmentIndex - b.segmentIndex);
    expect(committedSegs).toHaveLength(25);

    const usedDriveIds = new Set(committedSegs.map((s) => s.providerConnectionId));
    expect(usedDriveIds.size).toBe(3);

    let runningOffset = 0n;
    for (let i = 0; i < committedSegs.length; i += 1) {
      const seg = committedSegs[i]!;
      expect(seg.segmentIndex).toBe(i);
      expect(seg.byteOffset).toBe(runningOffset);
      expect(seg.remoteFileId).toMatch(/^gd-/);
      expect(seg.checksumSha256).toMatch(/^[0-9a-f]{64}$/);
      runningOffset += seg.sizeBytes;
    }
    expect(runningOffset).toBe(BigInt(totalLength));

    // Per-connection quota deducted accurately (not totalLength per connection!)
    let sumUsedQuota = 0n;
    for (const cid of driveConnIds) {
      const c = state.connections.get(cid)!;
      expect(c.reservedBytes).toBe(0n);
      sumUsedQuota += c.quotaUsedBytes ?? 0n;
    }
    expect(sumUsedQuota).toBe(BigInt(totalLength));

    // HeadObject
    const head = await client.send(
      new HeadObjectCommand({ Bucket: "drive-bucket", Key: "large/archive.bin" }),
    );
    expect(head.ContentLength).toBe(totalLength);
    expect(head.Metadata).toEqual({ origin: "stream-test" });
    expect(head.AcceptRanges).toBe("bytes");

    // Full GetObject reconstruction
    const getFull = await client.send(
      new GetObjectCommand({ Bucket: "drive-bucket", Key: "large/archive.bin" }),
    );
    const downloadedFull = await readSdkStream(getFull.Body);
    expect(downloadedFull.byteLength).toBe(totalLength);
    expect(createHash("sha256").update(downloadedFull).digest("hex")).toBe(expectedSha);

    // Range GetObject spanning across segment 0 -> segment 1 -> segment 2 boundaries!
    const rStart = 60_000;
    const rEnd = 140_000;
    const getRange = await client.send(
      new GetObjectCommand({
        Bucket: "drive-bucket",
        Key: "large/archive.bin",
        Range: `bytes=${rStart}-${rEnd}`,
      }),
    );
    const downloadedRange = await readSdkStream(getRange.Body);
    expect(downloadedRange.equals(expectedData.subarray(rStart, rEnd + 1))).toBe(true);

    // Invalid Range -> 416 InvalidRange
    await expectS3Status(
      client.send(
        new GetObjectCommand({
          Bucket: "drive-bucket",
          Key: "large/archive.bin",
          Range: `bytes=${totalLength + 10}-${totalLength + 20}`,
        }),
      ),
      416,
      "InvalidRange",
    );

    // ListObjectsV2 pagination across multiple keys
    for (const k of ["p/1.txt", "p/2.txt", "p/3.txt"]) {
      await client.send(
        new PutObjectCommand({ Bucket: "drive-bucket", Key: k, Body: Buffer.from(k) }),
      );
    }
    const page1 = await client.send(
      new ListObjectsV2Command({ Bucket: "drive-bucket", Prefix: "p/", MaxKeys: 2 }),
    );
    expect(page1.Contents?.map((c) => c.Key)).toEqual(["p/1.txt", "p/2.txt"]);
    expect(page1.IsTruncated).toBe(true);
    const page2 = await client.send(
      new ListObjectsV2Command({
        Bucket: "drive-bucket",
        Prefix: "p/",
        MaxKeys: 2,
        ContinuationToken: page1.NextContinuationToken,
      }),
    );
    expect(page2.Contents?.map((c) => c.Key)).toEqual(["p/3.txt"]);
    expect(page2.IsTruncated).toBe(false);

    // DeleteObject removes all 25 Drive files and reclaims Drive quota
    await client.send(
      new DeleteObjectCommand({ Bucket: "drive-bucket", Key: "large/archive.bin" }),
    );
    await expectS3Status(
      client.send(new HeadObjectCommand({ Bucket: "drive-bucket", Key: "large/archive.bin" })),
      404,
    );
    // Idempotent second DeleteObject -> 204
    await client.send(
      new DeleteObjectCommand({ Bucket: "drive-bucket", Key: "large/archive.bin" }),
    );
    // Remote Drive files deleted
    for (const seg of committedSegs) {
      for (const accountMap of driveTransport.filesByToken.values()) {
        expect(accountMap.has(seg.remoteFileId!)).toBe(false);
      }
    }
  });

  it("stores native single logical objects (single PutObject & native Multipart) on S3_COMPATIBLE providers", async () => {
    const client = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);

    // Small object (<= S3_PART_SIZE = 32 KiB) -> single PutObject
    const smallPayload = randomBytes(1024);
    await client.send(
      new PutObjectCommand({
        Bucket: "native-s3-bucket",
        Key: "small.txt",
        Body: smallPayload,
        ContentType: "text/plain",
      }),
    );
    const smallGet = await client.send(
      new GetObjectCommand({ Bucket: "native-s3-bucket", Key: "small.txt" }),
    );
    expect((await readSdkStream(smallGet.Body)).equals(smallPayload)).toBe(true);

    // Large stream (> S3_PART_SIZE = 32 KiB) without ContentLength -> native CreateMultipartUpload + UploadPart + CompleteMultipartUpload
    const streamingClient = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey, {
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
    const largePayload = randomBytes(90 * 1024); // 3 parts
    const largeStream = Readable.from([
      largePayload.subarray(0, 45000),
      largePayload.subarray(45000),
    ]);
    const beforeMpCount = s3Transport.multipartCount;
    await streamingClient.send(
      new PutObjectCommand({
        Bucket: "native-s3-bucket",
        Key: "large-native.bin",
        Body: largeStream,
      }),
    );
    expect(s3Transport.multipartCount).toBe(beforeMpCount + 1);

    // BuckIt stores 1 normal logical ObjectSegment pointing to native S3 object
    const objRow = [...state.objects.values()].find(
      (o) => o.bucketId === s3BucketId && o.key === "large-native.bin" && o.status === "ACTIVE",
    )!;
    const segs = [...state.segments.values()].filter(
      (s) => s.objectId === objRow.id && s.isCurrent,
    );
    expect(segs).toHaveLength(1);
    expect(segs[0]!.remoteObjectKey).toContain("large-native.bin");

    const rangeOut = await client.send(
      new GetObjectCommand({
        Bucket: "native-s3-bucket",
        Key: "large-native.bin",
        Range: "bytes=100-499",
      }),
    );
    expect((await readSdkStream(rangeOut.Body)).equals(largePayload.subarray(100, 500))).toBe(true);

    // DeleteObject removes native remote object
    const remoteKey = segs[0]!.remoteObjectKey!;
    expect(s3Transport.objects.has(`remote-backing-bucket/${remoteKey}`)).toBe(true);
    await client.send(
      new DeleteObjectCommand({ Bucket: "native-s3-bucket", Key: "large-native.bin" }),
    );
    expect(s3Transport.objects.has(`remote-backing-bucket/${remoteKey}`)).toBe(false);
  });

  it("handles interrupted uploads, verification failures, SHA256 mismatches & overwrite safety without corrupting committed objects", async () => {
    const client = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);

    // Seed v1 of overwrite-safe.bin
    const v1Data = Buffer.from("version-one-intact-content");
    await client.send(
      new PutObjectCommand({
        Bucket: "drive-bucket",
        Key: "overwrite-safe.bin",
        Body: v1Data,
      }),
    );

    // 1. Mid-stream provider failure on segment 2 during v2 overwrite -> rolls back cleanly, v1 intact!
    driveTransport.resetControls();
    driveTransport.failOnUploadCall = 2;
    const v2FailData = randomBytes(150 * 1024); // 3 segments (> 2 * 64 KiB)
    await expectS3Status(
      client.send(
        new PutObjectCommand({
          Bucket: "drive-bucket",
          Key: "overwrite-safe.bin",
          Body: v2FailData,
        }),
      ),
      502,
    );

    // v1 must be completely untouched
    const v1Check = await client.send(
      new GetObjectCommand({ Bucket: "drive-bucket", Key: "overwrite-safe.bin" }),
    );
    expect((await readSdkStream(v1Check.Body)).equals(v1Data)).toBe(true);
    for (const cid of driveConnIds) {
      expect(state.connections.get(cid)!.reservedBytes).toBe(0n);
    }

    // 2. Provider size verification mismatch -> rejected BEFORE commit, metadata stays at v1
    driveTransport.resetControls();
    driveTransport.corruptReturnedSizeOnCall = 1;
    await expectS3Status(
      client.send(
        new PutObjectCommand({
          Bucket: "drive-bucket",
          Key: "overwrite-safe.bin",
          Body: Buffer.from("should-not-commit"),
        }),
      ),
      507,
    );
    const v1AfterVerifyFail = await client.send(
      new GetObjectCommand({ Bucket: "drive-bucket", Key: "overwrite-safe.bin" }),
    );
    expect((await readSdkStream(v1AfterVerifyFail.Body)).equals(v1Data)).toBe(true);

    // 3. Cleanup failure during interrupted upload -> RECONCILIATION_REQUIRED
    driveTransport.resetControls();
    driveTransport.failOnUploadCall = 2;
    driveTransport.failDelete = true;
    await expectS3Status(
      client.send(
        new PutObjectCommand({
          Bucket: "drive-bucket",
          Key: "reconcile-me.bin",
          Body: randomBytes(150 * 1024),
        }),
      ),
      502,
    );
    const recUpload = [...state.uploads.values()].find((u) => u.key === "reconcile-me.bin")!;
    expect(recUpload.status).toBe("RECONCILIATION_REQUIRED");
    expect(
      [...state.objects.values()].find(
        (o) => o.key === "reconcile-me.bin" && o.status === "ACTIVE",
      ),
    ).toBeUndefined();

    // 4. If-None-Match: * precondition blocks overwrite with 412 PreconditionFailed
    driveTransport.resetControls();
    await expectS3Status(
      client.send(
        new PutObjectCommand({
          Bucket: "drive-bucket",
          Key: "overwrite-safe.bin",
          Body: Buffer.from("blocked"),
          IfNoneMatch: "*",
        }),
      ),
      412,
      "PreconditionFailed",
    );

    // 5. SHA256_HEX mismatch on PutObject stream -> 400 XAmzContentSHA256Mismatch, never committed
    const now = new Date();
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const amzDate = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}T${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}${pad2(now.getUTCSeconds())}Z`;
    const dateStamp = amzDate.slice(0, 8);
    const claimedSha = createHash("sha256").update("declared-body").digest("hex");
    const parsedReq = parseSigV4Request(
      {
        method: "PUT",
        url: "/drive-bucket/bad-sha.bin",
        headers: {
          host: hostHeader,
          "x-amz-content-sha256": claimedSha,
          "x-amz-date": amzDate,
          authorization: `AWS4-HMAC-SHA256 Credential=${adminKey.accessKeyId}/${dateStamp}/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${"0".repeat(64)}`,
        },
      },
      { now },
    );
    const sig = computeSigV4Signature(
      adminKey.secretAccessKey,
      parsedReq.credential,
      parsedReq.stringToSign,
    );
    const badShaRes = await fetch(`${endpoint}/drive-bucket/bad-sha.bin`, {
      method: "PUT",
      headers: {
        "x-amz-content-sha256": claimedSha,
        "x-amz-date": amzDate,
        authorization: `AWS4-HMAC-SHA256 Credential=${adminKey.accessKeyId}/${dateStamp}/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${sig}`,
      },
      body: "different-actual-body",
    });
    expect(badShaRes.status).toBe(400);
    expect(await badShaRes.text()).toContain("<Code>XAmzContentSHA256Mismatch</Code>");
    expect(
      [...state.objects.values()].find((o) => o.key === "bad-sha.bin" && o.status === "ACTIVE"),
    ).toBeUndefined();
  });

  it("enforces cross-tenant, project-scoped, and RBAC authorization across Put/Get/Head/Delete/List", async () => {
    const adminClient = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);
    const memberClient = makeS3Client(endpoint, memberKey.accessKeyId, memberKey.secretAccessKey);
    const readonlyClient = makeS3Client(
      endpoint,
      readonlyKey.accessKeyId,
      readonlyKey.secretAccessKey,
    );
    const proj1Client = makeS3Client(endpoint, proj1Key.accessKeyId, proj1Key.secretAccessKey);
    const orgBClient = makeS3Client(endpoint, orgBKey.accessKeyId, orgBKey.secretAccessKey);

    await adminClient.send(
      new PutObjectCommand({
        Bucket: "proj2-bucket",
        Key: "secret.txt",
        Body: Buffer.from("proj2-secret"),
      }),
    );

    // READONLY: GetObject / HeadObject / ListObjectsV2 allowed; PutObject / DeleteObject -> 403 AccessDenied
    const roGet = await readonlyClient.send(
      new GetObjectCommand({ Bucket: "proj2-bucket", Key: "secret.txt" }),
    );
    expect((await readSdkStream(roGet.Body)).toString("utf8")).toBe("proj2-secret");
    await readonlyClient.send(new HeadObjectCommand({ Bucket: "proj2-bucket", Key: "secret.txt" }));
    await expectS3Status(
      readonlyClient.send(
        new PutObjectCommand({ Bucket: "proj2-bucket", Key: "blocked.txt", Body: "x" }),
      ),
      403,
      "AccessDenied",
    );
    await expectS3Status(
      readonlyClient.send(new DeleteObjectCommand({ Bucket: "proj2-bucket", Key: "secret.txt" })),
      403,
      "AccessDenied",
    );

    // Project-scoped key (proj1) cannot Put/Get/Head/Delete/List objects in proj2-bucket -> 403
    await expectS3Status(
      proj1Client.send(
        new PutObjectCommand({ Bucket: "proj2-bucket", Key: "x.txt", Body: "nope" }),
      ),
      403,
      "AccessDenied",
    );
    await expectS3Status(
      proj1Client.send(new GetObjectCommand({ Bucket: "proj2-bucket", Key: "secret.txt" })),
      403,
      "AccessDenied",
    );
    await expectS3Status(
      proj1Client.send(new HeadObjectCommand({ Bucket: "proj2-bucket", Key: "secret.txt" })),
      403,
    );
    await expectS3Status(
      proj1Client.send(new DeleteObjectCommand({ Bucket: "proj2-bucket", Key: "secret.txt" })),
      403,
      "AccessDenied",
    );

    // Org B cannot Put/Get/Head/Delete/List objects in Org A buckets -> 404 NoSuchBucket
    await expectS3Status(
      orgBClient.send(new PutObjectCommand({ Bucket: "proj2-bucket", Key: "x.txt", Body: "nope" })),
      404,
      "NoSuchBucket",
    );
    await expectS3Status(
      orgBClient.send(new GetObjectCommand({ Bucket: "proj2-bucket", Key: "secret.txt" })),
      404,
      "NoSuchBucket",
    );
    await expectS3Status(
      orgBClient.send(new DeleteObjectCommand({ Bucket: "proj2-bucket", Key: "secret.txt" })),
      404,
      "NoSuchBucket",
    );

    // MEMBER is allowed to PutObject & DeleteObject
    await memberClient.send(
      new PutObjectCommand({ Bucket: "proj2-bucket", Key: "member.txt", Body: "ok" }),
    );
    await memberClient.send(new DeleteObjectCommand({ Bucket: "proj2-bucket", Key: "member.txt" }));
  });

  it("supports AWS_S3, CLOUDFLARE_R2, and MINIO allocation, explicit failure policies, and manifest reads without silent migration", async () => {
    const client = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);
    const now = new Date();

    const r2ConnId = randomUUID();
    const awsConnId = randomUUID();
    const minioConnId = randomUUID();

    const r2Env = await encryptJsonCredential(
      kms,
      { accessKeyId: "R2AK1234", secretAccessKey: "R2SECRET12345678" },
      `provider-conn:${orgAId}:${r2ConnId}`,
    );
    const awsEnv = await encryptJsonCredential(
      kms,
      { accessKeyId: "AWSAK1234", secretAccessKey: "AWSSECRET12345678" },
      `provider-conn:${orgAId}:${awsConnId}`,
    );
    const minioEnv = await encryptJsonCredential(
      kms,
      { accessKeyId: "MINIOAK1234", secretAccessKey: "MINIOSECRET12345678" },
      `provider-conn:${orgAId}:${minioConnId}`,
    );

    state.connections.set(r2ConnId, {
      id: r2ConnId,
      organizationId: orgAId,
      projectId: projA1Id,
      name: "Cloudflare R2 Primary",
      providerType: "CLOUDFLARE_R2",
      status: "CONNECTED",
      publicConfig: {
        endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
        region: "auto",
        bucket: "r2-backing-bucket",
        forcePathStyle: true,
        accessKeyIdPreview: "R2AK****",
      },
      credentialsEncrypted: r2Env,
      encryptionKeyId: "k1",
      tokenExpiresAt: null,
      quotaTotalBytes: null,
      quotaUsedBytes: null,
      quotaAvailableBytes: null,
      quotaSyncedAt: null,
      quotaConfidence: "UNKNOWN",
      reservedBytes: 0n,
      rateLimitedUntil: null,
      consecutiveFailures: 0,
      lastHealthCheckAt: now,
      lastHealthStatus: "ok",
      lastErrorCode: null,
      lastErrorMessage: null,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    state.connections.set(awsConnId, {
      id: awsConnId,
      organizationId: orgAId,
      projectId: projA1Id,
      name: "AWS S3 Primary",
      providerType: "AWS_S3",
      status: "CONNECTED",
      publicConfig: {
        endpoint: "https://s3.us-east-1.amazonaws.com",
        region: "us-east-1",
        bucket: "aws-backing-bucket",
        forcePathStyle: false,
        accessKeyIdPreview: "AWSA****",
      },
      credentialsEncrypted: awsEnv,
      encryptionKeyId: "k1",
      tokenExpiresAt: null,
      quotaTotalBytes: null,
      quotaUsedBytes: null,
      quotaAvailableBytes: null,
      quotaSyncedAt: null,
      quotaConfidence: "UNKNOWN",
      reservedBytes: 0n,
      rateLimitedUntil: null,
      consecutiveFailures: 1, // slightly worse failure history than R2
      lastHealthCheckAt: now,
      lastHealthStatus: "ok",
      lastErrorCode: null,
      lastErrorMessage: null,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    state.connections.set(minioConnId, {
      id: minioConnId,
      organizationId: orgAId,
      projectId: projA1Id,
      name: "MinIO Secondary",
      providerType: "MINIO",
      status: "CONNECTED",
      publicConfig: {
        endpoint: "https://minio.local:9000",
        region: "us-east-1",
        bucket: "minio-backing-bucket",
        forcePathStyle: true,
        accessKeyIdPreview: "MINI****",
      },
      credentialsEncrypted: minioEnv,
      encryptionKeyId: "k1",
      tokenExpiresAt: null,
      quotaTotalBytes: null,
      quotaUsedBytes: null,
      quotaAvailableBytes: null,
      quotaSyncedAt: null,
      quotaConfidence: "UNKNOWN",
      reservedBytes: 0n,
      rateLimitedUntil: null,
      consecutiveFailures: 0,
      lastHealthCheckAt: now,
      lastHealthStatus: "ok",
      lastErrorCode: null,
      lastErrorMessage: null,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    const multiCloudPolicyId = randomUUID();
    const pinnedMinioPolicyId = randomUUID();
    const multiBucketId = randomUUID();

    state.policies.set(multiCloudPolicyId, {
      id: multiCloudPolicyId,
      organizationId: orgAId,
      projectId: projA1Id,
      name: "Multi-Cloud R2+AWS -> MinIO",
      description: null,
      isDefault: false,
      mode: "PREFERRED_PROVIDER_GROUP",
      allocationPolicy: "PRIORITY",
      pinnedProviderConnectionId: null,
      preferredPoolId: null,
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      allowStaleQuota: false,
      failurePolicy: "FALLBACK_TO_SECONDARY",
      roundRobinCursor: 0,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    const r2MemberId = randomUUID();
    state.policyMembers.push(
      {
        id: r2MemberId,
        organizationId: orgAId,
        storagePolicyId: multiCloudPolicyId,
        providerConnectionId: r2ConnId,
        priority: 2,
        weight: 1,
        isPreferred: true,
        status: "ACTIVE",
        lastAllocatedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: randomUUID(),
        organizationId: orgAId,
        storagePolicyId: multiCloudPolicyId,
        providerConnectionId: awsConnId,
        priority: 1,
        weight: 1,
        isPreferred: true,
        status: "ACTIVE",
        lastAllocatedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: randomUUID(),
        organizationId: orgAId,
        storagePolicyId: multiCloudPolicyId,
        providerConnectionId: minioConnId,
        priority: 1,
        weight: 1,
        isPreferred: false,
        status: "ACTIVE",
        lastAllocatedAt: null,
        createdAt: now,
        updatedAt: now,
      },
    );

    state.policies.set(pinnedMinioPolicyId, {
      id: pinnedMinioPolicyId,
      organizationId: orgAId,
      projectId: projA1Id,
      name: "Pinned MinIO",
      description: null,
      isDefault: false,
      mode: "PINNED_PROVIDER",
      allocationPolicy: "MOST_AVAILABLE",
      pinnedProviderConnectionId: minioConnId,
      preferredPoolId: null,
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      allowStaleQuota: false,
      failurePolicy: "FAIL_FAST",
      roundRobinCursor: 0,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    state.buckets.set(multiBucketId, {
      id: multiBucketId,
      organizationId: orgAId,
      projectId: projA1Id,
      name: "multicloud-phase9",
      defaultStoragePolicyId: multiCloudPolicyId,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    // 1. Health-aware selection chooses R2 (0 consecutiveFailures) over AWS (1 consecutiveFailure)
    const r2Payload = Buffer.from("phase9-r2-primary-object");
    await client.send(
      new PutObjectCommand({
        Bucket: "multicloud-phase9",
        Key: "docs/primary-r2.txt",
        Body: r2Payload,
      }),
    );

    const r2Obj = [...state.objects.values()].find(
      (o) =>
        o.bucketId === multiBucketId && o.key === "docs/primary-r2.txt" && o.status === "ACTIVE",
    )!;
    const r2Seg = [...state.segments.values()].find((s) => s.objectId === r2Obj.id && s.isCurrent)!;
    expect(r2Seg.providerConnectionId).toBe(r2ConnId);
    expect(
      s3Transport.seenProviderTypes.some(
        (entry) => entry.op === "putObject" && entry.providerType === "CLOUDFLARE_R2",
      ),
    ).toBe(true);

    // 2. Mark R2 unhealthy (ERROR) & AWS rate-limited -> FALLBACK_TO_SECONDARY routes new write to MinIO
    state.connections.get(r2ConnId)!.status = "ERROR";
    state.connections.get(awsConnId)!.rateLimitedUntil = new Date(Date.now() + 120_000);

    const minioPayload = Buffer.from("phase9-minio-fallback-object");
    await client.send(
      new PutObjectCommand({
        Bucket: "multicloud-phase9",
        Key: "docs/fallback-minio.txt",
        Body: minioPayload,
      }),
    );

    const minioObj = [...state.objects.values()].find(
      (o) =>
        o.bucketId === multiBucketId &&
        o.key === "docs/fallback-minio.txt" &&
        o.status === "ACTIVE",
    )!;
    const minioSeg = [...state.segments.values()].find(
      (s) => s.objectId === minioObj.id && s.isCurrent,
    )!;
    expect(minioSeg.providerConnectionId).toBe(minioConnId);
    expect(
      s3Transport.seenProviderTypes.some(
        (entry) => entry.op === "putObject" && entry.providerType === "MINIO",
      ),
    ).toBe(true);

    // Zero silent migration/replication: R2 object is ONLY in r2-backing-bucket, NOT in minio-backing-bucket
    expect(s3Transport.objects.has(`r2-backing-bucket/${r2Seg.remoteObjectKey!}`)).toBe(true);
    expect(s3Transport.objects.has(`minio-backing-bucket/${r2Seg.remoteObjectKey!}`)).toBe(false);

    // 3. Switch group policy to FAIL_FAST -> refuses fallback to MinIO with 503 ServiceUnavailable
    state.policies.get(multiCloudPolicyId)!.failurePolicy = "FAIL_FAST";
    await expectS3Status(
      client.send(
        new PutObjectCommand({
          Bucket: "multicloud-phase9",
          Key: "docs/blocked-fail-fast.txt",
          Body: Buffer.from("blocked"),
        }),
      ),
      503,
      "ServiceUnavailable",
    );

    // 4. Mutate bucket default policy to PINNED MINIO AND disable R2 policy member:
    //    prior R2 object still reads strictly from its ObjectSegment manifest!
    state.buckets.get(multiBucketId)!.defaultStoragePolicyId = pinnedMinioPolicyId;
    const r2MemberRow = state.policyMembers.find((m) => m.id === r2MemberId)!;
    r2MemberRow.status = "DISABLED";
    state.connections.get(r2ConnId)!.status = "DEGRADED";

    const readR2Back = await client.send(
      new GetObjectCommand({
        Bucket: "multicloud-phase9",
        Key: "docs/primary-r2.txt",
      }),
    );
    expect((await readSdkStream(readR2Back.Body)).equals(r2Payload)).toBe(true);
  });
});
