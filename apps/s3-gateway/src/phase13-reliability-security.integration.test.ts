import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Readable, Writable } from "node:stream";
import {
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { EnvKeyManagementProvider, encryptJsonCredential } from "@buckit/crypto";
import {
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
  GoogleDriveTransportError,
  ProviderCredentialResolver,
  type GoogleDriveDataTransport,
  type S3DataTransport,
} from "@buckit/providers";
import { ObjectDataPlaneService, ReconciliationService, StoragePolicyService } from "@buckit/storage";
import {
  AlertService,
  SlidingWindowRateLimiter,
  TimeoutError,
  createServiceTelemetry,
  parseTraceparent,
} from "@buckit/telemetry";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createS3GatewayServer } from "./app.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "s3-gateway-phase13-it", level: "silent", destination });
}

class FaultyDriveTransport implements GoogleDriveDataTransport {
  readonly files = new Map<string, Buffer>();
  failOnCall?: number | undefined;
  failWithError?: Error | undefined;
  calls = 0;
  readonly deletedFiles: string[] = [];

  reset() {
    this.files.clear();
    this.failOnCall = undefined;
    this.failWithError = undefined;
    this.calls = 0;
    this.deletedFiles.length = 0;
  }

  async uploadFileStream(params: {
    accessToken: string;
    name: string;
    stream: Readable;
    abortSignal?: AbortSignal;
  }) {
    const idx = ++this.calls;
    const chunks: Buffer[] = [];
    for await (const c of params.stream) {
      if (params.abortSignal?.aborted) {
        throw new Error("Stream aborted");
      }
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    }
    if (this.failOnCall === idx && this.failWithError) {
      throw this.failWithError;
    }
    const buf = Buffer.concat(chunks);
    const fileId = `gd-p13-${randomUUID()}`;
    this.files.set(fileId, buf);
    return {
      fileId,
      sizeBytes: BigInt(buf.byteLength),
      md5Checksum: createHash("md5").update(buf).digest("hex"),
    };
  }

  downloadFileStream(params: { fileId: string }) {
    const data = this.files.get(params.fileId);
    if (!data) {
      return Promise.reject(new GoogleDriveTransportError("DRIVE_FILE_NOT_FOUND", 404, "missing"));
    }
    return Promise.resolve({
      stream: Readable.from([data]),
      contentLength: BigInt(data.byteLength),
      contentType: "application/octet-stream",
    });
  }

  deleteFile(params: { fileId: string }) {
    this.files.delete(params.fileId);
    this.deletedFiles.push(params.fileId);
    return Promise.resolve();
  }
}

class FaultyS3Transport implements S3DataTransport {
  readonly objects = new Map<string, Buffer>();
  nextError?: Error | undefined;

  async putObjectStream(params: { config: { bucket: string }; key: string; body: Readable | Uint8Array }) {
    if (this.nextError) {
      const err = this.nextError;
      this.nextError = undefined;
      throw err;
    }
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
  getObjectStream(params: { config: { bucket: string }; key: string }) {
    const full = this.objects.get(`${params.config.bucket}/${params.key}`);
    if (!full) return Promise.reject(new Error("NoSuchKey"));
    return Promise.resolve({
      stream: Readable.from([full]),
      contentLength: BigInt(full.byteLength),
      contentType: "application/octet-stream",
    });
  }
  deleteObject(params: { config: { bucket: string }; key: string }) {
    this.objects.delete(`${params.config.bucket}/${params.key}`);
    return Promise.resolve();
  }
}

describe("Phase 13 S3 Gateway Reliability & Security (Fault Injection + Limits + Telemetry)", () => {
  const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");
  const driveTransport = new FaultyDriveTransport();
  const s3Transport = new FaultyS3Transport();
  const telemetry = createServiceTelemetry({ service: "s3-gateway-phase13" });
  const rateLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 50 });

  let simulateDbOutage = false;
  let simulateCommitDbOutage = false;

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
  const alertsEmitted: Array<Record<string, unknown>> = [];

