import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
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
import type { BuckItLogger } from "@buckit/logger";
import type { GoogleDriveDataTransport } from "@buckit/providers";
import { computeCompositeSha256, computeMultipartEtag } from "@buckit/s3-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createS3GatewayServer } from "./app.js";

function createSilentLogger(): BuckItLogger {
  const logger = {
    level: "silent",
    fatal: () => undefined,
    error: () => undefined,
    warn: () => undefined,
    info: () => undefined,
    debug: () => undefined,
    trace: () => undefined,
    child: () => logger,
  };
  return logger as unknown as BuckItLogger;
}

interface MultipartTestState {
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
  multipartParts: Map<string, MultipartUploadPart>;
  reservations: Map<string, StorageReservation>;
  auditEvents: AuditEvent[];
}

function createPhase8InMemoryPrisma(): { prisma: BuckItPrismaClient; state: MultipartTestState } {
  const now = new Date();
  const state: MultipartTestState = {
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

  const filterSegment = (
    s: ObjectSegment,
    where: {
      uploadOperationId?: string;
      multipartUploadPartId?: string;
      organizationId?: string;
      objectId?: string;
      isCurrent?: boolean;
      status?: string | { in: string[] };
    },
  ): boolean => {
    if (where.uploadOperationId !== undefined && s.uploadOperationId !== where.uploadOperationId) {
      return false;
    }
    if (
      where.multipartUploadPartId !== undefined &&
      s.multipartUploadPartId !== where.multipartUploadPartId
    ) {
      return false;
    }
    if (where.organizationId !== undefined && s.organizationId !== where.organizationId) {
      return false;
    }
    if (where.objectId !== undefined && s.objectId !== where.objectId) {
      return false;
    }
    if (where.isCurrent !== undefined && s.isCurrent !== where.isCurrent) {
      return false;
    }
    if (where.status !== undefined) {
      if (typeof where.status === "string") {
        if (s.status !== where.status) return false;
      } else if (!where.status.in.includes(s.status)) {
        return false;
      }
    }
    return true;
  };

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
          const updated = { ...state.poolMembers[idx]!, ...args.data };
          state.poolMembers[idx] = updated;
          return Promise.resolve(updated);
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
          organizationId_name?: { organizationId: string; name: string };
          id_organizationId?: { id: string; organizationId: string };
        };
      }) => {
        if (args.where.organizationId_name) {
          const { organizationId, name } = args.where.organizationId_name;
          return Promise.resolve(
            [...state.buckets.values()].find(
              (b) => b.organizationId === organizationId && b.name === name,
            ) ?? null,
          );
        }
        if (args.where.id_organizationId) {
          const { id, organizationId } = args.where.id_organizationId;
          const b = state.buckets.get(id);
          return Promise.resolve(b && b.organizationId === organizationId ? b : null);
        }
        return Promise.resolve(null);
      },
      delete: (args: { where: { id_organizationId: { id: string; organizationId: string } } }) => {
        const b = state.buckets.get(args.where.id_organizationId.id);
        if (b && b.organizationId === args.where.id_organizationId.organizationId) {
          state.buckets.delete(b.id);
          return Promise.resolve(b);
        }
        return Promise.reject(
          new Prisma.PrismaClientKnownRequestError("Not found", {
            code: "P2025",
            clientVersion: "7.10.1",
          }),
        );
      },
    },
    storageObject: {
      findUnique: (args: {
        where: { bucketId_key?: { bucketId: string; key: string } };
        include?: { segments?: { where?: { isCurrent?: boolean; status?: string } } };
      }) => {
        if (!args.where.bucketId_key) return Promise.resolve(null);
        const obj = [...state.objects.values()].find(
          (o) =>
            o.bucketId === args.where.bucketId_key!.bucketId &&
            o.key === args.where.bucketId_key!.key,
        );
        if (!obj) return Promise.resolve(null);
        if (args.include?.segments) {
          const segWhere = args.include.segments.where ?? {};
          const segs = [...state.segments.values()]
            .filter(
              (s) =>
                s.objectId === obj.id &&
                (segWhere.isCurrent === undefined || s.isCurrent === segWhere.isCurrent) &&
                (segWhere.status === undefined || s.status === segWhere.status),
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
      findFirst: (args: { where: { bucketId: string; organizationId: string; status?: string } }) =>
        Promise.resolve(
          [...state.objects.values()].find(
            (o) =>
              o.bucketId === args.where.bucketId &&
              o.organizationId === args.where.organizationId &&
              (args.where.status === undefined || o.status === args.where.status),
          ) ?? null,
        ),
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
      findFirst: (args: {
        where: { bucketId: string; organizationId: string; status?: { in: string[] } };
      }) =>
        Promise.resolve(
          [...state.uploads.values()].find(
            (u) =>
              u.bucketId === args.where.bucketId &&
              u.organizationId === args.where.organizationId &&
              (args.where.status === undefined || args.where.status.in.includes(u.status)),
          ) ?? null,
        ),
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
            storageReservations: [...state.reservations.values()]
              .filter((r) => r.uploadOperationId === row.id)
              .sort((a, b) => a.id.localeCompare(b.id)),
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
    multipartUploadPart: {
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: MultipartUploadPart = {
          id: randomUUID(),
          organizationId: d["organizationId"] as string,
          bucketId: d["bucketId"] as string,
          uploadOperationId: d["uploadOperationId"] as string,
          partNumber: d["partNumber"] as number,
          attemptId: d["attemptId"] as string,
          sizeBytes: (d["sizeBytes"] as bigint) ?? 0n,
          etag: (d["etag"] as string) ?? "",
          checksumSha256: (d["checksumSha256"] as string | null) ?? null,
          status: (d["status"] as MultipartUploadPart["status"]) ?? "UPLOADING",
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        state.multipartParts.set(row.id, row);
        return Promise.resolve(row);
      },
      findUnique: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        include?: { segments?: unknown };
      }) => {
        const row = state.multipartParts.get(args.where.id_organizationId.id);
        if (!row || row.organizationId !== args.where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        if (args.include?.segments) {
          return Promise.resolve({
            ...row,
            segments: [...state.segments.values()]
              .filter((s) => s.multipartUploadPartId === row.id)
              .sort((a, b) => a.segmentIndex - b.segmentIndex),
          });
        }
        return Promise.resolve(row);
      },
      findMany: (args: {
        where: {
          uploadOperationId: string;
          organizationId: string;
          partNumber?: number | { gt?: number };
          status?: string;
          id?: { not?: string };
        };
        orderBy?: { partNumber?: "asc" | "desc" };
        take?: number;
        include?: { segments?: { where?: { status?: string } } };
      }) => {
        let rows = [...state.multipartParts.values()].filter((p) => {
          if (p.uploadOperationId !== args.where.uploadOperationId) return false;
          if (p.organizationId !== args.where.organizationId) return false;
          if (args.where.status !== undefined && p.status !== args.where.status) return false;
          if (args.where.id?.not !== undefined && p.id === args.where.id.not) return false;
          if (args.where.partNumber !== undefined) {
            if (typeof args.where.partNumber === "number") {
              if (p.partNumber !== args.where.partNumber) return false;
            } else if (
              args.where.partNumber.gt !== undefined &&
              !(p.partNumber > args.where.partNumber.gt)
            ) {
              return false;
            }
          }
          return true;
        });
        rows = rows.sort((a, b) => a.partNumber - b.partNumber);
        if (args.take !== undefined) {
          rows = rows.slice(0, args.take);
        }
        if (args.include?.segments) {
          const segStatus = args.include.segments.where?.status;
          return Promise.resolve(
            rows.map((p) => ({
              ...p,
              segments: [...state.segments.values()]
                .filter(
                  (s) =>
                    s.multipartUploadPartId === p.id &&
                    (segStatus === undefined || s.status === segStatus),
                )
                .sort((a, b) => a.segmentIndex - b.segmentIndex)
                .map((s) => ({
                  ...s,
                  providerConnection: state.connections.get(s.providerConnectionId)!,
                })),
            })),
          );
        }
        return Promise.resolve(rows);
      },
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const row = state.multipartParts.get(args.where.id_organizationId.id)!;
        const updated = { ...row, ...args.data, updatedAt: new Date() };
        state.multipartParts.set(row.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: (args: {
        where: {
          id?: { in: string[] };
          uploadOperationId?: string;
          organizationId?: string;
          status?: string | { in: string[] };
        };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, p] of state.multipartParts.entries()) {
          if (args.where.id?.in && !args.where.id.in.includes(id)) continue;
          if (
            args.where.uploadOperationId !== undefined &&
            p.uploadOperationId !== args.where.uploadOperationId
          ) {
            continue;
          }
          if (
            args.where.organizationId !== undefined &&
            p.organizationId !== args.where.organizationId
          ) {
            continue;
          }
          if (args.where.status !== undefined) {
            if (typeof args.where.status === "string") {
              if (p.status !== args.where.status) continue;
            } else if (!args.where.status.in.includes(p.status)) {
              continue;
            }
          }
          state.multipartParts.set(id, { ...p, ...args.data, updatedAt: new Date() });
          count += 1;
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
        where: {
          id?: { in: string[] };
          uploadOperationId?: string;
          multipartUploadPartId?: string;
          organizationId?: string;
          objectId?: string;
          isCurrent?: boolean;
          status?: string | { in: string[] };
        };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, seg] of state.segments.entries()) {
          if (args.where.id?.in && !args.where.id.in.includes(id)) continue;
          if (!filterSegment(seg, args.where)) continue;
          state.segments.set(id, { ...seg, ...args.data, updatedAt: new Date() });
          count += 1;
        }
        return Promise.resolve({ count });
      },
      findMany: (args: {
        where: {
          uploadOperationId?: string;
          multipartUploadPartId?: string;
          organizationId?: string;
          objectId?: string;
          isCurrent?: boolean;
          status?: string | { in: string[] };
        };
        include?: { providerConnection?: boolean };
      }) => {
        const rows = [...state.segments.values()]
          .filter((s) => filterSegment(s, args.where))
          .sort((a, b) => a.segmentIndex - b.segmentIndex);
        if (args.include?.providerConnection) {
          return Promise.resolve(
            rows.map((s) => ({
              ...s,
              providerConnection: state.connections.get(s.providerConnectionId)!,
            })),
          );
        }
        return Promise.resolve(rows);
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
      findMany: (args: { where: { id: { in: string[] }; organizationId: string } }) =>
        Promise.resolve(
          [...state.reservations.values()].filter(
            (r) =>
              args.where.id.in.includes(r.id) && r.organizationId === args.where.organizationId,
          ),
        ),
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

/**
 * In-memory Drive transport for normal byte-accurate tests AND bounded O(1)-memory
 * deterministic pattern verification for multi-gigabyte streaming profiles (no whole-file RAM allocation).
 */
class HybridDriveTestTransport implements GoogleDriveDataTransport {
  readonly filesByToken = new Map<string, Map<string, Buffer>>();
  readonly syntheticFilesById = new Map<string, { sizeBytes: bigint; fillByte: number }>();
  syntheticMode = false;

  async uploadFileStream(params: {
    accessToken: string;
    name: string;
    mimeType?: string;
    stream: Readable;
    knownLength?: bigint;
    abortSignal?: AbortSignal;
  }) {
    const fileId = `gd-${randomUUID()}`;
    if (this.syntheticMode) {
      let sizeBytes = 0n;
      let fillByte: number | undefined;
      for await (const rawChunk of params.stream) {
        if (params.abortSignal?.aborted) {
          throw new Error("Aborted");
        }
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
        if (chunk.byteLength > 0) {
          if (fillByte === undefined) {
            fillByte = chunk[0]!;
          }
          sizeBytes += BigInt(chunk.byteLength);
        }
      }
      this.syntheticFilesById.set(fileId, { sizeBytes, fillByte: fillByte ?? 0 });
      return { fileId, sizeBytes };
    }

    const chunks: Buffer[] = [];
    for await (const rawChunk of params.stream) {
      if (params.abortSignal?.aborted) {
        throw new Error("Aborted");
      }
      chunks.push(Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array));
    }
    const data = Buffer.concat(chunks);
    let accountMap = this.filesByToken.get(params.accessToken);
    if (!accountMap) {
      accountMap = new Map();
      this.filesByToken.set(params.accessToken, accountMap);
    }
    accountMap.set(fileId, data);

    return {
      fileId,
      sizeBytes: BigInt(data.byteLength),
      md5Checksum: createHash("md5").update(data).digest("hex"),
    };
  }

  downloadFileStream(params: {
    accessToken: string;
    fileId: string;
    range?: { start: bigint; end: bigint };
  }) {
    const synthetic = this.syntheticFilesById.get(params.fileId);
    if (synthetic) {
      const start = params.range ? params.range.start : 0n;
      const end = params.range ? params.range.end : synthetic.sizeBytes - 1n;
      const totalToEmit = synthetic.sizeBytes === 0n ? 0n : end - start + 1n;
      const chunkTemplate = Buffer.alloc(1024 * 1024, synthetic.fillByte);
      let emitted = 0n;
      const stream = new Readable({
        read() {
          if (emitted >= totalToEmit) {
            this.push(null);
            return;
          }
          const remaining = totalToEmit - emitted;
          const len =
            remaining < BigInt(chunkTemplate.byteLength)
              ? Number(remaining)
              : chunkTemplate.byteLength;
          emitted += BigInt(len);
          this.push(
            len === chunkTemplate.byteLength ? chunkTemplate : chunkTemplate.subarray(0, len),
          );
        },
      });
      return Promise.resolve({
        stream,
        contentLength: totalToEmit,
        contentType: "application/octet-stream",
      });
    }

    const accountMap = this.filesByToken.get(params.accessToken);
    const full = accountMap?.get(params.fileId);
    if (!full) {
      return Promise.reject(new Error(`Drive file ${params.fileId} not found`));
    }
    const slice = params.range
      ? full.subarray(Number(params.range.start), Number(params.range.end) + 1)
      : full;
    return Promise.resolve({
      stream: Readable.from([slice]),
      contentLength: BigInt(slice.byteLength),
      contentType: "application/octet-stream",
    });
  }

  deleteFile(params: { accessToken: string; fileId: string }) {
    this.syntheticFilesById.delete(params.fileId);
    const accountMap = this.filesByToken.get(params.accessToken);
    accountMap?.delete(params.fileId);
    return Promise.resolve();
  }
}

function makePatternStream(
  totalBytes: bigint,
  fillByte: number,
  chunkBytes = 1024 * 1024,
): Readable {
  const template = Buffer.alloc(chunkBytes, fillByte);
  let sent = 0n;
  return new Readable({
    read() {
      if (sent >= totalBytes) {
        this.push(null);
        return;
      }
      const remaining = totalBytes - sent;
      const take =
        remaining < BigInt(template.byteLength) ? Number(remaining) : template.byteLength;
      sent += BigInt(take);
      this.push(take === template.byteLength ? template : template.subarray(0, take));
    },
  });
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

async function readSdkStream(body: unknown): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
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

describe("Phase 8 S3 multipart semantics, logical manifests, Range/If-Range & streaming scale profiles", () => {
  const { prisma, state } = createPhase8InMemoryPrisma();
  const key1 = randomBytes(32).toString("hex");
  const kms = EnvKeyManagementProvider.fromConfig(`k1:${key1}`, "k1");
  const accessKeyService = new S3AccessKeyService({ prisma, kms });
  const driveTransport = new HybridDriveTestTransport();

  // Small 64 KiB segment threshold + 64 KiB min multipart threshold on main server for fast exhaustive testing
  const DRIVE_SEG_SIZE = 64 * 1024;
  const MIN_PART_SIZE = 64 * 1024;

  const server = createS3GatewayServer({
    logger: createSilentLogger(),
    checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
    prisma,
    kms,
    region: "us-east-1",
    driveSegmentSizeBytes: DRIVE_SEG_SIZE,
    minMultipartPartSizeBytes: MIN_PART_SIZE,
    uploadConcurrency: 2,
    driveDataTransport: driveTransport,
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
  const poolId = randomUUID();
  const drivePolicyId = randomUUID();
  const driveBucketId = randomUUID();
  const orgBBucketId = randomUUID();

  let adminKey: { accessKeyId: string; secretAccessKey: string };
  let readonlyKey: { accessKeyId: string; secretAccessKey: string };
  let proj2Key: { accessKeyId: string; secretAccessKey: string };
  let orgBKey: { accessKeyId: string; secretAccessKey: string };

  beforeAll(async () => {
    const now = new Date();
    state.organizations.set(orgAId, {
      id: orgAId,
      name: "Acme Multipart",
      slug: "acme-mp",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    state.organizations.set(orgBId, {
      id: orgBId,
      name: "Globex Tenant",
      slug: "globex-mp",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    state.projects.set(projA1Id, {
      id: projA1Id,
      organizationId: orgAId,
      name: "P1",
      slug: "p1",
      description: null,
      status: "ACTIVE",
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });
    state.projects.set(projA2Id, {
      id: projA2Id,
      organizationId: orgAId,
      name: "P2",
      slug: "p2",
      description: null,
      status: "ACTIVE",
      createdById: ownerAId,
      createdAt: new Date(now.getTime() + 100),
      updatedAt: now,
    });
    state.projects.set(projB1Id, {
      id: projB1Id,
      organizationId: orgBId,
      name: "PB1",
      slug: "pb1",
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

    // 3 Drive accounts (10 TiB each so both standard & 20 GB profiles fit without exhausting mock quota)
    const connQuota = 10n * 1024n * 1024n * 1024n * 1024n;
    for (let i = 0; i < driveConnIds.length; i += 1) {
      const connId = driveConnIds[i]!;
      const env = await encryptJsonCredential(
        kms,
        {
          accessToken: `drive-tok-${i + 1}`,
          refreshToken: `drive-ref-${i + 1}`,
          scope: "drive.file",
          tokenType: "Bearer",
        },
        `provider-conn:${orgAId}:${connId}`,
      );
      state.connections.set(connId, {
        id: connId,
        organizationId: orgAId,
        projectId: null,
        name: `Drive-${i + 1}`,
        providerType: "GOOGLE_DRIVE",
        status: "CONNECTED",
        publicConfig: { googleAccountEmail: `drive${i + 1}@acme.test`, scopes: [] },
        credentialsEncrypted: env,
        encryptionKeyId: "k1",
        tokenExpiresAt: new Date(now.getTime() + 3600_000),
        quotaTotalBytes: connQuota,
        quotaUsedBytes: 0n,
        quotaAvailableBytes: connQuota,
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
      name: "Multipart Drive Pool",
      allocationPolicy: "ROUND_ROBIN",
      status: "ACTIVE",
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      roundRobinCursor: 0,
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

    state.buckets.set(driveBucketId, {
      id: driveBucketId,
      organizationId: orgAId,
      projectId: projA1Id,
      name: "mp-drive-bucket",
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
    state.buckets.set(orgBBucketId, {
      id: orgBBucketId,
      organizationId: orgBId,
      projectId: projB1Id,
      name: "orgb-bucket",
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
    const issuedReadonly = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "readonly",
      roleKey: "READONLY",
    });
    readonlyKey = {
      accessKeyId: issuedReadonly.accessKey.accessKeyId,
      secretAccessKey: issuedReadonly.secretAccessKey,
    };
    const issuedProj2 = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "proj2",
      projectId: projA2Id,
      roleKey: "ADMIN",
    });
    proj2Key = {
      accessKeyId: issuedProj2.accessKey.accessKeyId,
      secretAccessKey: issuedProj2.secretAccessKey,
    };
    const issuedOrgB = await accessKeyService.createAccessKey(actorB, orgBId, {
      name: "orgb",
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

  it("assembles multi-account internally-segmented parts with duplicate replacement, composite ETag, composite checksum & ListParts pagination", async () => {
    const client = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);

    // Part sizes exceed DRIVE_SEG_SIZE (64 KiB) so parts themselves are internally segmented!
    const p1 = randomBytes(150 * 1024); // 3 internal Drive segments (64 + 64 + 22 KiB)
    const p2Old = randomBytes(90 * 1024); // Will be replaced
    const p2New = randomBytes(140 * 1024); // Replacement for part 2 (3 internal segments)
    const p3 = randomBytes(70 * 1024); // 2 internal Drive segments
    const p4 = randomBytes(15 * 1024); // Final trailing part (< MIN_PART_SIZE, valid for last part!)

    const createOut = await client.send(
      new CreateMultipartUploadCommand({
        Bucket: "mp-drive-bucket",
        Key: "movies/feature.bin",
        ContentType: "application/octet-stream",
        Metadata: { pipeline: "phase8" },
      }),
    );
    const uploadId = createOut.UploadId!;
    expect(uploadId).toBeTruthy();

    const u1 = await client.send(
      new UploadPartCommand({
        Bucket: "mp-drive-bucket",
        Key: "movies/feature.bin",
        UploadId: uploadId,
        PartNumber: 1,
        Body: p1,
      }),
    );
    const u2Old = await client.send(
      new UploadPartCommand({
        Bucket: "mp-drive-bucket",
        Key: "movies/feature.bin",
        UploadId: uploadId,
        PartNumber: 2,
        Body: p2Old,
      }),
    );
    const u2New = await client.send(
      new UploadPartCommand({
        Bucket: "mp-drive-bucket",
        Key: "movies/feature.bin",
        UploadId: uploadId,
        PartNumber: 2,
        Body: p2New,
      }),
    );
    const u3 = await client.send(
      new UploadPartCommand({
        Bucket: "mp-drive-bucket",
        Key: "movies/feature.bin",
        UploadId: uploadId,
        PartNumber: 3,
        Body: p3,
      }),
    );
    const u4 = await client.send(
      new UploadPartCommand({
        Bucket: "mp-drive-bucket",
        Key: "movies/feature.bin",
        UploadId: uploadId,
        PartNumber: 4,
        Body: p4,
      }),
    );

    // Superseded p2Old remote Drive files must have been cleaned up and segments marked SUPERSEDED
    const oldPartRow = [...state.multipartParts.values()].find(
      (p) => p.uploadOperationId === uploadId && p.partNumber === 2 && p.status === "SUPERSEDED",
    )!;
    const oldPartSegs = [...state.segments.values()].filter(
      (s) => s.multipartUploadPartId === oldPartRow.id,
    );
    expect(oldPartSegs.length).toBeGreaterThanOrEqual(2);
    for (const seg of oldPartSegs) {
      expect(seg.status).toBe("SUPERSEDED");
      for (const accountMap of driveTransport.filesByToken.values()) {
        expect(accountMap.has(seg.remoteFileId!)).toBe(false);
      }
    }

    // ListParts pagination (2 parts per page -> Page 1: [1, 2], Page 2: [3, 4])
    const lp1 = await client.send(
      new ListPartsCommand({
        Bucket: "mp-drive-bucket",
        Key: "movies/feature.bin",
        UploadId: uploadId,
        MaxParts: 2,
      }),
    );
    expect(lp1.IsTruncated).toBe(true);
    expect(lp1.NextPartNumberMarker).toBe("2");
    expect(lp1.Parts?.map((p) => p.PartNumber)).toEqual([1, 2]);
    expect(lp1.Parts?.[1]?.Size).toBe(p2New.byteLength);
    expect(lp1.Parts?.[1]?.ETag).toBe(u2New.ETag);

    const lp2 = await client.send(
      new ListPartsCommand({
        Bucket: "mp-drive-bucket",
        Key: "movies/feature.bin",
        UploadId: uploadId,
        MaxParts: 2,
        PartNumberMarker: lp1.NextPartNumberMarker,
      }),
    );
    expect(lp2.IsTruncated).toBe(false);
    expect(lp2.Parts?.map((p) => p.PartNumber)).toEqual([3, 4]);

    // Attempting completion with stale u2Old ETag fails with 400 InvalidPart without aborting upload
    await expectS3Status(
      client.send(
        new CompleteMultipartUploadCommand({
          Bucket: "mp-drive-bucket",
          Key: "movies/feature.bin",
          UploadId: uploadId,
          MultipartUpload: {
            Parts: [
              { PartNumber: 1, ETag: u1.ETag! },
              { PartNumber: 2, ETag: u2Old.ETag! },
              { PartNumber: 3, ETag: u3.ETag! },
              { PartNumber: 4, ETag: u4.ETag! },
            ],
          },
        }),
      ),
      400,
      "InvalidPart",
    );

    // Complete with winning parts
    const completeOut = await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: "mp-drive-bucket",
        Key: "movies/feature.bin",
        UploadId: uploadId,
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: u1.ETag! },
            { PartNumber: 2, ETag: u2New.ETag! },
            { PartNumber: 3, ETag: u3.ETag! },
            { PartNumber: 4, ETag: u4.ETag! },
          ],
        },
      }),
    );

    const fullExpected = Buffer.concat([p1, p2New, p3, p4]);
    const simpleFullMd5 = createHash("md5").update(fullExpected).digest("hex");
    const expectedMpEtag = computeMultipartEtag([u1.ETag!, u2New.ETag!, u3.ETag!, u4.ETag!]);
    const expectedCompSha = computeCompositeSha256([
      createHash("sha256").update(p1).digest("hex"),
      createHash("sha256").update(p2New).digest("hex"),
      createHash("sha256").update(p3).digest("hex"),
      createHash("sha256").update(p4).digest("hex"),
    ]);

    expect(completeOut.ETag).toBe(`"${expectedMpEtag}"`);
    expect(completeOut.ETag).not.toBe(`"${simpleFullMd5}"`);
    expect(completeOut.ETag).toMatch(/^"[0-9a-f]{32}-4"$/);

    // Verify logical manifest flattened contiguous global offsets & multi-account spread
    const objRow = [...state.objects.values()].find(
      (o) =>
        o.bucketId === driveBucketId && o.key === "movies/feature.bin" && o.status === "ACTIVE",
    )!;
    expect(objRow.sizeBytes).toBe(BigInt(fullExpected.byteLength));
    expect(objRow.etag).toBe(expectedMpEtag);
    expect(objRow.checksumSha256).toBe(expectedCompSha);

    const committedSegs = [...state.segments.values()]
      .filter((s) => s.objectId === objRow.id && s.isCurrent && s.status === "COMMITTED")
      .sort((a, b) => a.segmentIndex - b.segmentIndex);
    // 3 + 3 + 2 + 1 = 9 segments across all 3 Drive accounts!
    expect(committedSegs).toHaveLength(9);
    expect(new Set(committedSegs.map((s) => s.providerConnectionId)).size).toBe(3);

    let cursor = 0n;
    for (let i = 0; i < committedSegs.length; i += 1) {
      expect(committedSegs[i]!.segmentIndex).toBe(i);
      expect(committedSegs[i]!.byteOffset).toBe(cursor);
      cursor += committedSegs[i]!.sizeBytes;
    }
    expect(cursor).toBe(BigInt(fullExpected.byteLength));
    for (const cid of driveConnIds) {
      expect(state.connections.get(cid)!.reservedBytes).toBe(0n);
    }

    // ListParts after completion -> 404 NoSuchUpload
    await expectS3Status(
      client.send(
        new ListPartsCommand({
          Bucket: "mp-drive-bucket",
          Key: "movies/feature.bin",
          UploadId: uploadId,
        }),
      ),
      404,
      "NoSuchUpload",
    );

    // Full GetObject reconstruction & HeadObject
    const headOut = await client.send(
      new HeadObjectCommand({ Bucket: "mp-drive-bucket", Key: "movies/feature.bin" }),
    );
    expect(headOut.ContentLength).toBe(fullExpected.byteLength);
    expect(headOut.ETag).toBe(`"${expectedMpEtag}"`);

    const getOut = await client.send(
      new GetObjectCommand({ Bucket: "mp-drive-bucket", Key: "movies/feature.bin" }),
    );
    const downloaded = await readSdkStream(getOut.Body);
    expect(downloaded.equals(fullExpected)).toBe(true);
  });

  it("enforces HTTP Range & If-Range across multi-part and segment boundaries with exact 206/200/416 semantics", async () => {
    const client = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);

    // Fetch existing object from prior test ("movies/feature.bin") or create fresh deterministic multipart object
    const p1 = Buffer.alloc(100 * 1024, 0x11); // 64 KiB + 36 KiB
    const p2 = Buffer.alloc(100 * 1024, 0x22); // 64 KiB + 36 KiB
    const full = Buffer.concat([p1, p2]); // 200 KiB across 4 Drive segments (0..64K, 64K..100K, 100K..164K, 164K..200K)

    const { UploadId } = await client.send(
      new CreateMultipartUploadCommand({ Bucket: "mp-drive-bucket", Key: "range/cross.bin" }),
    );
    const u1 = await client.send(
      new UploadPartCommand({
        Bucket: "mp-drive-bucket",
        Key: "range/cross.bin",
        UploadId,
        PartNumber: 1,
        Body: p1,
      }),
    );
    const u2 = await client.send(
      new UploadPartCommand({
        Bucket: "mp-drive-bucket",
        Key: "range/cross.bin",
        UploadId,
        PartNumber: 2,
        Body: p2,
      }),
    );
    const comp = await client.send(
      new CompleteMultipartUploadCommand({
        Bucket: "mp-drive-bucket",
        Key: "range/cross.bin",
        UploadId,
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: u1.ETag! },
            { PartNumber: 2, ETag: u2.ETag! },
          ],
        },
      }),
    );

    const objRow = [...state.objects.values()].find(
      (o) => o.bucketId === driveBucketId && o.key === "range/cross.bin" && o.status === "ACTIVE",
    )!;
    const etag = comp.ETag!;

    // 1. Cross-segment + cross-part Range: spans seg0 -> seg1 -> seg2 (offset 60 KiB .. 110 KiB)
    const start = 60 * 1024;
    const end = 110 * 1024 - 1;
    const expectedSlice = full.subarray(start, end + 1);

    const rangeClient = new S3Client({
      endpoint,
      region: "us-east-1",
      forcePathStyle: true,
      credentials: { accessKeyId: adminKey.accessKeyId, secretAccessKey: adminKey.secretAccessKey },
      maxAttempts: 1,
    });

    // Helper using signed AWS SDK middleware via raw fetch is complex; inject Range + If-Range via S3Client middleware!
    rangeClient.middlewareStack.add(
      (next) => async (args) => {
        const req = args.request as { headers: Record<string, string> };
        const extra = extraHeadersHolder.current;
        for (const [k, v] of Object.entries(extra)) {
          req.headers[k] = v;
        }
        return next(args);
      },
      { step: "build", name: "injectConditionalHeaders" },
    );
    const extraHeadersHolder: { current: Record<string, string> } = { current: {} };

    // A) Matching If-Range ETag + Range -> 206 Partial Content with exact Content-Range & Content-Length
    extraHeadersHolder.current = { range: `bytes=${start}-${end}`, "if-range": etag };
    const r206 = await rangeClient.send(
      new GetObjectCommand({ Bucket: "mp-drive-bucket", Key: "range/cross.bin" }),
    );
    expect(r206.$metadata.httpStatusCode).toBe(206);
    expect(r206.ContentRange).toBe(`bytes ${start}-${end}/${full.byteLength}`);
    expect(r206.ContentLength).toBe(expectedSlice.byteLength);
    expect((await readSdkStream(r206.Body)).equals(expectedSlice)).toBe(true);

    // B) Non-matching If-Range ETag -> 200 OK full object (Range ignored!)
    extraHeadersHolder.current = { range: `bytes=${start}-${end}`, "if-range": '"deadbeef-99"' };
    const rFallbackEtag = await rangeClient.send(
      new GetObjectCommand({ Bucket: "mp-drive-bucket", Key: "range/cross.bin" }),
    );
    expect(rFallbackEtag.$metadata.httpStatusCode).toBe(200);
    expect(rFallbackEtag.ContentRange).toBeUndefined();
    expect(rFallbackEtag.ContentLength).toBe(full.byteLength);
    expect((await readSdkStream(rFallbackEtag.Body)).equals(full)).toBe(true);

    // C) Weak If-Range ETag W/"..." -> 200 OK full object per RFC 9110
    extraHeadersHolder.current = { range: `bytes=${start}-${end}`, "if-range": `W/${etag}` };
    const rWeak = await rangeClient.send(
      new GetObjectCommand({ Bucket: "mp-drive-bucket", Key: "range/cross.bin" }),
    );
    expect(rWeak.$metadata.httpStatusCode).toBe(200);
    expect((await readSdkStream(rWeak.Body)).equals(full)).toBe(true);

    // D) Matching If-Range HTTP-date (>= obj.updatedAt) -> 206 Partial Content
    const futureDate = new Date(objRow.updatedAt.getTime() + 5000).toUTCString();
    extraHeadersHolder.current = { range: `bytes=${start}-${end}`, "if-range": futureDate };
    const rDate206 = await rangeClient.send(
      new GetObjectCommand({ Bucket: "mp-drive-bucket", Key: "range/cross.bin" }),
    );
    expect(rDate206.$metadata.httpStatusCode).toBe(206);
    expect((await readSdkStream(rDate206.Body)).equals(expectedSlice)).toBe(true);

    // E) Stale If-Range HTTP-date (< obj.updatedAt) -> 200 OK full object
    const pastDate = new Date(objRow.updatedAt.getTime() - 5000).toUTCString();
    extraHeadersHolder.current = { range: `bytes=${start}-${end}`, "if-range": pastDate };
    const rDate200 = await rangeClient.send(
      new GetObjectCommand({ Bucket: "mp-drive-bucket", Key: "range/cross.bin" }),
    );
    expect(rDate200.$metadata.httpStatusCode).toBe(200);
    expect((await readSdkStream(rDate200.Body)).equals(full)).toBe(true);

    // F) Out-of-bounds Range -> 416 InvalidRange
    extraHeadersHolder.current = { range: `bytes=${full.byteLength}-${full.byteLength + 10}` };
    await expectS3Status(
      rangeClient.send(new GetObjectCommand({ Bucket: "mp-drive-bucket", Key: "range/cross.bin" })),
      416,
      "InvalidRange",
    );
  });

  it("validates part numbers, ascending order, minimum part size (5 MiB default), checksums, abort cleanup & cross-tenant authz", async () => {
    const client = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);
    const readonlyClient = makeS3Client(
      endpoint,
      readonlyKey.accessKeyId,
      readonlyKey.secretAccessKey,
    );
    const proj2Client = makeS3Client(endpoint, proj2Key.accessKeyId, proj2Key.secretAccessKey);
    const orgBClient = makeS3Client(endpoint, orgBKey.accessKeyId, orgBKey.secretAccessKey);

    // Cross-tenant & RBAC authorization checks
    await expectS3Status(
      readonlyClient.send(
        new CreateMultipartUploadCommand({ Bucket: "mp-drive-bucket", Key: "authz.bin" }),
      ),
      403,
      "AccessDenied",
    );
    await expectS3Status(
      proj2Client.send(
        new CreateMultipartUploadCommand({ Bucket: "mp-drive-bucket", Key: "authz.bin" }),
      ),
      403,
      "AccessDenied",
    );
    await expectS3Status(
      orgBClient.send(
        new CreateMultipartUploadCommand({ Bucket: "mp-drive-bucket", Key: "authz.bin" }),
      ),
      404,
      "NoSuchBucket",
    );

    const { UploadId } = await client.send(
      new CreateMultipartUploadCommand({ Bucket: "mp-drive-bucket", Key: "validate/rules.bin" }),
    );

    // Bad Content-MD5 -> 400 InvalidDigest & attempt cleaned up cleanly
    await expectS3Status(
      client.send(
        new UploadPartCommand({
          Bucket: "mp-drive-bucket",
          Key: "validate/rules.bin",
          UploadId,
          PartNumber: 1,
          Body: Buffer.from("abc"),
          ContentMD5: Buffer.alloc(16, 0).toString("base64"),
        }),
      ),
      400,
      "InvalidDigest",
    );

    // Upload part 1 & part 2 validly (< MIN_PART_SIZE = 64 KiB)
    const p1 = randomBytes(70 * 1024); // >= 64 KiB
    const p2 = randomBytes(10 * 1024); // < 64 KiB (only valid if last!)
    const p3 = randomBytes(8 * 1024);
    const u1 = await client.send(
      new UploadPartCommand({
        Bucket: "mp-drive-bucket",
        Key: "validate/rules.bin",
        UploadId,
        PartNumber: 1,
        Body: p1,
      }),
    );
    const u2 = await client.send(
      new UploadPartCommand({
        Bucket: "mp-drive-bucket",
        Key: "validate/rules.bin",
        UploadId,
        PartNumber: 2,
        Body: p2,
      }),
    );
    const u3 = await client.send(
      new UploadPartCommand({
        Bucket: "mp-drive-bucket",
        Key: "validate/rules.bin",
        UploadId,
        PartNumber: 3,
        Body: p3,
      }),
    );

    // Non-ascending order -> 400 InvalidPartOrder
    await expectS3Status(
      client.send(
        new CompleteMultipartUploadCommand({
          Bucket: "mp-drive-bucket",
          Key: "validate/rules.bin",
          UploadId,
          MultipartUpload: {
            Parts: [
              { PartNumber: 2, ETag: u2.ETag! },
              { PartNumber: 1, ETag: u1.ETag! },
            ],
          },
        }),
      ),
      400,
      "InvalidPartOrder",
    );

    // Non-trailing part 2 < MIN_PART_SIZE -> 400 EntityTooSmall
    await expectS3Status(
      client.send(
        new CompleteMultipartUploadCommand({
          Bucket: "mp-drive-bucket",
          Key: "validate/rules.bin",
          UploadId,
          MultipartUpload: {
            Parts: [
              { PartNumber: 1, ETag: u1.ETag! },
              { PartNumber: 2, ETag: u2.ETag! },
              { PartNumber: 3, ETag: u3.ETag! },
            ],
          },
        }),
      ),
      400,
      "EntityTooSmall",
    );

    // Abort cleans up all parts' Drive files and releases all reservations
    await client.send(
      new AbortMultipartUploadCommand({
        Bucket: "mp-drive-bucket",
        Key: "validate/rules.bin",
        UploadId,
      }),
    );
    for (const cid of driveConnIds) {
      expect(state.connections.get(cid)!.reservedBytes).toBe(0n);
    }
    expect(state.uploads.get(UploadId!)!.status).toBe("ABORTED");
    await expectS3Status(
      client.send(
        new AbortMultipartUploadCommand({
          Bucket: "mp-drive-bucket",
          Key: "validate/rules.bin",
          UploadId,
        }),
      ),
      404,
      "NoSuchUpload",
    );

    // Real 5 MiB minimum part size rule enforcement (default production setting)
    const strictServer = createS3GatewayServer({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      region: "us-east-1",
      driveDataTransport: driveTransport,
    });
    await new Promise<void>((resolve) => strictServer.listen(0, "127.0.0.1", resolve));
    const strictPort = (strictServer.address() as AddressInfo).port;
    const strictClient = makeS3Client(
      `http://127.0.0.1:${strictPort}`,
      adminKey.accessKeyId,
      adminKey.secretAccessKey,
    );

    try {
      const sInit = await strictClient.send(
        new CreateMultipartUploadCommand({ Bucket: "mp-drive-bucket", Key: "strict-5mb.bin" }),
      );
      const su1 = await strictClient.send(
        new UploadPartCommand({
          Bucket: "mp-drive-bucket",
          Key: "strict-5mb.bin",
          UploadId: sInit.UploadId,
          PartNumber: 1,
          Body: Buffer.alloc(1024, 1),
        }),
      );
      const su2 = await strictClient.send(
        new UploadPartCommand({
          Bucket: "mp-drive-bucket",
          Key: "strict-5mb.bin",
          UploadId: sInit.UploadId,
          PartNumber: 2,
          Body: Buffer.alloc(1024, 2),
        }),
      );
      await expectS3Status(
        strictClient.send(
          new CompleteMultipartUploadCommand({
            Bucket: "mp-drive-bucket",
            Key: "strict-5mb.bin",
            UploadId: sInit.UploadId,
            MultipartUpload: {
              Parts: [
                { PartNumber: 1, ETag: su1.ETag! },
                { PartNumber: 2, ETag: su2.ETag! },
              ],
            },
          }),
        ),
        400,
        "EntityTooSmall",
      );

      // Single 1 KiB trailing part succeeds & commits cleanly (trailing part exempt from 5 MiB min)
      await strictClient.send(
        new CompleteMultipartUploadCommand({
          Bucket: "mp-drive-bucket",
          Key: "strict-5mb.bin",
          UploadId: sInit.UploadId,
          MultipartUpload: {
            Parts: [{ PartNumber: 1, ETag: su1.ETag! }],
          },
        }),
      );
      await strictClient.send(
        new DeleteObjectCommand({ Bucket: "mp-drive-bucket", Key: "strict-5mb.bin" }),
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        strictServer.close((err) => (err ? reject(err) : resolve())),
      );
    }

    // Empty bucket with aborted multipart upload can be deleted
    const emptyBucketId = randomUUID();
    state.buckets.set(emptyBucketId, {
      id: emptyBucketId,
      organizationId: orgAId,
      projectId: projA1Id,
      name: "abort-cleanup-bucket",
      defaultStoragePolicyId: drivePolicyId,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: ownerAId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const emptyUp = await client.send(
      new CreateMultipartUploadCommand({ Bucket: "abort-cleanup-bucket", Key: "temp.bin" }),
    );
    await client.send(
      new AbortMultipartUploadCommand({
        Bucket: "abort-cleanup-bucket",
        Key: "temp.bin",
        UploadId: emptyUp.UploadId,
      }),
    );
    await client.send(new DeleteBucketCommand({ Bucket: "abort-cleanup-bucket" }));
  });

  it("uploads and downloads a large 64 MiB synthetic multipart object in O(1) bounded memory", async () => {
    const synthTransport = new HybridDriveTestTransport();
    synthTransport.syntheticMode = true;
    const largeServer = createS3GatewayServer({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      region: "us-east-1",
      driveSegmentSizeBytes: 4 * 1024 * 1024, // 4 MiB segments -> 16 segments across 4 x 16 MiB parts
      minMultipartPartSizeBytes: 5 * 1024 * 1024,
      uploadConcurrency: 2,
      driveDataTransport: synthTransport,
    });
    await new Promise<void>((resolve) => largeServer.listen(0, "127.0.0.1", resolve));
    const port = (largeServer.address() as AddressInfo).port;
    const client = makeS3Client(
      `http://127.0.0.1:${port}`,
      adminKey.accessKeyId,
      adminKey.secretAccessKey,
      {
        requestChecksumCalculation: "WHEN_REQUIRED",
      },
    );

    try {
      const partBytes = 16n * 1024n * 1024n; // 16 MiB per part x 4 = 64 MiB
      const partCount = 4;
      const totalBytes = partBytes * BigInt(partCount);
      const heapBefore = process.memoryUsage().heapUsed;
      let peakHeapDelta = 0;

      const { UploadId } = await client.send(
        new CreateMultipartUploadCommand({ Bucket: "mp-drive-bucket", Key: "synthetic/64mb.bin" }),
      );

      const uploadedParts: Array<{ PartNumber: number; ETag: string }> = [];
      for (let p = 1; p <= partCount; p += 1) {
        const res = await client.send(
          new UploadPartCommand({
            Bucket: "mp-drive-bucket",
            Key: "synthetic/64mb.bin",
            UploadId,
            PartNumber: p,
            ContentLength: Number(partBytes),
            Body: makePatternStream(partBytes, p * 37, 256 * 1024),
          }),
        );
        uploadedParts.push({ PartNumber: p, ETag: res.ETag! });
        peakHeapDelta = Math.max(peakHeapDelta, process.memoryUsage().heapUsed - heapBefore);
      }

      const comp = await client.send(
        new CompleteMultipartUploadCommand({
          Bucket: "mp-drive-bucket",
          Key: "synthetic/64mb.bin",
          UploadId,
          MultipartUpload: { Parts: uploadedParts },
        }),
      );
      expect(comp.ETag).toMatch(/^"[0-9a-f]{32}-4"$/);

      // Stream full 64 MiB back & verify every part's fill pattern without buffering whole object
      const getOut = await client.send(
        new GetObjectCommand({ Bucket: "mp-drive-bucket", Key: "synthetic/64mb.bin" }),
      );
      expect(BigInt(getOut.ContentLength!)).toBe(totalBytes);

      let seen = 0n;
      for await (const rawChunk of getOut.Body as AsyncIterable<Uint8Array>) {
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (buf.byteLength > 0) {
          const partIdx = Number(seen / partBytes) + 1;
          expect(buf[0]).toBe((partIdx * 37) & 0xff);
          seen += BigInt(buf.byteLength);
        }
        peakHeapDelta = Math.max(peakHeapDelta, process.memoryUsage().heapUsed - heapBefore);
      }
      expect(seen).toBe(totalBytes);
      // Bounded O(1) heap growth well below full 64 MiB object size
      expect(peakHeapDelta).toBeLessThan(48 * 1024 * 1024);

      await client.send(
        new DeleteObjectCommand({ Bucket: "mp-drive-bucket", Key: "synthetic/64mb.bin" }),
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        largeServer.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  const run20Gb = process.env["BUCKIT_RUN_20GB_TEST"] === "1";
  it.skipIf(!run20Gb)(
    "20 GB streaming test profile: uploads, completes, Range-reads across 10 GiB boundary & downloads 20 GiB in O(1) memory",
    async () => {
      const synthTransport = new HybridDriveTestTransport();
      synthTransport.syntheticMode = true;
      const scaleServer = createS3GatewayServer({
        logger: createSilentLogger(),
        checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
        prisma,
        kms,
        region: "us-east-1",
        driveSegmentSizeBytes: 512 * 1024 * 1024, // 512 MiB segments -> 40 Drive segments total
        minMultipartPartSizeBytes: 5 * 1024 * 1024,
        uploadConcurrency: 2,
        driveDataTransport: synthTransport,
      });
      await new Promise<void>((resolve) => scaleServer.listen(0, "127.0.0.1", resolve));
      const port = (scaleServer.address() as AddressInfo).port;
      const client = makeS3Client(
        `http://127.0.0.1:${port}`,
        adminKey.accessKeyId,
        adminKey.secretAccessKey,
        { requestChecksumCalculation: "WHEN_REQUIRED" },
      );

      // Also enable range injection for the > 10 GiB cross-part Range verification
      let injectedRange: string | undefined;
      client.middlewareStack.add(
        (next) => async (args) => {
          if (injectedRange) {
            (args.request as { headers: Record<string, string> }).headers["range"] = injectedRange;
          }
          return next(args);
        },
        { step: "build", name: "inject20GbRange" },
      );

      try {
        const partBytes = 5n * 1024n * 1024n * 1024n; // 5 GiB per part x 4 = 20 GiB (21,474,836,480 bytes)
        const partCount = 4;
        const totalBytes = partBytes * BigInt(partCount);
        const heapBefore = process.memoryUsage().heapUsed;
        let peakHeapDelta = 0;

        const { UploadId } = await client.send(
          new CreateMultipartUploadCommand({ Bucket: "mp-drive-bucket", Key: "scale/20gb.bin" }),
        );

        const uploadedParts: Array<{ PartNumber: number; ETag: string }> = [];
        for (let p = 1; p <= partCount; p += 1) {
          const res = await client.send(
            new UploadPartCommand({
              Bucket: "mp-drive-bucket",
              Key: "scale/20gb.bin",
              UploadId,
              PartNumber: p,
              ContentLength: Number(partBytes),
              Body: makePatternStream(partBytes, p * 37, 1024 * 1024),
            }),
          );
          uploadedParts.push({ PartNumber: p, ETag: res.ETag! });
          peakHeapDelta = Math.max(peakHeapDelta, process.memoryUsage().heapUsed - heapBefore);
        }

        const comp = await client.send(
          new CompleteMultipartUploadCommand({
            Bucket: "mp-drive-bucket",
            Key: "scale/20gb.bin",
            UploadId,
            MultipartUpload: { Parts: uploadedParts },
          }),
        );
        expect(comp.ETag).toMatch(/^"[0-9a-f]{32}-4"$/);

        const headOut = await client.send(
          new HeadObjectCommand({ Bucket: "mp-drive-bucket", Key: "scale/20gb.bin" }),
        );
        expect(headOut.ContentLength).toBe(Number(totalBytes));

        // Cross-part / cross-segment 64-bit Range check straddling 10 GiB boundary (Part 2 -> Part 3)
        const boundary10GiB = partBytes * 2n; // 10,737,418,240
        const rStart = boundary10GiB - 1024n;
        const rEnd = boundary10GiB + 1023n;
        injectedRange = `bytes=${rStart.toString()}-${rEnd.toString()}`;
        const rangeOut = await client.send(
          new GetObjectCommand({ Bucket: "mp-drive-bucket", Key: "scale/20gb.bin" }),
        );
        expect(rangeOut.$metadata.httpStatusCode).toBe(206);
        expect(rangeOut.ContentRange).toBe(
          `bytes ${rStart.toString()}-${rEnd.toString()}/${totalBytes.toString()}`,
        );
        const rangeBuf = await readSdkStream(rangeOut.Body);
        expect(rangeBuf.byteLength).toBe(2048);
        expect(rangeBuf[0]).toBe((2 * 37) & 0xff);
        expect(rangeBuf[1023]).toBe((2 * 37) & 0xff);
        expect(rangeBuf[1024]).toBe((3 * 37) & 0xff);
        expect(rangeBuf[2047]).toBe((3 * 37) & 0xff);
        injectedRange = undefined;

        // Full 20 GiB streaming download verification in O(1) memory
        const fullOut = await client.send(
          new GetObjectCommand({ Bucket: "mp-drive-bucket", Key: "scale/20gb.bin" }),
        );
        expect(BigInt(fullOut.ContentLength!)).toBe(totalBytes);

        let seen = 0n;
        for await (const rawChunk of fullOut.Body as AsyncIterable<Uint8Array>) {
          const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
          if (buf.byteLength > 0) {
            const partIdx = Number(seen / partBytes) + 1;
            expect(buf[0]).toBe((partIdx * 37) & 0xff);
            seen += BigInt(buf.byteLength);
          }
          peakHeapDelta = Math.max(peakHeapDelta, process.memoryUsage().heapUsed - heapBefore);
        }
        expect(seen).toBe(totalBytes);
        expect(peakHeapDelta).toBeLessThan(128 * 1024 * 1024);

        await client.send(
          new DeleteObjectCommand({ Bucket: "mp-drive-bucket", Key: "scale/20gb.bin" }),
        );
      } finally {
        await new Promise<void>((resolve, reject) =>
          scaleServer.close((err) => (err ? reject(err) : resolve())),
        );
      }
    },
    600_000,
  );
});
