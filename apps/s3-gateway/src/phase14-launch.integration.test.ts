import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteBucketCommand,
  DeleteBucketCorsCommand,
  DeleteBucketLifecycleCommand,
  DeleteBucketPolicyCommand,
  DeleteObjectCommand,
  DeleteObjectTaggingCommand,
  DeleteObjectsCommand,
  GetBucketCorsCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketLocationCommand,
  GetBucketPolicyCommand,
  GetBucketVersioningCommand,
  GetObjectAclCommand,
  GetObjectCommand,
  GetObjectTaggingCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectVersionsCommand,
  ListObjectsCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
  PutBucketVersioningCommand,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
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
import {
  type GoogleDriveDataTransport,
  type S3DataTransport,
} from "@buckit/providers";
import { createServiceTelemetry } from "@buckit/telemetry";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createS3GatewayServer } from "./app.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "s3-gateway-phase14", level: "silent", destination });
}

function normalizeNullableJsonUpdate(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "object" && value === Prisma.DbNull) return null;
  return value;
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function md5Hex(buf: Buffer): string {
  return createHash("md5").update(buf).digest("hex");
}

class MemoryDriveTransport implements GoogleDriveDataTransport {
  readonly files = new Map<string, Buffer>();

  async uploadFileStream(params: {
    accessToken: string;
    name: string;
    mimeType?: string;
    stream: Readable;
    knownLength?: bigint;
    abortSignal?: AbortSignal;
  }) {
    const chunks: Buffer[] = [];
    for await (const chunk of params.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    const buf = Buffer.concat(chunks);
    const fileId = `gd-${randomUUID()}`;
    this.files.set(fileId, buf);
    return {
      fileId,
      sizeBytes: BigInt(buf.byteLength),
      md5Checksum: md5Hex(buf),
    };
  }

  downloadFileStream(params: {
    accessToken: string;
    fileId: string;
    range?: { start: bigint; end: bigint };
    abortSignal?: AbortSignal;
  }) {
    const buf = this.files.get(params.fileId);
    if (!buf) {
      return Promise.reject(new Error(`Missing Drive file ${params.fileId}`));
    }
    const slice = params.range
      ? buf.subarray(Number(params.range.start), Number(params.range.end) + 1)
      : buf;
    // Emit in 32 KiB chunks to exercise stream backpressure during slow reads
    function* generateChunks() {
      const chunkSize = 32 * 1024;
      for (let off = 0; off < slice.byteLength; off += chunkSize) {
        if (params.abortSignal?.aborted) {
          return;
        }
        yield slice.subarray(off, Math.min(off + chunkSize, slice.byteLength));
      }
    }
    return Promise.resolve({
      stream: Readable.from(generateChunks()),
      sizeBytes: BigInt(slice.byteLength),
    });
  }

  deleteFile(params: { accessToken: string; fileId: string }) {
    this.files.delete(params.fileId);
    return Promise.resolve();
  }
}

class MemoryS3Transport implements S3DataTransport {
  readonly objects = new Map<string, Buffer>();
  private readonly multiparts = new Map<string, Map<number, Buffer>>();

  async putObjectStream(params: {
    key: string;
    body: Readable | Uint8Array;
  }) {
    let buf: Buffer;
    if (params.body instanceof Uint8Array) {
      buf = Buffer.from(params.body);
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of params.body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      buf = Buffer.concat(chunks);
    }
    this.objects.set(params.key, buf);
    return { etag: md5Hex(buf) };
  }

  createMultipartUpload() {
    const uploadId = `s3-mp-${randomUUID()}`;
    this.multiparts.set(uploadId, new Map());
    return Promise.resolve({ uploadId });
  }

  async uploadPart(params: { uploadId: string; partNumber: number; body: Readable | Uint8Array }) {
    let buf: Buffer;
    if (params.body instanceof Uint8Array) {
      buf = Buffer.from(params.body);
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of params.body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
      }
      buf = Buffer.concat(chunks);
    }
    this.multiparts.get(params.uploadId)?.set(params.partNumber, buf);
    return { etag: md5Hex(buf) };
  }

  completeMultipartUpload(params: {
    key: string;
    uploadId: string;
    parts: ReadonlyArray<{ partNumber: number; etag: string }>;
  }) {
    const partMap = this.multiparts.get(params.uploadId)!;
    const buffers = params.parts.map((p) => partMap.get(p.partNumber)!);
    const full = Buffer.concat(buffers);
    this.objects.set(params.key, full);
    this.multiparts.delete(params.uploadId);
    return Promise.resolve({ etag: `${md5Hex(full)}-${params.parts.length}` });
  }

  getObjectStream(params: { key: string; range?: { start: bigint; end: bigint } | undefined }) {
    const buf = this.objects.get(params.key)!;
    const slice = params.range
      ? buf.subarray(Number(params.range.start), Number(params.range.end) + 1)
      : buf;
    return Promise.resolve({
      stream: Readable.from(slice.byteLength > 0 ? [slice] : []),
      sizeBytes: BigInt(slice.byteLength),
    });
  }

  abortMultipartUpload(params: { uploadId: string }) {
    this.multiparts.delete(params.uploadId);
    return Promise.resolve();
  }

  deleteObject(params: { key: string }) {
    this.objects.delete(params.key);
    return Promise.resolve();
  }
}