  for (const def of SYSTEM_ROLES) {
    roles.set(def.key, {
      id: randomUUID(),
      key: def.key,
      name: def.name,
      description: def.description,
      permissions: [...def.permissions],
      rank: def.rank,
      isSystem: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  const dbError = () => new Error("FATAL: connection failed to postgres://buckit:supersecretpw@localhost:5433/buckit");

  const db = {
    $transaction: <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
    $executeRaw: () => (simulateDbOutage ? Promise.reject(dbError()) : Promise.resolve(1)),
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
      findUnique: () => Promise.resolve(null),
      findFirst: (args: { where: { organizationId: string; status?: string } }) => {
        const match = [...projects.values()].find(
          (p) =>
            p.organizationId === args.where.organizationId &&
            (args.where.status === undefined || p.status === args.where.status),
        );
        return Promise.resolve(match ?? null);
      },
    },
    s3AccessKey: {
      findUnique: ({ where }: { where: { accessKeyId?: string } }) => {
        const row = where.accessKeyId
          ? [...s3AccessKeys.values()].find((k) => k.accessKeyId === where.accessKeyId)
          : undefined;
        if (!row) return Promise.resolve(null);
        const org = organizations.get(row.organizationId)!;
        return Promise.resolve({
          ...row,
          organization: { id: org.id, name: org.name, slug: org.slug, status: org.status },
          project: null,
        });
      },
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row: S3AccessKey = {
          id: (data["id"] as string | undefined) ?? randomUUID(),
          organizationId: data["organizationId"] as string,
          projectId: null,
          name: data["name"] as string,
          description: null,
          accessKeyId: data["accessKeyId"] as string,
          secretLast4: data["secretLast4"] as string,
          secretVerifierHash: data["secretVerifierHash"] as string,
          secretMaterialEncrypted: data["secretMaterialEncrypted"] as S3AccessKey["secretMaterialEncrypted"],
          encryptionKeyId: data["encryptionKeyId"] as string,
          roleKey: data["roleKey"] as RoleKey,
          status: "ACTIVE",
          expiresAt: null,
          lastUsedAt: null,
          revokedAt: null,
          revokedById: null,
          createdById: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        s3AccessKeys.set(row.id, row);
        return Promise.resolve(row);
      },
      update: ({ where, data }: { where: { id?: string }; data: Record<string, unknown> }) => {
        const row = where.id ? s3AccessKeys.get(where.id) : undefined;
        if (!row) return Promise.resolve(null);
        const updated = { ...row, ...data };
        s3AccessKeys.set(row.id, updated);
        return Promise.resolve(updated);
      },
    },
    storageProviderConnection: {
      findUnique: ({ where }: { where: { id_organizationId?: { id: string } } }) =>
        Promise.resolve(
          where.id_organizationId ? (connections.get(where.id_organizationId.id) ?? null) : null,
        ),
      update: ({ where, data }: { where: { id_organizationId: { id: string } }; data: Record<string, unknown> }) => {
        const c = connections.get(where.id_organizationId.id)!;
        const updated = { ...c, ...data, updatedAt: new Date() };
        connections.set(c.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePool: {
      update: ({ where, data }: { where: { id_organizationId: { id: string } }; data: Record<string, unknown> }) => {
        const p = pools.get(where.id_organizationId.id)!;
        const updated = { ...p, ...data };
        pools.set(p.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePoolMember: {
      update: () => Promise.resolve(null),
    },
    storagePolicy: {
      findUnique: ({ where, include }: { where: { id_organizationId: { id: string } }; include?: unknown }) => {
        const p = policies.get(where.id_organizationId.id);
        if (!p) return Promise.resolve(null);
        if (!include) return Promise.resolve(p);
        const pool = p.preferredPoolId ? pools.get(p.preferredPoolId) : undefined;
        return Promise.resolve({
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
          members: [],
        });
      },
      update: ({ where, data }: { where: { id_organizationId: { id: string } }; data: Record<string, unknown> }) => {
        const p = policies.get(where.id_organizationId.id)!;
        const updated = { ...p, ...data };
        policies.set(p.id, updated);
        return Promise.resolve(updated);
      },
    },
    bucket: {
      findMany: ({ where }: { where: { organizationId?: string; status?: string } }) => {
        if (simulateDbOutage) return Promise.reject(dbError());
        return Promise.resolve(
          [...buckets.values()].filter(
            (b) =>
              (!where.organizationId || b.organizationId === where.organizationId) &&
              (!where.status || b.status === where.status),
          ),
        );
      },
      findUnique: ({ where }: { where: { organizationId_name?: { organizationId: string; name: string }; id_organizationId?: { id: string } } }) => {
        if (where.id_organizationId) {
          return Promise.resolve(buckets.get(where.id_organizationId.id) ?? null);
        }
        if (where.organizationId_name) {
          return Promise.resolve(
            [...buckets.values()].find(
              (b) =>
                b.organizationId === where.organizationId_name!.organizationId &&
                b.name === where.organizationId_name!.name,
            ) ?? null,
          );
        }
        return Promise.resolve(null);
      },
    },
    storageObject: {
      findUnique: ({ where, include }: { where: { bucketId_key?: { bucketId: string; key: string } }; include?: { segments?: unknown } }) => {
        if (!where.bucketId_key) return Promise.resolve(null);
        const obj = [...objects.values()].find(
          (o) => o.bucketId === where.bucketId_key!.bucketId && o.key === where.bucketId_key!.key,
        );
        if (!obj) return Promise.resolve(null);
        if (include?.segments) {
          const segs = [...segments.values()]
            .filter((s) => s.objectId === obj.id && s.isCurrent && s.status === "COMMITTED")
            .sort((a, b) => a.segmentIndex - b.segmentIndex)
            .map((s) => ({ ...s, providerConnection: connections.get(s.providerConnectionId)! }));
          return Promise.resolve({ ...obj, segments: segs });
        }
        return Promise.resolve(obj);
      },
      create: ({ data }: { data: Record<string, unknown> }) => {
        if (simulateCommitDbOutage) return Promise.reject(dbError());
        const row: StorageObject = {
          id: randomUUID(),
          organizationId: data["organizationId"] as string,
          bucketId: data["bucketId"] as string,
          key: data["key"] as string,
          currentVersion: (data["currentVersion"] as bigint) ?? 1n,
          latestVersionId: (data["latestVersionId"] as string | null) ?? null,
          sizeBytes: data["sizeBytes"] as bigint,
          contentType: (data["contentType"] as string) ?? "application/octet-stream",
          etag: (data["etag"] as string | null) ?? null,
          checksumSha256: (data["checksumSha256"] as string | null) ?? null,
          metadata: {},
          tags: {},
          status: "ACTIVE",
          latestUploadOperationId: (data["latestUploadOperationId"] as string | null) ?? null,
          createdById: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        objects.set(row.id, row);
        return Promise.resolve(row);
      },
      update: ({ where, data }: { where: { id_organizationId: { id: string } }; data: Record<string, unknown> }) => {
        if (simulateCommitDbOutage) return Promise.reject(dbError());
        const row = objects.get(where.id_organizationId.id)!;
        const updated = { ...row, ...data, updatedAt: new Date() };
        objects.set(row.id, updated);
        return Promise.resolve(updated);
      },
    },
    objectVersion: {
      count: () => Promise.resolve(0),
      findUnique: () => Promise.resolve(null),
      findFirst: () => Promise.resolve(null),
      findMany: () => Promise.resolve([...objectVersions.values()]),
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: randomUUID(), ...data, createdAt: new Date() } as ObjectVersion;
        objectVersions.set(row.id, row);
        return Promise.resolve(row);
      },
      updateMany: () => Promise.resolve({ count: 0 }),
    },
    uploadOperation: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: randomUUID(),
          abortedAt: null,
          actualBytes: null,
          completedAt: null,
          failureCode: null,
          failureMessage: null,
          idempotencyKey: null,
          createdById: null,
          targetVersion: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        } as unknown as UploadOperation;
        uploads.set(row.id, row);
        return Promise.resolve(row);
      },
      findUnique: ({ where, include }: { where: { id_organizationId: { id: string } }; include?: unknown }) => {
        const row = uploads.get(where.id_organizationId.id);
        if (!row) return Promise.resolve(null);
        return Promise.resolve(
          include
            ? {
                ...row,
                segments: [...segments.values()]
                  .filter((s) => s.uploadOperationId === row.id)
                  .sort((a, b) => a.segmentIndex - b.segmentIndex)
                  .map((s) => ({ ...s, providerConnection: connections.get(s.providerConnectionId)! })),
                storageReservations: [...reservations.values()].filter(
                  (r) => r.uploadOperationId === row.id,
                ),
              }
            : row,
        );
      },
      update: ({ where, data }: { where: { id_organizationId: { id: string } }; data: Record<string, unknown> }) => {
        const row = uploads.get(where.id_organizationId.id)!;
        const updated = { ...row, ...data, updatedAt: new Date() };
        uploads.set(row.id, updated);
        return Promise.resolve(updated);
      },
    },
    multipartUploadPart: {
      findMany: () => Promise.resolve([...multipartParts.values()]),
    },
    objectSegment: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: randomUUID(),
          objectId: null,
          multipartUploadPartId: null,
          partNumber: null,
          byteOffset: 0n,
          remoteObjectKey: null,
          remoteFileId: null,
          remoteEtag: null,
          checksumSha256: null,
          version: null,
          isCurrent: false,
          supersededAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          ...data,
        } as unknown as ObjectSegment;
        segments.set(row.id, row);
        return Promise.resolve(row);
      },
      update: ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = segments.get(where.id)!;
        const updated = { ...row, ...data };
        segments.set(row.id, updated);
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
          isCurrent?: boolean;
          status?: string;
        };
        data: Record<string, unknown>;
      }) => {
        let count = 0;
        for (const [id, s] of segments.entries()) {
          if (
            (where.id === undefined || where.id.in.includes(s.id)) &&
            (where.uploadOperationId === undefined || s.uploadOperationId === where.uploadOperationId) &&
            (where.objectId === undefined || s.objectId === where.objectId) &&
            (where.isCurrent === undefined || s.isCurrent === where.isCurrent) &&
            (where.status === undefined || s.status === where.status)
          ) {
            segments.set(id, { ...s, ...data });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
      findMany: ({
        where,
        include,
      }: {
        where?: {
          objectId?: string;
          isCurrent?: boolean;
          status?: string | { in: string[] };
          OR?: unknown[];
        };
        include?: { providerConnection?: boolean };
      } = {}) => {
        const list = [...segments.values()].filter((s) => {
          if (where?.objectId !== undefined && s.objectId !== where.objectId) return false;
          if (where?.isCurrent !== undefined && s.isCurrent !== where.isCurrent) return false;
          if (where?.status !== undefined) {
            if (typeof where.status === "string" && s.status !== where.status) return false;
            if (typeof where.status === "object" && !where.status.in.includes(s.status)) return false;
          }
          if (where?.OR && s.remoteFileId === null && s.remoteObjectKey === null) return false;
          return true;
        });
        return Promise.resolve(
          include?.providerConnection
            ? list.map((s) => ({ ...s, providerConnection: connections.get(s.providerConnectionId)! }))
            : list,
        );
      },
    },
    storageReservation: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = {
          id: randomUUID(),
          status: "ACTIVE",
          committedAt: null,
          releasedAt: null,
          createdAt: new Date(),
          ...data,
        } as unknown as StorageReservation;
        reservations.set(row.id, row);
        return Promise.resolve(row);
      },
      findUnique: ({ where }: { where: { id_organizationId: { id: string } } }) =>
        Promise.resolve(reservations.get(where.id_organizationId.id) ?? null),
      update: ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const r = reservations.get(where.id)!;
        const updated = { ...r, ...data };
        reservations.set(r.id, updated);
        return Promise.resolve(updated);
      },
      updateMany: ({ where, data }: { where: { id?: string; status?: string }; data: Record<string, unknown> }) => {
        let count = 0;
        for (const [id, r] of reservations.entries()) {
          if ((!where.id || r.id === where.id) && (!where.status || r.status === where.status)) {
            reservations.set(id, { ...r, ...data });
            count += 1;
          }
        }
        return Promise.resolve({ count });
      },
    },
    auditEvent: {
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: randomUUID(), ...data, createdAt: new Date() } as AuditEvent;
        auditEvents.push(row);
        return Promise.resolve(row);
      },
    },
    operationalAlert: {
      findFirst: () => Promise.resolve(null),
      create: ({ data }: { data: Record<string, unknown> }) => {
        alertsEmitted.push(data);
        return Promise.resolve({ id: randomUUID(), ...data });
      },
    },
    reconciliationDeadLetter: {
      findUnique: () => Promise.resolve(null),
      updateMany: () => Promise.resolve({ count: 0 }),
    },
  };

  const prisma = db as unknown as BuckItPrismaClient;
  const alerts = new AlertService({ prisma, logger: createSilentLogger(), metrics: telemetry.metrics });

  let server: ReturnType<typeof createS3GatewayServer>;
  let endpoint: string;
  let client: S3Client;
  const bucketName = "phase13-hardened-bucket";
  let driveConnId: string;
  let orgId: string;

  beforeAll(async () => {
    server = createS3GatewayServer({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      region: "us-east-1",
      driveSegmentSizeBytes: 64 * 1024, // 64 KiB segments for multi-segment fault injection
      s3PartSizeBytes: 64 * 1024,
      maxObjectSizeBytes: 256n * 1024n, // 256 KiB cap for fast tests
      maxPartSizeBytes: 128n * 1024n, // 128 KiB part cap
      maxMultipartParts: 10,
      uploadConcurrency: 1,
      driveDataTransport: driveTransport,
      s3DataTransport: s3Transport,
      rateLimiter,
      telemetry,
      alerts,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  beforeEach(async () => {
    simulateDbOutage = false;
    simulateCommitDbOutage = false;
    driveTransport.reset();
    s3Transport.objects.clear();
    s3Transport.nextError = undefined;
    rateLimiter.clear();
    organizations.clear();
    projects.clear();
    memberships.length = 0;
    s3AccessKeys.clear();
    connections.clear();
    pools.clear();
    poolMembers.length = 0;
    policies.clear();
    policyMembers.length = 0;
    buckets.clear();
    objects.clear();
    objectVersions.clear();
    segments.clear();
    uploads.clear();
    multipartParts.clear();
    reservations.clear();
    auditEvents.length = 0;
    alertsEmitted.length = 0;

    orgId = randomUUID();
    const projId = randomUUID();
    const userId = randomUUID();
    driveConnId = randomUUID();
    const poolId = randomUUID();
    const policyId = randomUUID();
    const now = new Date();

    organizations.set(orgId, {
      id: orgId,
      name: "Hardened Org",
      slug: "hardened-org",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    projects.set(projId, {
      id: projId,
      organizationId: orgId,
      name: "Proj",
      slug: "proj",
      description: null,
      status: "ACTIVE",
      createdById: userId,
      createdAt: now,
      updatedAt: now,
    });
    memberships.push({
      id: randomUUID(),
      organizationId: orgId,
      userId,
      roleId: roles.get("ADMIN")!.id,
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });

    const driveCred = await encryptJsonCredential(
      kms,
      { accessToken: "drv-tok", refreshToken: "drv-rt" },
      `provider-conn:${orgId}:${driveConnId}`,
    );
    connections.set(driveConnId, {
      id: driveConnId,
      organizationId: orgId,
      projectId: null,
      name: "Drive Segment Store",
      providerType: "GOOGLE_DRIVE",
      status: "CONNECTED",
      publicConfig: { googleAccountEmail: "drv@hardened.test", scopes: [] },
      credentialsEncrypted: driveCred,
      encryptionKeyId: "k1",
      tokenExpiresAt: new Date(now.getTime() + 3600_000),
      quotaTotalBytes: 10n * 1024n * 1024n,
      quotaUsedBytes: 0n,
      quotaAvailableBytes: 10n * 1024n * 1024n,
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
    pools.set(poolId, {
      id: poolId,
      organizationId: orgId,
      projectId: null,
      name: "Drive Pool",
      allocationPolicy: "MOST_AVAILABLE",
      status: "ACTIVE",
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      roundRobinCursor: 0,
      createdById: userId,
      createdAt: now,
      updatedAt: now,
    });
    poolMembers.push({
      id: randomUUID(),
      organizationId: orgId,
      poolId,
      providerConnectionId: driveConnId,
      priority: 1,
      weight: 1,
      status: "ACTIVE",
      lastAllocatedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    policies.set(policyId, {
      id: policyId,
      organizationId: orgId,
      projectId: null,
      name: "Default",
      description: null,
      isDefault: true,
      mode: "PREFERRED_POOL",
      allocationPolicy: "MOST_AVAILABLE",
      pinnedProviderConnectionId: null,
      preferredPoolId: poolId,
      quotaStaleAfterSeconds: 3600,
      minFreeReserveBytes: 0n,
      allowStaleQuota: true,
      failurePolicy: "FALLBACK_TO_SECONDARY",
      roundRobinCursor: 0,
      createdById: null,
      createdAt: now,
      updatedAt: now,
    });
    buckets.set("b1", {
      id: "b1",
      organizationId: orgId,
      projectId: projId,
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
    const created = await keyService.createAccessKey(
      { userId, sessionId: "s", email: "ops@hardened.test", name: "Ops" } satisfies AuthenticatedActor,
      orgId,
      { name: "ops-key", roleKey: "ADMIN" },
    );

    client = new S3Client({
      region: "us-east-1",
      endpoint,
      forcePathStyle: true,
      maxAttempts: 1,
      credentials: {
        accessKeyId: created.accessKey.accessKeyId,
        secretAccessKey: created.secretAccessKey,
      },
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  });

  it("handles partial writes cleanly: purges segment 1 on segment 2 failure and never marks object ACTIVE", async () => {
    driveTransport.failOnCall = 2;
    driveTransport.failWithError = new GoogleDriveTransportError("DRIVE_OUTAGE", 503, "Segment 2 failed");

    const payload = randomBytes(100 * 1024); // Spans 2 x 64 KiB segments
    await expect(
      client.send(new PutObjectCommand({ Bucket: bucketName, Key: "partial.bin", Body: payload })),
    ).rejects.toBeInstanceOf(S3ServiceException);

    // Segment 1 was uploaded then deleted cleanly on partial write failure!
    expect(driveTransport.deletedFiles).toHaveLength(1);
    expect(driveTransport.files.size).toBe(0);
    expect(objects.size).toBe(0);
    expect(connections.get(driveConnId)?.reservedBytes).toBe(0n);

    await expect(
      client.send(new HeadObjectCommand({ Bucket: bucketName, Key: "partial.bin" })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 404 } });
  });

  it("never marks object complete on provider timeout, OAuth revocation, or database commit outage (with zero secret leaks)", async () => {
    // 1. Provider timeout
    driveTransport.failOnCall = 1;
    driveTransport.failWithError = new TimeoutError("gdrive.upload", 3000);
    await expect(
      client.send(new PutObjectCommand({ Bucket: bucketName, Key: "timeout.bin", Body: Buffer.from("abc") })),
    ).rejects.toBeInstanceOf(S3ServiceException);
    expect(objects.size).toBe(0);

    // 2. OAuth revocation
    driveTransport.calls = 0;
    driveTransport.failOnCall = 1;
    driveTransport.failWithError = new GoogleDriveTransportError(
      "OAUTH_REVOKED",
      401,
      "Refresh token revoked",
    );
    await expect(
      client.send(new PutObjectCommand({ Bucket: bucketName, Key: "revoked.bin", Body: Buffer.from("abc") })),
    ).rejects.toBeInstanceOf(S3ServiceException);
    expect(objects.size).toBe(0);

    // 3. Database outage at commit time -> remote file purged & zero Postgres URL leaked
    driveTransport.failOnCall = undefined;
    simulateCommitDbOutage = true;
    await expect(
      client.send(new PutObjectCommand({ Bucket: bucketName, Key: "db-commit-fail.bin", Body: Buffer.from("abc") })),
    ).rejects.toBeInstanceOf(S3ServiceException);
    expect(driveTransport.files.size).toBe(0);
    expect(objects.size).toBe(0);

    // 4. Read database outage -> sanitized 500 without leaking supersecretpw
    simulateCommitDbOutage = false;
    simulateDbOutage = true;
    try {
      await client.send(new ListBucketsCommand({}));
      throw new Error("Expected DB error");
    } catch (err) {
      const s3Err = err as S3ServiceException;
      expect(s3Err.$metadata.httpStatusCode).toBe(500);
      expect(JSON.stringify(s3Err)).not.toContain("supersecretpw");
    }
  });

  it("handles duplicate PutObject requests cleanly without orphan segments or leaked reservations", async () => {
    await client.send(
      new PutObjectCommand({ Bucket: bucketName, Key: "dup.txt", Body: Buffer.from("first-body") }),
    );
    await client.send(
      new PutObjectCommand({ Bucket: bucketName, Key: "dup.txt", Body: Buffer.from("second-body") }),
    );

    const got = await client.send(new GetObjectCommand({ Bucket: bucketName, Key: "dup.txt" }));
    expect(await got.Body!.transformToString()).toBe("second-body");
    expect(objects.size).toBe(1);
    expect(connections.get(driveConnId)?.reservedBytes).toBe(0n);

    // Reconciliation purges the superseded first-body provider file cleanly
    const recon = new ReconciliationService({
      prisma,
      dataPlane: new ObjectDataPlaneService({
        prisma,
        policyService: new StoragePolicyService({ prisma }),
      }),
      credentialResolver: new ProviderCredentialResolver({ prisma, kms }),
      driveTransport,
      s3Transport,
      logger: createSilentLogger(),
    });
    const orphanRes = await recon.cleanupOrphanProviderFiles({ organizationId: orgId });
    expect(orphanRes.purgedCount).toBe(1);
    expect(driveTransport.files.size).toBe(1);
  });

  it("enforces upload size limits, multipart part limits, rate limiting, and exposes /metrics + traceparent", async () => {
    // 1. Upload exceeding maxObjectSizeBytes (256 KiB) -> 400 EntityTooLarge
    const tooLargeBody = randomBytes(300 * 1024);
    await expect(
      client.send(new PutObjectCommand({ Bucket: bucketName, Key: "huge.bin", Body: tooLargeBody })),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 400 }, name: "EntityTooLarge" });
    expect(driveTransport.files.size).toBe(0);

    // 2. Multipart part exceeding maxPartSizeBytes (128 KiB) & partNumber exceeding maxMultipartParts (10)
    const createMp = await client.send(
      new CreateMultipartUploadCommand({ Bucket: bucketName, Key: "mp.bin" }),
    );
    await expect(
      client.send(
        new UploadPartCommand({
          Bucket: bucketName,
          Key: "mp.bin",
          UploadId: createMp.UploadId!,
          PartNumber: 1,
          Body: randomBytes(150 * 1024),
        }),
      ),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 400 }, name: "EntityTooLarge" });

    await expect(
      client.send(
        new UploadPartCommand({
          Bucket: bucketName,
          Key: "mp.bin",
          UploadId: createMp.UploadId!,
          PartNumber: 11,
          Body: Buffer.from("small"),
        }),
      ),
    ).rejects.toMatchObject({ $metadata: { httpStatusCode: 400 }, name: "InvalidArgument" });

    // 3. Rate limiter -> exhaust remaining burst capacity up to 50 and trigger SlowDown
    for (let i = 0; i < 50; i += 1) {
      await rateLimiter.consume(`org:${orgId}`, 1);
    }
    await expect(client.send(new ListBucketsCommand({}))).rejects.toMatchObject({
      $metadata: { httpStatusCode: 503 },
      name: "SlowDown",
    });
    expect(alertsEmitted.some((a) => a["category"] === "RATE_LIMIT")).toBe(true);

    // 4. Traceparent propagation + Prometheus /metrics
    const incomingTrace = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const metricsRes = await fetch(`${endpoint}/metrics`, {
      headers: { traceparent: incomingTrace },
    });
    expect(metricsRes.status).toBe(200);
    const respTrace = parseTraceparent(metricsRes.headers.get("traceparent") ?? undefined);
    expect(respTrace?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    const promText = await metricsRes.text();
    expect(promText).toContain("buckit_s3_operations_total");
    expect(promText).toContain("buckit_upload_limit_rejections_total");
    expect(promText).toContain("buckit_rate_limit_rejections_total");
  });
});
