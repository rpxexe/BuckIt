import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Readable, Writable } from "node:stream";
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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createS3GatewayServer } from "./app.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "s3-gateway-boto3-it", level: "silent", destination });
}

function normalizeNullableJsonUpdate(value: unknown): Prisma.JsonValue | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "object" && value === Prisma.DbNull) return null;
  return value;
}

function createCompatInMemoryPrisma(): BuckItPrismaClient {
  const now = new Date();
  const organizations = new Map<string, Organization>();
  const projects = new Map<string, Project>();
  const roles = new Map<RoleKey, Role>();
  const memberships: Membership[] = [];
  const s3AccessKeys = new Map<string, S3AccessKey>();
  const connections = new Map<string, StorageProviderConnection>();
  const pools = new Map<string, StoragePool>();
  const poolMembers: StoragePoolMember[] = [];
  const policies = new Map<string, StoragePolicy>();
  const policyMembers: StoragePolicyMember[] = [];
  const buckets = new Map<string, Bucket>();
  const objects = new Map<string, StorageObject>();
  const objectVersions = new Map<string, ObjectVersion>();
  const segments = new Map<string, ObjectSegment>();
  const uploads = new Map<string, UploadOperation>();
  const multipartParts = new Map<string, MultipartUploadPart>();
  const reservations = new Map<string, StorageReservation>();
  const auditEvents: AuditEvent[] = [];

  for (const def of SYSTEM_ROLES) {
    roles.set(def.key, {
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

  const db = {
    $transaction: <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
    $executeRaw: () => Promise.resolve(1),
    membership: {
      findFirst: (args: { where: { organizationId: string; userId: string; status?: string } }) => {
        const m = memberships.find(
          (e) =>
            e.organizationId === args.where.organizationId &&
            e.userId === args.where.userId &&
            (args.where.status === undefined || e.status === args.where.status),
        );
        if (!m) return Promise.resolve(null);
        return Promise.resolve({
          ...m,
          organization: organizations.get(args.where.organizationId)!,
          role: [...roles.values()].find((r) => r.id === m.roleId)!,
        });
      },
    },
    project: {
      findUnique: (args: { where: { id_organizationId?: { id: string; organizationId: string } } }) => {
        const idOrg = args.where.id_organizationId;
        if (!idOrg) return Promise.resolve(null);
        const p = projects.get(idOrg.id);
        return Promise.resolve(p && p.organizationId === idOrg.organizationId ? p : null);
      },
      findFirst: (args: { where: { organizationId: string; status?: string } }) =>
        Promise.resolve(
          [...projects.values()].find(
            (p) =>
              p.organizationId === args.where.organizationId &&
              (args.where.status === undefined || p.status === args.where.status),
          ) ?? null,
        ),
    },
    s3AccessKey: {
      findUnique: (args: { where: { accessKeyId?: string } }) => {
        const row = args.where.accessKeyId
          ? [...s3AccessKeys.values()].find((k) => k.accessKeyId === args.where.accessKeyId)
          : undefined;
        if (!row) return Promise.resolve(null);
        const org = organizations.get(row.organizationId)!;
        const proj = row.projectId ? (projects.get(row.projectId) ?? null) : null;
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
          createdAt: now,
          updatedAt: now,
        };
        s3AccessKeys.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: { where: { id?: string }; data: Record<string, unknown> }) => {
        const row = args.where.id ? s3AccessKeys.get(args.where.id) : undefined;
        if (!row) return Promise.resolve(null);
        const updated = { ...row, ...args.data, updatedAt: new Date() };
        s3AccessKeys.set(row.id, updated);
        return Promise.resolve(updated);
      },
    },
    storageProviderConnection: {
      findUnique: (args: { where: { id_organizationId?: { id: string; organizationId: string } } }) => {
        const idOrg = args.where.id_organizationId;
        if (!idOrg) return Promise.resolve(null);
        const c = connections.get(idOrg.id);
        return Promise.resolve(c && c.organizationId === idOrg.organizationId ? c : null);
      },
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const c = connections.get(args.where.id_organizationId.id)!;
        const updated = { ...c, ...args.data, updatedAt: new Date() };
        connections.set(c.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePolicy: {
      findUnique: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        include?: unknown;
      }) => {
        const p = policies.get(args.where.id_organizationId.id);
        if (!p || p.organizationId !== args.where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        return Promise.resolve(
          args.include
            ? {
                ...p,
                pinnedProviderConnection: p.pinnedProviderConnectionId
                  ? (connections.get(p.pinnedProviderConnectionId) ?? null)
                  : null,
                preferredPool: null,
                members: [],
              }
            : p,
        );
      },
      findFirst: (args: { where: { organizationId: string; isDefault?: boolean } }) =>
        Promise.resolve(
          [...policies.values()].find(
            (p) =>
              p.organizationId === args.where.organizationId &&
              (args.where.isDefault === undefined || p.isDefault === args.where.isDefault),
          ) ?? null,
        ),
    },
    bucket: {
      findMany: (args: { where: { organizationId?: string; status?: string; name?: string } }) =>
        Promise.resolve(
          [...buckets.values()].filter(
            (b) =>
              (args.where.organizationId === undefined ||
                b.organizationId === args.where.organizationId) &&
              (args.where.status === undefined || b.status === args.where.status) &&
              (args.where.name === undefined || b.name === args.where.name),
          ),
        ),
      findUnique: (args: {
        where: {
          id_organizationId?: { id: string; organizationId: string };
          organizationId_name?: { organizationId: string; name: string };
        };
      }) => {
        if (args.where.id_organizationId) {
          const b = buckets.get(args.where.id_organizationId.id);
          return Promise.resolve(
            b && b.organizationId === args.where.id_organizationId.organizationId ? b : null,
          );
        }
        if (args.where.organizationId_name) {
          return Promise.resolve(
            [...buckets.values()].find(
              (b) =>
                b.organizationId === args.where.organizationId_name!.organizationId &&
                b.name === args.where.organizationId_name!.name,
            ) ?? null,
          );
        }
        return Promise.resolve(null);
      },
      update: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const b = buckets.get(args.where.id_organizationId.id)!;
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
          updatedAt: new Date(),
        };
        buckets.set(b.id, next);
        return Promise.resolve(next);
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
          createdById: (d["createdById"] as string | null) ?? null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        buckets.set(row.id, row);
        return Promise.resolve(row);
      },
      delete: (args: { where: { id_organizationId: { id: string; organizationId: string } } }) => {
        const b = buckets.get(args.where.id_organizationId.id);
        if (b) buckets.delete(b.id);
        return Promise.resolve(b);
      },
    },
    storageObject: {
      findFirst: (args: { where: { bucketId: string; organizationId: string; status?: string } }) =>
        Promise.resolve(
          [...objects.values()].find(
            (o) =>
              o.bucketId === args.where.bucketId &&
              o.organizationId === args.where.organizationId &&
              (args.where.status === undefined || o.status === args.where.status),
          ) ?? null,
        ),
      delete: (args: { where: { id_organizationId: { id: string } } }) => {
        const existing = objects.get(args.where.id_organizationId.id);
        if (existing) objects.delete(existing.id);
        return Promise.resolve(existing);
      },
      findUnique: (args: {
        where: {
          bucketId_key?: { bucketId: string; key: string };
          id_organizationId?: { id: string; organizationId: string };
        };
        include?: { segments?: unknown };
      }) => {
        let obj: StorageObject | undefined;
        if (args.where.bucketId_key) {
          obj = [...objects.values()].find(
            (o) =>
              o.bucketId === args.where.bucketId_key!.bucketId &&
              o.key === args.where.bucketId_key!.key,
          );
        } else if (args.where.id_organizationId) {
          const found = objects.get(args.where.id_organizationId.id);
          if (found && found.organizationId === args.where.id_organizationId.organizationId) {
            obj = found;
          }
        }
        if (!obj) return Promise.resolve(null);
        if (args.include?.segments) {
          const segFilter =
            typeof args.include.segments === "object"
              ? (args.include.segments as { where?: { isCurrent?: boolean; status?: string } }).where
              : undefined;
          const segs = [...segments.values()]
            .filter(
              (s) =>
                s.objectId === obj.id &&
                (segFilter?.isCurrent === undefined || s.isCurrent === segFilter.isCurrent) &&
                (segFilter?.status === undefined || s.status === segFilter.status),
            )
            .sort((a, b) => a.segmentIndex - b.segmentIndex)
            .map((s) => ({ ...s, providerConnection: connections.get(s.providerConnectionId)! }));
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
        const filtered = [...objects.values()]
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
          createdById: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        objects.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: { where: { id_organizationId: { id: string } }; data: Record<string, unknown> }) => {
        const row = objects.get(args.where.id_organizationId.id)!;
        const updated = { ...row, ...args.data, updatedAt: new Date() };
        objects.set(row.id, updated);
        return Promise.resolve(updated);
      },
    },
    objectVersion: {
      count: (args: { where: { objectId?: string } }) =>
        Promise.resolve(
          [...objectVersions.values()].filter(
            (v) => args.where.objectId === undefined || v.objectId === args.where.objectId,
          ).length,
        ),
      findUnique: (args: {
        where: { bucketId_key_s3VersionId: { bucketId: string; key: string; s3VersionId: string } };
      }) =>
        Promise.resolve(
          [...objectVersions.values()].find(
            (v) =>
              v.bucketId === args.where.bucketId_key_s3VersionId.bucketId &&
              v.key === args.where.bucketId_key_s3VersionId.key &&
              v.s3VersionId === args.where.bucketId_key_s3VersionId.s3VersionId,
          ) ?? null,
        ),
      findFirst: (args: { where: { objectId?: string } }) => {
        const list = [...objectVersions.values()]
          .filter((v) => args.where.objectId === undefined || v.objectId === args.where.objectId)
          .sort((a, b) => (a.versionNumber > b.versionNumber ? -1 : 1));
        return Promise.resolve(list[0] ?? null);
      },
      findMany: (args: { where: { bucketId?: string; organizationId?: string; key?: { startsWith?: string } } }) =>
        Promise.resolve(
          [...objectVersions.values()]
            .filter(
              (v) =>
                (args.where.bucketId === undefined || v.bucketId === args.where.bucketId) &&
                (args.where.organizationId === undefined || v.organizationId === args.where.organizationId) &&
                (args.where.key?.startsWith === undefined || v.key.startsWith(args.where.key.startsWith)),
            )
            .sort((a, b) => {
              if (a.key < b.key) return -1;
              if (a.key > b.key) return 1;
              return a.versionNumber > b.versionNumber ? -1 : a.versionNumber < b.versionNumber ? 1 : 0;
            }),
        ),
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: ObjectVersion = {
          id: randomUUID(),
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
          createdAt: new Date(),
        };
        objectVersions.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = objectVersions.get(args.where.id)!;
        const updated = { ...row, ...args.data };
        objectVersions.set(row.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: (args: {
        where: { objectId?: string; isLatest?: boolean; isDeleteMarker?: boolean };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, v] of objectVersions.entries()) {
          if (
            (args.where.objectId === undefined || v.objectId === args.where.objectId) &&
            (args.where.isLatest === undefined || v.isLatest === args.where.isLatest) &&
            (args.where.isDeleteMarker === undefined ||
              v.isDeleteMarker === args.where.isDeleteMarker)
          ) {
            objectVersions.set(id, { ...v, ...args.data });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
      delete: (args: { where: { id: string } }) => {
        const row = objectVersions.get(args.where.id)!;
        objectVersions.delete(args.where.id);
        return Promise.resolve(row);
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
        uploads.set(row.id, row);
        return Promise.resolve(row);
      },
      findFirst: (args: {
        where: { bucketId: string; organizationId: string; status?: { in: string[] } };
      }) =>
        Promise.resolve(
          [...uploads.values()].find(
            (u) =>
              u.bucketId === args.where.bucketId &&
              u.organizationId === args.where.organizationId &&
              (!args.where.status || args.where.status.in.includes(u.status)),
          ) ?? null,
        ),
      findUnique: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        include?: unknown;
      }) => {
        const row = uploads.get(args.where.id_organizationId.id);
        if (!row) return Promise.resolve(null);
        return Promise.resolve(
          args.include
            ? {
                ...row,
                segments: [...segments.values()].filter((s) => s.uploadOperationId === row.id),
                storageReservations: [...reservations.values()].filter(
                  (r) => r.uploadOperationId === row.id,
                ),
              }
            : row,
        );
      },
      update: (args: { where: { id_organizationId: { id: string } }; data: Record<string, unknown> }) => {
        const row = uploads.get(args.where.id_organizationId.id)!;
        const updated = { ...row, ...args.data, updatedAt: new Date() };
        uploads.set(row.id, updated);
        return Promise.resolve(updated);
      },
    },
    multipartUploadPart: {
      findUnique: (args: {
        where: { uploadOperationId_partNumber: { uploadOperationId: string; partNumber: number } };
        include?: unknown;
      }) => {
        const p = [...multipartParts.values()].find(
          (m) =>
            m.uploadOperationId === args.where.uploadOperationId_partNumber.uploadOperationId &&
            m.partNumber === args.where.uploadOperationId_partNumber.partNumber,
        );
        if (!p) return Promise.resolve(null);
        return Promise.resolve(
          args.include
            ? {
                ...p,
                segments: [...segments.values()]
                  .filter((s) => s.multipartUploadPartId === p.id)
                  .map((s) => ({ ...s, providerConnection: connections.get(s.providerConnectionId)! })),
              }
            : p,
        );
      },
      findMany: (args: {
        where?: {
          uploadOperationId?: string;
          organizationId?: string;
          partNumber?: number | { gt: number };
          status?: string;
          id?: { not?: string };
        };
        include?: unknown;
      } = {}) => {
        const list = [...multipartParts.values()]
          .filter((m) => {
            if (args.where?.uploadOperationId !== undefined && m.uploadOperationId !== args.where.uploadOperationId) return false;
            if (args.where?.organizationId !== undefined && m.organizationId !== args.where.organizationId) return false;
            if (args.where?.status !== undefined && m.status !== args.where.status) return false;
            if (args.where?.id?.not !== undefined && m.id === args.where.id.not) return false;
            if (typeof args.where?.partNumber === "number" && m.partNumber !== args.where.partNumber) return false;
            if (typeof args.where?.partNumber === "object" && m.partNumber <= args.where.partNumber.gt) return false;
            return true;
          })
          .sort((a, b) => a.partNumber - b.partNumber);
        return Promise.resolve(
          args.include
            ? list.map((p) => ({
                ...p,
                segments: [...segments.values()]
                  .filter((s) => s.multipartUploadPartId === p.id)
                  .map((s) => ({ ...s, providerConnection: connections.get(s.providerConnectionId)! })),
              }))
            : list,
        );
      },
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row = {
          id: randomUUID(),
          organizationId: d["organizationId"] as string,
          bucketId: d["bucketId"] as string,
          uploadOperationId: d["uploadOperationId"] as string,
          partNumber: d["partNumber"] as number,
          attemptId: (d["attemptId"] as string | undefined) ?? randomUUID(),
          etag: (d["etag"] as string | null) ?? null,
          checksumSha256: (d["checksumSha256"] as string | null) ?? null,
          sizeBytes: d["sizeBytes"] as bigint,
          status: (d["status"] as MultipartUploadPart["status"]) ?? "INITIATED",
          createdAt: new Date(),
          updatedAt: new Date(),
        } as unknown as MultipartUploadPart;
        multipartParts.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: {
        where: { id?: string; id_organizationId?: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const key = args.where.id ?? args.where.id_organizationId?.id ?? "";
        const p = multipartParts.get(key)!;
        const next = { ...p, ...args.data, updatedAt: new Date() };
        multipartParts.set(p.id, next);
        return Promise.resolve(next);
      },
      updateMany: (args: {
        where: { id?: { in: string[] }; uploadOperationId?: string; status?: string };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, p] of multipartParts.entries()) {
          if (
            (args.where.id === undefined || args.where.id.in.includes(p.id)) &&
            (args.where.uploadOperationId === undefined || p.uploadOperationId === args.where.uploadOperationId) &&
            (args.where.status === undefined || p.status === args.where.status)
          ) {
            multipartParts.set(id, { ...p, ...args.data, updatedAt: new Date() });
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
          objectId: (d["objectId"] as string | null) ?? null,
          uploadOperationId: d["uploadOperationId"] as string,
          multipartUploadPartId: (d["multipartUploadPartId"] as string | null) ?? null,
          partNumber: (d["partNumber"] as number | null) ?? null,
          storageReservationId: (d["storageReservationId"] as string | null) ?? null,
          providerConnectionId: d["providerConnectionId"] as string,
          segmentIndex: d["segmentIndex"] as number,
          byteOffset: (d["byteOffset"] as bigint | undefined) ?? 0n,
          sizeBytes: d["sizeBytes"] as bigint,
          remoteObjectKey: (d["remoteObjectKey"] as string | null) ?? null,
          remoteFileId: (d["remoteFileId"] as string | null) ?? null,
          remoteEtag: (d["remoteEtag"] as string | null) ?? null,
          checksumSha256: (d["checksumSha256"] as string | null) ?? null,
          version: (d["version"] as bigint | null) ?? null,
          isCurrent: Boolean(d["isCurrent"]),
          status: (d["status"] as ObjectSegment["status"]) ?? "PENDING",
          supersededAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        segments.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = segments.get(args.where.id)!;
        const updated = { ...row, ...args.data, updatedAt: new Date() };
        segments.set(row.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: (args: {
        where: {
          id?: { in: string[] };
          uploadOperationId?: string;
          multipartUploadPartId?: string;
          objectId?: string;
          version?: bigint;
          status?: string;
          isCurrent?: boolean;
        };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, s] of segments.entries()) {
          if (
            (args.where.id === undefined || args.where.id.in.includes(s.id)) &&
            (args.where.uploadOperationId === undefined ||
              s.uploadOperationId === args.where.uploadOperationId) &&
            (args.where.multipartUploadPartId === undefined ||
              s.multipartUploadPartId === args.where.multipartUploadPartId) &&
            (args.where.objectId === undefined || s.objectId === args.where.objectId) &&
            (args.where.version === undefined || s.version === args.where.version) &&
            (args.where.status === undefined || s.status === args.where.status) &&
            (args.where.isCurrent === undefined || s.isCurrent === args.where.isCurrent)
          ) {
            segments.set(id, { ...s, ...args.data, updatedAt: new Date() });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
      findMany: (args: {
        where: {
          objectId?: string;
          uploadOperationId?: string;
          multipartUploadPartId?: string;
          isCurrent?: boolean;
          version?: bigint;
          status?: string | { in: string[] };
        };
        include?: { providerConnection?: boolean };
      }) => {
        const list = [...segments.values()].filter(
          (s) =>
            (args.where.objectId === undefined || s.objectId === args.where.objectId) &&
            (args.where.uploadOperationId === undefined ||
              s.uploadOperationId === args.where.uploadOperationId) &&
            (args.where.multipartUploadPartId === undefined ||
              s.multipartUploadPartId === args.where.multipartUploadPartId) &&
            (args.where.isCurrent === undefined || s.isCurrent === args.where.isCurrent) &&
            (args.where.version === undefined || s.version === args.where.version) &&
            (args.where.status === undefined ||
              (typeof args.where.status === "string"
                ? s.status === args.where.status
                : args.where.status.in.includes(s.status))),
        );
        return Promise.resolve(
          args.include?.providerConnection
            ? list.map((s) => ({ ...s, providerConnection: connections.get(s.providerConnectionId)! }))
            : list,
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
          poolId: null,
          providerConnectionId: d["providerConnectionId"] as string,
          reservedBytes: d["reservedBytes"] as bigint,
          status: "ACTIVE",
          expiresAt: d["expiresAt"] as Date,
          committedAt: null,
          releasedAt: null,
          createdAt: new Date(),
        };
        reservations.set(row.id, row);
        return Promise.resolve(row);
      },
      findUnique: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const row = reservations.get(args.where.id_organizationId.id);
        return Promise.resolve(
          row && row.organizationId === args.where.id_organizationId.organizationId ? row : null,
        );
      },
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = reservations.get(args.where.id)!;
        const updated = { ...row, ...args.data };
        reservations.set(row.id, updated);
        return Promise.resolve(updated);
      },
      findMany: (args: {
        where?: { id?: { in: string[] }; uploadOperationId?: string; status?: string };
      } = {}) =>
        Promise.resolve(
          [...reservations.values()].filter(
            (r) =>
              (args.where?.id === undefined || args.where.id.in.includes(r.id)) &&
              (args.where?.uploadOperationId === undefined ||
                r.uploadOperationId === args.where.uploadOperationId) &&
              (args.where?.status === undefined || r.status === args.where.status),
          ),
        ),
      updateMany: (args: {
        where: { id?: string | { in: string[] }; status?: string };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, r] of reservations.entries()) {
          const matchesId =
            args.where.id === undefined
              ? true
              : typeof args.where.id === "string"
                ? r.id === args.where.id
                : args.where.id.in.includes(r.id);
          if (matchesId && (args.where.status === undefined || r.status === args.where.status)) {
            reservations.set(id, { ...r, ...args.data });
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
          actorSessionId: null,
          action: args.data["action"] as string,
          targetType: args.data["targetType"] as string,
          targetId: args.data["targetId"] as string,
          metadata: {},
          ipAddress: null,
          userAgent: null,
          requestId: null,
          createdAt: new Date(),
        };
        auditEvents.push(row);
        return Promise.resolve(row);
      },
    },
  };

  Object.assign(db, {
    __seed: { organizations, projects, roles, memberships, connections, policies, buckets },
    __extra: { pools, poolMembers, policyMembers },
  });

  return db as unknown as BuckItPrismaClient;
}

class MemoryS3Transport implements S3DataTransport {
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

describe("Phase 12 S3 compatibility with Boto3 & AWS CLI", () => {
  const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");
  const s3Transport = new MemoryS3Transport();
  let server: ReturnType<typeof createS3GatewayServer>;
  let endpoint: string;
  let adminKeyId: string;
  let adminSecret: string;
  let roKeyId: string;
  let roSecret: string;
  let tenantBKeyId: string;
  let tenantBSecret: string;
  const bucketName = "phase12-compat-bucket";

  beforeAll(async () => {
    const prisma = createCompatInMemoryPrisma();
    const seed = (
      prisma as unknown as {
        __seed: {
          organizations: Map<string, Organization>;
          projects: Map<string, Project>;
          roles: Map<RoleKey, Role>;
          memberships: Membership[];
          connections: Map<string, StorageProviderConnection>;
          policies: Map<string, StoragePolicy>;
          buckets: Map<string, Bucket>;
        };
      }
    ).__seed;

    const now = new Date();
    const orgId = randomUUID();
    const projectId = randomUUID();
    const userId = randomUUID();
    const connId = randomUUID();
    const policyId = randomUUID();

    seed.organizations.set(orgId, {
      id: orgId,
      name: "Compat Org",
      slug: "compat-org",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    seed.projects.set(projectId, {
      id: projectId,
      organizationId: orgId,
      name: "Compat Proj",
      slug: "compat-proj",
      description: null,
      status: "ACTIVE",
      createdById: userId,
      createdAt: now,
      updatedAt: now,
    });
    seed.memberships.push({
      id: randomUUID(),
      organizationId: orgId,
      userId,
      roleId: seed.roles.get("ADMIN")!.id,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    const encryptedCred = await encryptJsonCredential(
      kms,
      { accessKeyId: "AKIA_COMPAT", secretAccessKey: "secret_compat" },
      `provider-conn:${orgId}:${connId}`,
    );
    seed.connections.set(connId, {
      id: connId,
      organizationId: orgId,
      projectId: null,
      name: "Compat S3",
      providerType: "S3_COMPATIBLE",
      status: "CONNECTED",
      publicConfig: {
        endpoint: "https://s3.remote.test",
        region: "us-east-1",
        bucket: "remote-compat-bucket",
        forcePathStyle: true,
        accessKeyIdPreview: "AKIA...",
      },
      credentialsEncrypted: encryptedCred,
      encryptionKeyId: "k1",
      tokenExpiresAt: null,
      quotaTotalBytes: 10n * 1024n * 1024n * 1024n,
      quotaUsedBytes: 0n,
      quotaAvailableBytes: 10n * 1024n * 1024n * 1024n,
      quotaSyncedAt: now,
      quotaConfidence: "HIGH",
      reservedBytes: 0n,
      rateLimitedUntil: null,
      consecutiveFailures: 0,
      lastHealthCheckAt: now,
      lastHealthStatus: "ok",
      lastErrorCode: null,
      lastErrorMessage: null,
      createdById: userId,
      createdAt: now,
      updatedAt: now,
    });
    seed.policies.set(policyId, {
      id: policyId,
      organizationId: orgId,
      projectId: null,
      name: "Compat Default",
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
      createdAt: now,
      updatedAt: now,
    });
    seed.buckets.set("b-compat", {
      id: "b-compat",
      organizationId: orgId,
      projectId,
      name: bucketName,
      defaultStoragePolicyId: policyId,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: userId,
      createdAt: now,
      updatedAt: now,
    });

    const keyService = new S3AccessKeyService({ prisma, kms });
    const actor: AuthenticatedActor = {
      userId,
      sessionId: "sess-compat",
      email: "compat@phase12.test",
      name: "Compat Admin",
    };
    const adminCreated = await keyService.createAccessKey(actor, orgId, {
      name: "compat-admin",
      roleKey: "ADMIN",
    });
    const roCreated = await keyService.createAccessKey(actor, orgId, {
      name: "compat-ro",
      roleKey: "READONLY",
    });
    const orgBId = randomUUID();
    const userBId = randomUUID();
    seed.organizations.set(orgBId, {
      id: orgBId,
      name: "Compat Org B",
      slug: "compat-org-b",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    seed.memberships.push({
      id: randomUUID(),
      organizationId: orgBId,
      userId: userBId,
      roleId: seed.roles.get("ADMIN")!.id,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    const tenantBCreated = await keyService.createAccessKey(
      { userId: userBId, sessionId: "sess-b", email: "b@phase14.test", name: "Tenant B" },
      orgBId,
      { name: "tenant-b-admin", roleKey: "ADMIN" },
    );
    adminKeyId = adminCreated.accessKey.accessKeyId;
    adminSecret = adminCreated.secretAccessKey;
    roKeyId = roCreated.accessKey.accessKeyId;
    roSecret = roCreated.secretAccessKey;
    tenantBKeyId = tenantBCreated.accessKey.accessKeyId;
    tenantBSecret = tenantBCreated.secretAccessKey;

    server = createS3GatewayServer({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      region: "us-east-1",
      s3DataTransport: s3Transport,
      driveDataTransport: noopDriveTransport,
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    endpoint = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it("passes real Boto3 and AWS CLI Phase 12 compatibility suite", async () => {
    const scriptPath = path.resolve(import.meta.dirname, "../tests/boto3_cli_compat.py");
    const childEnv = { ...process.env };
    for (const k of [
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "http_proxy",
      "https_proxy",
      "all_proxy",
    ]) {
      delete childEnv[k];
    }

    const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        const child = spawn(
          "uv",
          ["run", "--offline", "--with", "boto3", "--with", "awscli", "python", scriptPath],
          {
            env: {
              ...childEnv,
              NO_PROXY: "127.0.0.1,localhost",
              no_proxy: "127.0.0.1,localhost",
              BUCKIT_ENDPOINT: endpoint,
              BUCKIT_BUCKET: bucketName,
              BUCKIT_ACCESS_KEY_ID: adminKeyId,
              BUCKIT_SECRET_ACCESS_KEY: adminSecret,
              BUCKIT_RO_ACCESS_KEY_ID: roKeyId,
              BUCKIT_RO_SECRET_ACCESS_KEY: roSecret,
              BUCKIT_TENANT_B_ACCESS_KEY_ID: tenantBKeyId,
              BUCKIT_TENANT_B_SECRET_ACCESS_KEY: tenantBSecret,
            },
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (status) => {
          resolve({ status, stdout, stderr });
        });
      },
    );

    expect(
      result.status,
      `Python Boto3/AWS CLI test failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    ).toBe(0);
    expect(result.stdout).toContain("BOTO3_AND_AWSCLI_COMPAT_OK");
  }, 95_000);
});