function createPhase14Prisma(nowFn: () => Date) {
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

  const initNow = nowFn();
  for (const def of SYSTEM_ROLES) {
    roles.set(def.key, {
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
        const now = nowFn();
        const row: S3AccessKey = {
          id: (d["id"] as string | undefined) ?? randomUUID(),
          organizationId: d["organizationId"] as string,
          projectId: (d["projectId"] as string | null) ?? null,
          name: d["name"] as string,
          description: null,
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
        const updated = { ...row, ...args.data, updatedAt: nowFn() };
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
        const updated = { ...c, ...args.data, updatedAt: nowFn() };
        connections.set(c.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePool: {
      findUnique: (args: { where: { id: string } }) =>
        Promise.resolve(pools.get(args.where.id) ?? null),
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const pool = pools.get(args.where.id)!;
        const next = { ...pool, ...args.data, updatedAt: nowFn() };
        pools.set(pool.id, next);
        return Promise.resolve(next);
      },
    },
    storagePoolMember: {
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = poolMembers.findIndex((m) => m.id === args.where.id);
        if (idx === -1) return Promise.resolve(null);
        const next = { ...poolMembers[idx]!, ...args.data, updatedAt: nowFn() };
        poolMembers[idx] = next;
        return Promise.resolve(next);
      },
    },
    storagePolicy: {
      findFirst: (args: { where: { organizationId: string; isDefault?: boolean } }) =>
        Promise.resolve(
          [...policies.values()].find(
            (p) =>
              p.organizationId === args.where.organizationId &&
              (args.where.isDefault === undefined || p.isDefault === args.where.isDefault),
          ) ?? null,
        ),
      findUnique: (args: {
        where: { id_organizationId: { id: string; organizationId: string } };
        include?: unknown;
      }) => {
        const p = policies.get(args.where.id_organizationId.id);
        if (!p || p.organizationId !== args.where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        const pool = p.preferredPoolId ? (pools.get(p.preferredPoolId) ?? null) : null;
        return Promise.resolve(
          args.include
            ? {
                ...p,
                pinnedProviderConnection: p.pinnedProviderConnectionId
                  ? (connections.get(p.pinnedProviderConnectionId) ?? null)
                  : null,
                preferredPool: pool
                  ? {
                      ...pool,
                      members: poolMembers
                        .filter((m) => m.poolId === pool.id)
                        .map((m) => ({
                          ...m,
                          providerConnection: connections.get(m.providerConnectionId)!,
                        })),
                    }
                  : null,
                members: policyMembers
                  .filter((m) => m.storagePolicyId === p.id)
                  .map((m) => ({
                    ...m,
                    providerConnection: connections.get(m.providerConnectionId)!,
                  })),
              }
            : p,
        );
      },
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const p = policies.get(args.where.id)!;
        const next = { ...p, ...args.data, updatedAt: nowFn() };
        policies.set(p.id, next);
        return Promise.resolve(next);
      },
    },
    storagePolicyMember: {
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const idx = policyMembers.findIndex((m) => m.id === args.where.id);
        if (idx === -1) return Promise.resolve(null);
        const next = { ...policyMembers[idx]!, ...args.data, updatedAt: nowFn() };
        policyMembers[idx] = next;
        return Promise.resolve(next);
      },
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
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const now = nowFn();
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
          createdAt: now,
          updatedAt: now,
        };
        buckets.set(row.id, row);
        return Promise.resolve(row);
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
          updatedAt: nowFn(),
        };
        buckets.set(b.id, next);
        return Promise.resolve(next);
      },
      delete: (args: { where: { id_organizationId: { id: string } } }) => {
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
        const now = nowFn();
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
          createdAt: now,
          updatedAt: now,
        };
        objects.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: { where: { id_organizationId: { id: string } }; data: Record<string, unknown> }) => {
        const row = objects.get(args.where.id_organizationId.id)!;
        const updated = { ...row, ...args.data, updatedAt: nowFn() };
        objects.set(row.id, updated);
        return Promise.resolve(updated);
      },
      delete: (args: { where: { id_organizationId: { id: string } } }) => {
        const row = objects.get(args.where.id_organizationId.id);
        if (row) objects.delete(row.id);
        return Promise.resolve(row);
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
          createdAt: nowFn(),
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
            (args.where.isDeleteMarker === undefined || v.isDeleteMarker === args.where.isDeleteMarker)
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
        const now = nowFn();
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
          createdAt: now,
          updatedAt: now,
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
                segments: [...segments.values()]
                  .filter((s) => s.uploadOperationId === row.id)
                  .map((s) => ({ ...s, providerConnection: connections.get(s.providerConnectionId)! })),
                storageReservations: [...reservations.values()].filter(
                  (r) => r.uploadOperationId === row.id,
                ),
              }
            : row,
        );
      },
      update: (args: { where: { id_organizationId: { id: string } }; data: Record<string, unknown> }) => {
        const row = uploads.get(args.where.id_organizationId.id)!;
        const updated = { ...row, ...args.data, updatedAt: nowFn() };
        uploads.set(row.id, updated);
        return Promise.resolve(updated);
      },
    },
    multipartUploadPart: {
      findUnique: (args: {
        where: {
          id?: string;
          id_organizationId?: { id: string; organizationId: string };
          uploadOperationId_partNumber?: { uploadOperationId: string; partNumber: number };
        };
        include?: unknown;
      }) => {
        let p: MultipartUploadPart | undefined;
        if (args.where.uploadOperationId_partNumber) {
          p = [...multipartParts.values()].find(
            (m) =>
              m.uploadOperationId === args.where.uploadOperationId_partNumber!.uploadOperationId &&
              m.partNumber === args.where.uploadOperationId_partNumber!.partNumber,
          );
        } else {
          const targetId = args.where.id ?? args.where.id_organizationId?.id ?? "";
          p = multipartParts.get(targetId);
        }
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
        const now = nowFn();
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
          createdAt: now,
          updatedAt: now,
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
        const next = { ...p, ...args.data, updatedAt: nowFn() };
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
            multipartParts.set(id, { ...p, ...args.data, updatedAt: nowFn() });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
    },
    objectSegment: {
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const now = nowFn();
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
          createdAt: now,
          updatedAt: now,
        };
        segments.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = segments.get(args.where.id)!;
        const updated = { ...row, ...args.data, updatedAt: nowFn() };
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
            segments.set(id, { ...s, ...args.data, updatedAt: nowFn() });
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
          poolId: (d["poolId"] as string | null) ?? null,
          providerConnectionId: d["providerConnectionId"] as string,
          reservedBytes: d["reservedBytes"] as bigint,
          status: "ACTIVE",
          expiresAt: d["expiresAt"] as Date,
          committedAt: null,
          releasedAt: null,
          createdAt: nowFn(),
        };
        reservations.set(row.id, row);
        return Promise.resolve(row);
      },
      findUnique: (args: { where: { id_organizationId: { id: string; organizationId: string } } }) => {
        const row = reservations.get(args.where.id_organizationId.id);
        return Promise.resolve(
          row && row.organizationId === args.where.id_organizationId.organizationId ? row : null,
        );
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
      update: (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = reservations.get(args.where.id)!;
        const updated = { ...row, ...args.data };
        reservations.set(row.id, updated);
        return Promise.resolve(updated);
      },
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
          organizationId: args.data["organizationId"] as string,
          actorUserId: (args.data["actorUserId"] as string | null) ?? null,
          actorSessionId: (args.data["actorSessionId"] as string | null) ?? null,
          ipAddress: (args.data["ipAddress"] as string | null) ?? null,
          userAgent: (args.data["userAgent"] as string | null) ?? null,
          requestId: (args.data["requestId"] as string | null) ?? null,
          action: args.data["action"] as string,
          targetType: args.data["targetType"] as string,
          targetId: (args.data["targetId"] as string | undefined) ?? "",
          metadata: (args.data["metadata"] as Prisma.JsonValue | null) ?? null,
          createdAt: nowFn(),
        };
        auditEvents.push(row);
        return Promise.resolve(row);
      },
    },
    operationalAlert: {
      findFirst: () => Promise.resolve(null),
      create: ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: randomUUID(), ...data }),
    },
  };

  return {
    prisma: db as unknown as BuckItPrismaClient,
    state: {
      organizations,
      projects,
      roles,
      memberships,
      s3AccessKeys,
      connections,
      pools,
      poolMembers,
      policies,
      policyMembers,
      buckets,
      objects,
      objectVersions,
      segments,
      uploads,
      multipartParts,
      reservations,
      auditEvents,
    },
  };
}

describe("Phase 14 Production Launch Certification (JS SDK v3 + rclone + Load & Backpressure)", () => {
  const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");
  const driveTransport = new MemoryDriveTransport();
  const s3Transport = new MemoryS3Transport();
  const telemetry = createServiceTelemetry({ service: "s3-gateway-phase14" });
  let clockMs = Date.now();
  const db = createPhase14Prisma(() => new Date(clockMs));

  let server: ReturnType<typeof createS3GatewayServer>;
  let port = 0;
  let localEndpoint = "";

  let orgAId = "";
  let projA1Id = "";
  let projA2Id = "";
  let driveConnAId = "";
  let s3ConnAId = "";
  let bucketDrive = "";
  let bucketNativeS3 = "";

  let adminClientA: S3Client;
  let roClientA: S3Client;
  let proj2ClientA: S3Client;
  let adminClientB: S3Client;

  let adminKeyA = "";
  let adminSecretA = "";

  beforeAll(async () => {
    const now = new Date(clockMs);
    orgAId = randomUUID();
    const userAId = randomUUID();
    projA1Id = randomUUID();
    projA2Id = randomUUID();
    driveConnAId = randomUUID();
    s3ConnAId = randomUUID();
    const poolAId = randomUUID();
    const policyDriveId = randomUUID();
    const policyS3Id = randomUUID();

    db.state.organizations.set(orgAId, {
      id: orgAId,
      name: "Launch Org A",
      slug: "launch-org-a",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    db.state.projects.set(projA1Id, {
      id: projA1Id,
      organizationId: orgAId,
      name: "Proj A1",
      slug: "proj-a1",
      description: null,
      status: "ACTIVE",
      createdById: userAId,
      createdAt: now,
      updatedAt: now,
    });
    db.state.projects.set(projA2Id, {
      id: projA2Id,
      organizationId: orgAId,
      name: "Proj A2",
      slug: "proj-a2",
      description: null,
      status: "ACTIVE",
      createdById: userAId,
      createdAt: now,
      updatedAt: now,
    });
    db.state.memberships.push({
      id: randomUUID(),
      organizationId: orgAId,
      userId: userAId,
      roleId: db.state.roles.get("ADMIN")!.id,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });

    const driveCred = await encryptJsonCredential(
      kms,
      { accessToken: "drv-a", refreshToken: "drv-rt-a" },
      `provider-conn:${orgAId}:${driveConnAId}`,
    );
    db.state.connections.set(driveConnAId, {
      id: driveConnAId,
      organizationId: orgAId,
      projectId: null,
      name: "Drive Pool Node A",
      providerType: "GOOGLE_DRIVE",
      status: "CONNECTED",
      publicConfig: { googleAccountEmail: "a@drive.test", scopes: [] },
      credentialsEncrypted: driveCred,
      encryptionKeyId: "k1",
      tokenExpiresAt: new Date(clockMs + 3600_000),
      quotaTotalBytes: 20n * 1024n * 1024n * 1024n,
      quotaUsedBytes: 0n,
      quotaAvailableBytes: 20n * 1024n * 1024n * 1024n,
      quotaSyncedAt: now,
      quotaConfidence: "HIGH",
      reservedBytes: 0n,
      rateLimitedUntil: null,
      consecutiveFailures: 0,
      lastHealthCheckAt: now,
      lastHealthStatus: "ok",
      lastErrorCode: null,
      lastErrorMessage: null,
      createdById: userAId,
      createdAt: now,
      updatedAt: now,
    });

    const s3Cred = await encryptJsonCredential(
      kms,
      { accessKeyId: "AKIA_NAT", secretAccessKey: "SK_NAT_12345678" },
      `provider-conn:${orgAId}:${s3ConnAId}`,
    );
    db.state.connections.set(s3ConnAId, {
      id: s3ConnAId,
      organizationId: orgAId,
      projectId: null,
      name: "Native S3 Node A",
      providerType: "S3_COMPATIBLE",
      status: "CONNECTED",
      publicConfig: {
        endpoint: "https://s3.native.test",
        region: "us-east-1",
        bucket: "remote-a",
        forcePathStyle: true,
        accessKeyIdPreview: "AKIA...",
      },
      credentialsEncrypted: s3Cred,
      encryptionKeyId: "k1",
      tokenExpiresAt: null,
      quotaTotalBytes: 20n * 1024n * 1024n * 1024n,
      quotaUsedBytes: 0n,
      quotaAvailableBytes: 20n * 1024n * 1024n * 1024n,
      quotaSyncedAt: now,
      quotaConfidence: "HIGH",
      reservedBytes: 0n,
      rateLimitedUntil: null,
      consecutiveFailures: 0,
      lastHealthCheckAt: now,
      lastHealthStatus: "ok",
      lastErrorCode: null,
      lastErrorMessage: null,
      createdById: userAId,
      createdAt: now,
      updatedAt: now,
    });

    db.state.pools.set(poolAId, {
      id: poolAId,
      organizationId: orgAId,
      projectId: null,
      name: "Drive Pool A",
      allocationPolicy: "MOST_AVAILABLE",
      status: "ACTIVE",
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      roundRobinCursor: 0,
      createdById: userAId,
      createdAt: now,
      updatedAt: now,
    });
    db.state.poolMembers.push({
      id: randomUUID(),
      organizationId: orgAId,
      poolId: poolAId,
      providerConnectionId: driveConnAId,
      priority: 1,
      weight: 1,
      status: "ACTIVE",
      lastAllocatedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    db.state.policies.set(policyDriveId, {
      id: policyDriveId,
      organizationId: orgAId,
      projectId: null,
      name: "Default Drive Segmented",
      description: null,
      isDefault: true,
      mode: "PREFERRED_POOL",
      allocationPolicy: "MOST_AVAILABLE",
      pinnedProviderConnectionId: null,
      preferredPoolId: poolAId,
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      allowStaleQuota: true,
      failurePolicy: "FALLBACK_TO_SECONDARY",
      roundRobinCursor: 0,
      createdById: null,
      createdAt: now,
      updatedAt: now,
    });
    db.state.policies.set(policyS3Id, {
      id: policyS3Id,
      organizationId: orgAId,
      projectId: null,
      name: "Native S3",
      description: null,
      isDefault: false,
      mode: "PINNED_PROVIDER",
      allocationPolicy: "MOST_AVAILABLE",
      pinnedProviderConnectionId: s3ConnAId,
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

    bucketDrive = "launch-drive-bucket";
    bucketNativeS3 = "launch-native-bucket";
    db.state.buckets.set("b-drive", {
      id: "b-drive",
      organizationId: orgAId,
      projectId: projA1Id,
      name: bucketDrive,
      defaultStoragePolicyId: policyDriveId,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: userAId,
      createdAt: now,
      updatedAt: now,
    });
    db.state.buckets.set("b-s3", {
      id: "b-s3",
      organizationId: orgAId,
      projectId: projA1Id,
      name: bucketNativeS3,
      defaultStoragePolicyId: policyS3Id,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: userAId,
      createdAt: now,
      updatedAt: now,
    });

    // Org B for multi-tenant isolation verification
    const orgBId = randomUUID();
    const userBId = randomUUID();
    const projBId = randomUUID();
    db.state.organizations.set(orgBId, {
      id: orgBId,
      name: "Launch Org B",
      slug: "launch-org-b",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    db.state.projects.set(projBId, {
      id: projBId,
      organizationId: orgBId,
      name: "Proj B",
      slug: "proj-b",
      description: null,
      status: "ACTIVE",
      createdById: userBId,
      createdAt: now,
      updatedAt: now,
    });
    db.state.memberships.push({
      id: randomUUID(),
      organizationId: orgBId,
      userId: userBId,
      roleId: db.state.roles.get("ADMIN")!.id,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    const policyBId = randomUUID();
    db.state.policies.set(policyBId, {
      id: policyBId,
      organizationId: orgBId,
      projectId: null,
      name: "Org B Policy",
      description: null,
      isDefault: true,
      mode: "PREFERRED_POOL",
      allocationPolicy: "MOST_AVAILABLE",
      pinnedProviderConnectionId: null,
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

    const keyService = new S3AccessKeyService({ prisma: db.prisma, kms });
    const actorA: AuthenticatedActor = {
      userId: userAId,
      sessionId: "sess-a",
      email: "a@launch.test",
      name: "Admin A",
    };
    const kAdminA = await keyService.createAccessKey(actorA, orgAId, {
      name: "a-admin",
      roleKey: "ADMIN",
    });
    const kRoA = await keyService.createAccessKey(actorA, orgAId, {
      name: "a-ro",
      roleKey: "READONLY",
    });
    const kProj2A = await keyService.createAccessKey(actorA, orgAId, {
      name: "a-proj2",
      roleKey: "ADMIN",
      projectId: projA2Id,
    });
    const kAdminB = await keyService.createAccessKey(
      { userId: userBId, sessionId: "sess-b", email: "b@launch.test", name: "Admin B" },
      orgBId,
      { name: "b-admin", roleKey: "ADMIN" },
    );
    adminKeyA = kAdminA.accessKey.accessKeyId;
    adminSecretA = kAdminA.secretAccessKey;

    server = createS3GatewayServer({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma: db.prisma,
      kms,
      region: "us-east-1",
      driveSegmentSizeBytes: 512 * 1024, // 512 KiB segments to exercise multi-segment streaming
      s3PartSizeBytes: 512 * 1024,
      minMultipartPartSizeBytes: 256 * 1024,
      driveDataTransport: driveTransport,
      s3DataTransport: s3Transport,
      telemetry,
      now: () => new Date(clockMs),
    });

    // Listen on all interfaces so host.docker.internal (rclone container) and 127.0.0.1 (JS SDK) connect
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    port = (server.address() as AddressInfo).port;
    localEndpoint = `http://127.0.0.1:${port}`;

    const makeClient = (accessKeyId: string, secretAccessKey: string) =>
      new S3Client({
        region: "us-east-1",
        endpoint: localEndpoint,
        forcePathStyle: true,
        maxAttempts: 1,
        credentials: { accessKeyId, secretAccessKey },
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      });

    adminClientA = makeClient(adminKeyA, adminSecretA);
    roClientA = makeClient(kRoA.accessKey.accessKeyId, kRoA.secretAccessKey);
    proj2ClientA = makeClient(kProj2A.accessKey.accessKeyId, kProj2A.secretAccessKey);
    adminClientB = makeClient(kAdminB.accessKey.accessKeyId, kAdminB.secretAccessKey);
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it("certifies every advertised operation, pagination, ETags, checksums, ranges, multipart, presigned expiry, and tenant isolation via AWS SDK JS v3", async () => {
    // 1. Bucket operations (ListBuckets, CreateBucket, HeadBucket, GetBucketLocation)
    const ephemBucket = "js-launch-ephemeral";
    await adminClientA.send(new CreateBucketCommand({ Bucket: ephemBucket }));
    await adminClientA.send(new HeadBucketCommand({ Bucket: ephemBucket }));
    const locRes = await adminClientA.send(new GetBucketLocationCommand({ Bucket: ephemBucket }));
    expect([undefined, "", "us-east-1"]).toContain(locRes.LocationConstraint);
    const bucketsList = await adminClientA.send(new ListBucketsCommand({}));
    expect(bucketsList.Buckets?.map((b) => b.Name)).toContain(ephemBucket);

    // 2. 0-byte PutObject + metadata + Content-MD5 verification + SHA-256 checksum
    await adminClientA.send(new PutObjectCommand({ Bucket: bucketDrive, Key: "js/zero.txt", Body: Buffer.alloc(0) }));
    const zeroHead = await adminClientA.send(new HeadObjectCommand({ Bucket: bucketDrive, Key: "js/zero.txt" }));
    expect(zeroHead.ContentLength).toBe(0);
    const zeroGet = await adminClientA.send(new GetObjectCommand({ Bucket: bucketDrive, Key: "js/zero.txt" }));
    expect(Buffer.from(await zeroGet.Body!.transformToByteArray()).byteLength).toBe(0);

    // Large 1.6 MiB segmented Drive stream across 4 segments (512 KiB chunks) with SHA-256 + Content-MD5
    const largePayload = randomBytes(1600 * 1024 + 123);
    const expectedSha = sha256Hex(largePayload);
    const expectedShaB64 = Buffer.from(expectedSha, "hex").toString("base64");
    const expectedMd5Hex = md5Hex(largePayload);
    const expectedMd5B64 = Buffer.from(expectedMd5Hex, "hex").toString("base64");

    await expect(
      adminClientA.send(
        new PutObjectCommand({
          Bucket: bucketDrive,
          Key: "js/bad.bin",
          Body: largePayload,
          ContentMD5: Buffer.from(md5Hex(Buffer.from("wrong")), "hex").toString("base64"),
        }),
      ),
    ).rejects.toMatchObject({ name: "InvalidDigest" });

    const putLarge = await adminClientA.send(
      new PutObjectCommand({
        Bucket: bucketDrive,
        Key: "js/large-stream.bin",
        Body: largePayload,
        ContentMD5: expectedMd5B64,
        ChecksumSHA256: expectedShaB64,
        Metadata: { launch: "phase14" },
      }),
    );
    expect(putLarge.ETag).toContain(expectedMd5Hex);

    // If-None-Match: * prevents accidental overwrite
    await expect(
      adminClientA.send(
        new PutObjectCommand({
          Bucket: bucketDrive,
          Key: "js/large-stream.bin",
          Body: Buffer.from("overwrite"),
          IfNoneMatch: "*",
        }),
      ),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 412 } });

    // Suffix, open-ended, cross-segment boundary Ranges, 416 InvalidRange, If-Range, and response-* overrides
    const crossSegStart = 512 * 1024 - 100;
    const crossSegEnd = 512 * 1024 + 99;
    const crossSegRes = await adminClientA.send(
      new GetObjectCommand({
        Bucket: bucketDrive,
        Key: "js/large-stream.bin",
        Range: `bytes=${crossSegStart}-${crossSegEnd}`,
        ResponseContentDisposition: 'attachment; filename="dl.bin"',
      }),
    );
    expect(crossSegRes.$metadata.httpStatusCode).toBe(206);
    expect(crossSegRes.ContentDisposition).toBe('attachment; filename="dl.bin"');
    expect(Buffer.from(await crossSegRes.Body!.transformToByteArray())).toEqual(
      largePayload.subarray(crossSegStart, crossSegEnd + 1),
    );

    const suffixRes = await adminClientA.send(
      new GetObjectCommand({ Bucket: bucketDrive, Key: "js/large-stream.bin", Range: "bytes=-256" }),
    );
    expect(Buffer.from(await suffixRes.Body!.transformToByteArray())).toEqual(largePayload.subarray(-256));

    const openEndRes = await adminClientA.send(
      new GetObjectCommand({
        Bucket: bucketDrive,
        Key: "js/large-stream.bin",
        Range: `bytes=${largePayload.byteLength - 50}-`,
      }),
    );
    expect(Buffer.from(await openEndRes.Body!.transformToByteArray())).toEqual(largePayload.subarray(-50));

    // If-Range mismatch via raw HTTP Range + If-Range header falls back to 200 full object
    const ifRangeUrl = await getSignedUrl(
      adminClientA,
      new GetObjectCommand({ Bucket: bucketDrive, Key: "js/large-stream.bin" }),
      { expiresIn: 120 },
    );
    const ifRangeMiss = await fetch(ifRangeUrl, {
      headers: {
        Range: "bytes=0-10",
        "If-Range": '"00000000000000000000000000000000"',
      },
    });
    expect(ifRangeMiss.status).toBe(200);
    const fullBytes = Buffer.from(await ifRangeMiss.arrayBuffer());
    expect(sha256Hex(fullBytes)).toBe(expectedSha);

    await expect(
      adminClientA.send(
        new GetObjectCommand({
          Bucket: bucketDrive,
          Key: "js/large-stream.bin",
          Range: `bytes=${largePayload.byteLength + 100}-`,
        }),
      ),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 416 } });

    // 3. Pagination: ListObjects (V1) + ListObjectsV2 (Delimiter, StartAfter, ContinuationToken, encoding-type=url)
    for (const k of ["p/a+1.txt", "p/b 2.txt", "p/sub/c.txt", "p/z.txt"]) {
      await adminClientA.send(new PutObjectCommand({ Bucket: ephemBucket, Key: k, Body: k }));
    }
    const v1Page1 = await adminClientA.send(
      new ListObjectsCommand({
        Bucket: ephemBucket,
        Prefix: "p/",
        Delimiter: "/",
        MaxKeys: 2,
        EncodingType: "url",
      }),
    );
    expect(v1Page1.IsTruncated).toBe(true);
    expect(v1Page1.Contents?.map((c) => c.Key)).toEqual(["p%2Fa%2B1.txt", "p%2Fb%202.txt"]);
    const v1Page2 = await adminClientA.send(
      new ListObjectsCommand({
        Bucket: ephemBucket,
        Prefix: "p/",
        Delimiter: "/",
        Marker: decodeURIComponent(v1Page1.NextMarker!),
        MaxKeys: 2,
      }),
    );
    expect(v1Page2.Contents?.map((c) => c.Key)).toEqual(["p/z.txt"]);

    const v2Page1 = await adminClientA.send(
      new ListObjectsV2Command({
        Bucket: ephemBucket,
        Prefix: "p/",
        StartAfter: "p/a+1.txt",
        MaxKeys: 2,
      }),
    );
    expect(v2Page1.IsTruncated).toBe(true);
    const v2Page2 = await adminClientA.send(
      new ListObjectsV2Command({
        Bucket: ephemBucket,
        Prefix: "p/",
        ContinuationToken: v2Page1.NextContinuationToken,
        MaxKeys: 2,
      }),
    );
    expect([...(v2Page1.Contents ?? []), ...(v2Page2.Contents ?? [])].length).toBe(3);

    // 4. Native S3 Provider Multipart + ListParts + Complete + Abort
    const mpCreate = await adminClientA.send(
      new CreateMultipartUploadCommand({ Bucket: bucketNativeS3, Key: "nat/mp.bin" }),
    );
    const p1Buf = randomBytes(300 * 1024);
    const p2Buf = randomBytes(64 * 1024);
    const p1Res = await adminClientA.send(
      new UploadPartCommand({
        Bucket: bucketNativeS3,
        Key: "nat/mp.bin",
        UploadId: mpCreate.UploadId!,
        PartNumber: 1,
        Body: p1Buf,
      }),
    );
    const p2Res = await adminClientA.send(
      new UploadPartCommand({
        Bucket: bucketNativeS3,
        Key: "nat/mp.bin",
        UploadId: mpCreate.UploadId!,
        PartNumber: 2,
        Body: p2Buf,
      }),
    );
    const partsP1 = await adminClientA.send(
      new ListPartsCommand({ Bucket: bucketNativeS3, Key: "nat/mp.bin", UploadId: mpCreate.UploadId!, MaxParts: 1 }),
    );
    expect(partsP1.IsTruncated).toBe(true);
    const partsP2 = await adminClientA.send(
      new ListPartsCommand({
        Bucket: bucketNativeS3,
        Key: "nat/mp.bin",
        UploadId: mpCreate.UploadId!,
        PartNumberMarker: partsP1.NextPartNumberMarker,
        MaxParts: 1,
      }),
    );
    expect(partsP2.Parts?.[0]?.PartNumber).toBe(2);

    const compRes = await adminClientA.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucketNativeS3,
        Key: "nat/mp.bin",
        UploadId: mpCreate.UploadId!,
        MultipartUpload: {
          Parts: [
            { PartNumber: 1, ETag: p1Res.ETag },
            { PartNumber: 2, ETag: p2Res.ETag },
          ],
        },
      }),
    );
    expect(compRes.ETag).toMatch(/-2"?$/);
    const mpGet = await adminClientA.send(new GetObjectCommand({ Bucket: bucketNativeS3, Key: "nat/mp.bin" }));
    expect(sha256Hex(Buffer.from(await mpGet.Body!.transformToByteArray()))).toBe(
      sha256Hex(Buffer.concat([p1Buf, p2Buf])),
    );

    const abMp = await adminClientA.send(
      new CreateMultipartUploadCommand({ Bucket: bucketDrive, Key: "js/aborted.bin" }),
    );
    await adminClientA.send(
      new AbortMultipartUploadCommand({ Bucket: bucketDrive, Key: "js/aborted.bin", UploadId: abMp.UploadId! }),
    );

    // 5. Presigned GET / PUT / HEAD + Presigned Expiry + Scope + RBAC
    const presignPut = await getSignedUrl(
      adminClientA,
      new PutObjectCommand({ Bucket: bucketDrive, Key: "js/presigned.txt", ContentType: "text/plain" }),
      { expiresIn: 120 },
    );
    const ppRes = await fetch(presignPut, {
      method: "PUT",
      headers: { "content-type": "text/plain" },
      body: "presigned-ok",
    });
    expect(ppRes.status).toBe(200);

    const presignHead = await getSignedUrl(
      adminClientA,
      new HeadObjectCommand({ Bucket: bucketDrive, Key: "js/presigned.txt" }),
      { expiresIn: 60 },
    );
    const phRes = await fetch(presignHead, { method: "HEAD" });
    expect(phRes.status).toBe(200);

    const shortPresignGet = await getSignedUrl(
      adminClientA,
      new GetObjectCommand({ Bucket: bucketDrive, Key: "js/presigned.txt" }),
      { expiresIn: 5 },
    );
    clockMs += 10_000; // Advance gateway clock past 5s expiry
    const expRes = await fetch(shortPresignGet);
    expect(expRes.status).toBe(403);
    expect(await expRes.text()).toContain("AccessDenied");

    // 6. CORS, BucketPolicy, Object Tagging, Versioning, Lifecycle + Deferred 501s
    await adminClientA.send(
      new PutBucketCorsCommand({
        Bucket: ephemBucket,
        CORSConfiguration: {
          CORSRules: [{ AllowedOrigins: ["https://app.example.com"], AllowedMethods: ["GET", "PUT"] }],
        },
      }),
    );
    expect((await adminClientA.send(new GetBucketCorsCommand({ Bucket: ephemBucket }))).CORSRules).toHaveLength(1);
    await adminClientA.send(new DeleteBucketCorsCommand({ Bucket: ephemBucket }));
    await expect(adminClientA.send(new GetBucketCorsCommand({ Bucket: ephemBucket }))).rejects.toMatchObject({
      $metadata: { httpStatusCode: 404 },
    });

    await adminClientA.send(
      new PutBucketPolicyCommand({
        Bucket: ephemBucket,
        Policy: JSON.stringify({
          Version: "2012-10-17",
          Statement: [{ Effect: "Allow", Principal: "*", Action: "s3:GetObject", Resource: `arn:aws:s3:::${ephemBucket}/*` }],
        }),
      }),
    );
    expect(await adminClientA.send(new GetBucketPolicyCommand({ Bucket: ephemBucket }))).toBeTruthy();
    await adminClientA.send(new DeleteBucketPolicyCommand({ Bucket: ephemBucket }));

    await adminClientA.send(
      new PutObjectTaggingCommand({
        Bucket: ephemBucket,
        Key: "p/z.txt",
        Tagging: { TagSet: [{ Key: "tier", Value: "prod" }] },
      }),
    );
    expect((await adminClientA.send(new GetObjectTaggingCommand({ Bucket: ephemBucket, Key: "p/z.txt" }))).TagSet).toEqual([
      { Key: "tier", Value: "prod" },
    ]);
    await adminClientA.send(new DeleteObjectTaggingCommand({ Bucket: ephemBucket, Key: "p/z.txt" }));
    expect((await adminClientA.send(new GetObjectTaggingCommand({ Bucket: ephemBucket, Key: "p/z.txt" }))).TagSet).toEqual([]);

    await adminClientA.send(
      new PutBucketVersioningCommand({ Bucket: ephemBucket, VersioningConfiguration: { Status: "Enabled" } }),
    );
    expect((await adminClientA.send(new GetBucketVersioningCommand({ Bucket: ephemBucket }))).Status).toBe("Enabled");
    const ver1 = await adminClientA.send(new PutObjectCommand({ Bucket: ephemBucket, Key: "ver.txt", Body: "v1" }));
    const ver2 = await adminClientA.send(new PutObjectCommand({ Bucket: ephemBucket, Key: "ver.txt", Body: "v2" }));
    const versionsPage = await adminClientA.send(new ListObjectVersionsCommand({ Bucket: ephemBucket, Prefix: "ver.txt" }));
    expect(versionsPage.Versions?.length).toBeGreaterThanOrEqual(2);
    // Clean up versioned objects + ephemBucket contents, then test DeleteBucket
    for (const k of ["p/a+1.txt", "p/b 2.txt", "p/sub/c.txt", "p/z.txt"]) {
      await adminClientA.send(new DeleteObjectCommand({ Bucket: ephemBucket, Key: k }));
    }
    await adminClientA.send(new DeleteObjectCommand({ Bucket: ephemBucket, Key: "ver.txt", VersionId: ver1.VersionId }));
    await adminClientA.send(new DeleteObjectCommand({ Bucket: ephemBucket, Key: "ver.txt", VersionId: ver2.VersionId }));
    const ephemLeftovers = await adminClientA.send(new ListObjectVersionsCommand({ Bucket: ephemBucket }));
    for (const v of ephemLeftovers.Versions ?? []) {
      await adminClientA.send(new DeleteObjectCommand({ Bucket: ephemBucket, Key: v.Key!, VersionId: v.VersionId }));
    }
    for (const dm of ephemLeftovers.DeleteMarkers ?? []) {
      await adminClientA.send(new DeleteObjectCommand({ Bucket: ephemBucket, Key: dm.Key!, VersionId: dm.VersionId }));
    }

    await adminClientA.send(
      new PutBucketLifecycleConfigurationCommand({
        Bucket: ephemBucket,
        LifecycleConfiguration: { Rules: [{ ID: "exp", Status: "Enabled", Filter: { Prefix: "tmp/" }, Expiration: { Days: 7 } }] },
      }),
    );
    expect((await adminClientA.send(new GetBucketLifecycleConfigurationCommand({ Bucket: ephemBucket }))).Rules).toHaveLength(1);
    await adminClientA.send(new DeleteBucketLifecycleCommand({ Bucket: ephemBucket }));

    // Unsupported operations must return explicit 501 NotImplemented
    for (const cmd of [
      () => adminClientA.send(new DeleteObjectsCommand({ Bucket: ephemBucket, Delete: { Objects: [{ Key: "none" }] } })),
      () => adminClientA.send(new ListMultipartUploadsCommand({ Bucket: ephemBucket })),
      () => adminClientA.send(new GetObjectAclCommand({ Bucket: bucketDrive, Key: "js/zero.txt" })),
    ]) {
      await expect(cmd()).rejects.toMatchObject({ $metadata: { httpStatusCode: 501 } });
    }

    await adminClientA.send(new DeleteBucketCommand({ Bucket: ephemBucket }));

    // 7. Strict Tenant & Project Isolation + RBAC denial
    expect((await adminClientB.send(new ListBucketsCommand({}))).Buckets).toEqual([]);
    await expect(adminClientB.send(new GetObjectCommand({ Bucket: bucketDrive, Key: "js/zero.txt" }))).rejects.toBeInstanceOf(
      S3ServiceException,
    );
    await expect(proj2ClientA.send(new HeadBucketCommand({ Bucket: bucketDrive }))).rejects.toMatchObject({
      $metadata: { httpStatusCode: 403 },
    });
    await expect(
      roClientA.send(new PutObjectCommand({ Bucket: bucketDrive, Key: "ro.txt", Body: "deny" })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });

    expect(db.state.connections.get(driveConnAId)?.reservedBytes).toBe(0n);
  });

  it("passes real rclone v1.76.1 end-to-end S3 suite (lsd, mkdir, copy, multipart, V1/V2 list, check --download, cat range, deletefile, rmdir)", async () => {
    const workDir = mkdtempSync(path.join(tmpdir(), "buckit-rclone-"));
    try {
      const srcDir = path.join(workDir, "src");
      const dlDir = path.join(workDir, "dl");
      mkdirSync(srcDir, { recursive: true });
      mkdirSync(dlDir, { recursive: true });
      // Wait: write files cleanly inside workDir directly since srcDir was created as subdir
      const zeroPath = path.join(srcDir, "empty.txt");
      const textPath = path.join(srcDir, "notes+1.txt");
      const mpPath = path.join(srcDir, "rclone-mp.bin");
      writeFileSync(zeroPath, Buffer.alloc(0));
      writeFileSync(textPath, "rclone utf-8 content check\nline 2\n");
      const mpBuf = randomBytes(6 * 1024 * 1024); // 6 MiB (> 5 MiB cutoff -> rclone uses real multipart upload)
      writeFileSync(mpPath, mpBuf);

      const containerClient = new S3Client({
        region: "us-east-1",
        endpoint: `http://host.docker.internal:${port}`,
        forcePathStyle: true,
        credentials: { accessKeyId: adminKeyA, secretAccessKey: adminSecretA },
      });
      const containerPresignUrl = await getSignedUrl(
        containerClient,
        new GetObjectCommand({ Bucket: bucketDrive, Key: "js/large-stream.bin" }),
        { expiresIn: 120 },
      );

      const script = [
        "set -eu",
        "rclone lsd buckit:",
        "rclone mkdir buckit:rclone-e2e-bucket",
        "rclone copy /work/src buckit:rclone-e2e-bucket/data --s3-upload-cutoff 5Mi --s3-chunk-size 5Mi",
        "rclone ls buckit:rclone-e2e-bucket/data",
        "rclone ls --s3-list-version 1 buckit:rclone-e2e-bucket/data",
        "rclone lsjson --hash buckit:rclone-e2e-bucket/data",
        "rclone check /work/src buckit:rclone-e2e-bucket/data --download",
        "rclone cat buckit:rclone-e2e-bucket/data/rclone-mp.bin --offset 5242800 --count 8192 > /work/dl/slice.bin",
        "rclone copyurl \"$PRESIGN_URL\" buckit:rclone-e2e-bucket/from-presign.bin --auto-filename=false",
        "rclone deletefile buckit:rclone-e2e-bucket/data/empty.txt",
        "rclone deletefile buckit:rclone-e2e-bucket/data/notes+1.txt",
        "rclone deletefile buckit:rclone-e2e-bucket/data/rclone-mp.bin",
        "rclone deletefile buckit:rclone-e2e-bucket/from-presign.bin",
        "rclone rmdir buckit:rclone-e2e-bucket",
        "echo RCLONE_E2E_OK",
      ].join(" && ");

      const dockerRes = await new Promise<{ status: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(
            "docker",
            [
              "run",
              "--rm",
              "--entrypoint",
              "/bin/sh",
              "--add-host=host.docker.internal:host-gateway",
              "-v",
              `${workDir}:/work`,
              "-e",
              "RCLONE_CONFIG_BUCKIT_TYPE=s3",
              "-e",
              "RCLONE_CONFIG_BUCKIT_PROVIDER=Other",
              "-e",
              `RCLONE_CONFIG_BUCKIT_ACCESS_KEY_ID=${adminKeyA}`,
              "-e",
              `RCLONE_CONFIG_BUCKIT_SECRET_ACCESS_KEY=${adminSecretA}`,
              "-e",
              "RCLONE_CONFIG_BUCKIT_REGION=us-east-1",
              "-e",
              `RCLONE_CONFIG_BUCKIT_ENDPOINT=http://host.docker.internal:${port}`,
              "-e",
              "RCLONE_CONFIG_BUCKIT_FORCE_PATH_STYLE=true",
              "-e",
              `PRESIGN_URL=${containerPresignUrl}`,
              "rclone/rclone:latest",
              "-c",
              script,
            ],
            { stdio: ["ignore", "pipe", "pipe"] },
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
        dockerRes.status,
        `rclone suite failed:\nSTDOUT:\n${dockerRes.stdout}\nSTDERR:\n${dockerRes.stderr}`,
      ).toBe(0);
      expect(dockerRes.stdout).toContain("RCLONE_E2E_OK");

      const sliceBytes = readFileSync(path.join(dlDir, "slice.bin"));
      expect(sliceBytes).toEqual(mpBuf.subarray(5242800, 5242800 + 8192));
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 95_000);

  it("handles concurrent upload/download load with bounded memory growth and slow-consumer stream backpressure", async () => {
    const objectSize = 2 * 1024 * 1024; // 2 MiB across 4 Drive segments each
    const concurrency = 6;

    const payloads = Array.from({ length: concurrency }, (_, idx) => {
      const buf = randomBytes(objectSize);
      return {
        key: `load/concurrent-${idx}.bin`,
        buf,
        sha256: sha256Hex(buf),
      };
    });

    const baselineHeap = process.memoryUsage().heapUsed;
    let peakHeap = baselineHeap;
    const sampler = setInterval(() => {
      peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
    }, 25);

    try {
      // Phase A: Concurrent multi-segment streaming PutObjects
      await Promise.all(
        payloads.map((item) =>
          adminClientA.send(
            new PutObjectCommand({
              Bucket: bucketDrive,
              Key: item.key,
              Body: item.buf,
              ChecksumSHA256: Buffer.from(item.sha256, "hex").toString("base64"),
            }),
          ),
        ),
      );

      // Phase B: Concurrent GetObjects + a slow-consumer backpressure download stream
      const slowKey = payloads[0]!.key;
      const presignedSlow = await getSignedUrl(
        adminClientA,
        new GetObjectCommand({ Bucket: bucketDrive, Key: slowKey }),
        { expiresIn: 120 },
      );

      const slowDownloadPromise = (async () => {
        const resp = await fetch(presignedSlow);
        expect(resp.status).toBe(200);
        const pt = new PassThrough({ highWaterMark: 16 * 1024 });
        const bodyStream = resp.body as ReadableStream<Uint8Array> | null;
        if (!bodyStream) {
          throw new Error("Expected response body stream");
        }
        const reader = bodyStream.getReader();
        const pipeTask = (async () => {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              pt.end();
              break;
            }
            if (!pt.write(value)) {
              await new Promise<void>((r) => pt.once("drain", r));
            }
          }
        })();

        const hash = createHash("sha256");
        let totalRead = 0;
        for await (const chunk of pt) {
          hash.update(chunk as Uint8Array);
          totalRead += (chunk as Uint8Array).byteLength;
          // Periodic backpressure pause
          if (totalRead % (256 * 1024) === 0) {
            await new Promise((r) => setTimeout(r, 5));
          }
          peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
        }
        await pipeTask;
        expect(totalRead).toBe(objectSize);
        expect(hash.digest("hex")).toBe(payloads[0]!.sha256);
      })();

      const fastDownloadsPromise = Promise.all(
        payloads.map(async (item) => {
          const got = await adminClientA.send(
            new GetObjectCommand({ Bucket: bucketDrive, Key: item.key }),
          );
          const downloaded = Buffer.from(await got.Body!.transformToByteArray());
          expect(sha256Hex(downloaded)).toBe(item.sha256);
        }),
      );

      await Promise.all([slowDownloadPromise, fastDownloadsPromise]);
    } finally {
      clearInterval(sampler);
    }

    const heapGrowthMb = (peakHeap - baselineHeap) / (1024 * 1024);
    // Bounded streaming guarantees heap does not balloon proportionally with concurrent disk/stream transfers
    expect(heapGrowthMb).toBeLessThan(128);
    expect(db.state.connections.get(driveConnAId)?.reservedBytes).toBe(0n);
    expect(db.state.connections.get(s3ConnAId)?.reservedBytes).toBe(0n);

    // Metrics recorded across load run
    const prom = telemetry.metrics.renderPrometheusMetrics();
    expect(prom).toContain("buckit_s3_operations_total");
  }, 60_000);
});
