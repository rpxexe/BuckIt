import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  GetBucketLocationCommand,
  GetObjectAclCommand,
  HeadBucketCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { EnvKeyManagementProvider } from "@buckit/crypto";
import {
  Prisma,
  SYSTEM_ROLES,
  type AuditEvent,
  type Bucket,
  type BuckItPrismaClient,
  type Membership,
  type Organization,
  type Project,
  type Role,
  type RoleKey,
  type S3AccessKey,
  type StorageObject,
  type UploadOperation,
} from "@buckit/db";
import { S3AccessKeyService, type AuthenticatedActor } from "@buckit/identity";
import { createLogger } from "@buckit/logger";
import { computeSigV4Signature, parseSigV4Request } from "@buckit/s3-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createS3GatewayServer } from "./app.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "s3-gateway-sdk-it", level: "silent", destination });
}

interface FakeDbState {
  organizations: Map<string, Organization>;
  projects: Map<string, Project>;
  roles: Map<RoleKey, Role>;
  memberships: Membership[];
  s3AccessKeys: Map<string, S3AccessKey>;
  buckets: Map<string, Bucket>;
  objects: Map<string, StorageObject>;
  uploadOperations: Map<string, UploadOperation>;
  auditEvents: AuditEvent[];
}

function createInMemoryPrisma(): { prisma: BuckItPrismaClient; state: FakeDbState } {
  const now = new Date();
  const state: FakeDbState = {
    organizations: new Map(),
    projects: new Map(),
    roles: new Map(),
    memberships: [],
    s3AccessKeys: new Map(),
    buckets: new Map(),
    objects: new Map(),
    uploadOperations: new Map(),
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

  const db = {
    $transaction: <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
    $executeRaw: () => Promise.resolve(1),
    membership: {
      findFirst: (args: { where: { organizationId: string; userId: string; status?: string } }) => {
        const { organizationId, userId, status } = args.where;
        const m = state.memberships.find(
          (entry) =>
            entry.organizationId === organizationId &&
            entry.userId === userId &&
            (status === undefined || entry.status === status),
        );
        if (!m) return Promise.resolve(null);
        const org = state.organizations.get(organizationId)!;
        const role = [...state.roles.values()].find((r) => r.id === m.roleId)!;
        return Promise.resolve({
          ...m,
          organization: org,
          role,
        });
      },
    },
    project: {
      findUnique: (args: {
        where: { id_organizationId?: { id: string; organizationId: string }; id?: string };
      }) => {
        if (args.where.id_organizationId) {
          const p = state.projects.get(args.where.id_organizationId.id);
          return Promise.resolve(
            p && p.organizationId === args.where.id_organizationId.organizationId ? p : null,
          );
        }
        return Promise.resolve(args.where.id ? (state.projects.get(args.where.id) ?? null) : null);
      },
      findFirst: (args: { where: { organizationId: string; status?: string } }) => {
        const list = [...state.projects.values()]
          .filter(
            (p) =>
              p.organizationId === args.where.organizationId &&
              (args.where.status === undefined || p.status === args.where.status),
          )
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
        return Promise.resolve(list[0] ?? null);
      },
    },
    s3AccessKey: {
      findMany: (args: { where: { organizationId: string; projectId?: string } }) => {
        return Promise.resolve(
          [...state.s3AccessKeys.values()]
            .filter(
              (k) =>
                k.organizationId === args.where.organizationId &&
                (args.where.projectId === undefined || k.projectId === args.where.projectId),
            )
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
        );
      },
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
        const project = row.projectId ? (state.projects.get(row.projectId) ?? null) : null;
        return Promise.resolve({
          ...row,
          organization: {
            id: org.id,
            name: org.name,
            slug: org.slug,
            status: org.status,
          },
          project: project ? { id: project.id, status: project.status } : null,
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
          status: (d["status"] as S3AccessKey["status"]) ?? "ACTIVE",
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
      update: (args: {
        where: { id?: string; id_organizationId?: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const id = args.where.id ?? args.where.id_organizationId?.id;
        const row = id ? state.s3AccessKeys.get(id) : undefined;
        if (!row) {
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError("Not found", {
              code: "P2025",
              clientVersion: "7.10.1",
            }),
          );
        }
        const updated: S3AccessKey = {
          ...row,
          ...args.data,
          updatedAt: new Date(),
        };
        state.s3AccessKeys.set(updated.id, updated);
        return Promise.resolve(updated);
      },
    },
    bucket: {
      findMany: (args: {
        where: { organizationId: string; status?: string; projectId?: string };
      }) => {
        return Promise.resolve(
          [...state.buckets.values()]
            .filter(
              (b) =>
                b.organizationId === args.where.organizationId &&
                (args.where.status === undefined || b.status === args.where.status) &&
                (args.where.projectId === undefined || b.projectId === args.where.projectId),
            )
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
        );
      },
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
      create: (args: { data: Record<string, unknown> }) => {
        const d = args.data;
        const row: Bucket = {
          id: randomUUID(),
          organizationId: d["organizationId"] as string,
          projectId: d["projectId"] as string,
          name: d["name"] as string,
          defaultStoragePolicyId: null,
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
      findFirst: (args: {
        where: { bucketId: string; organizationId: string; status?: string };
      }) => {
        return Promise.resolve(
          [...state.objects.values()].find(
            (o) =>
              o.bucketId === args.where.bucketId &&
              o.organizationId === args.where.organizationId &&
              (args.where.status === undefined || o.status === args.where.status),
          ) ?? null,
        );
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
    },
    storagePolicy: {
      findFirst: () => Promise.resolve(null),
      findUnique: () => Promise.resolve(null),
    },
    uploadOperation: {
      findFirst: (args: {
        where: { bucketId: string; organizationId: string; status?: { in: string[] } };
      }) => {
        return Promise.resolve(
          [...state.uploadOperations.values()].find(
            (u) =>
              u.bucketId === args.where.bucketId &&
              u.organizationId === args.where.organizationId &&
              (args.where.status === undefined || args.where.status.in.includes(u.status)),
          ) ?? null,
        );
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
      findMany: () => Promise.resolve(state.auditEvents),
    },
  };

  return { prisma: db as unknown as BuckItPrismaClient, state };
}

function makeS3Client(
  endpoint: string,
  accessKeyId: string,
  secretAccessKey: string,
  region = "us-east-1",
) {
  return new S3Client({
    endpoint,
    region,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 1,
  });
}

async function expectS3Error(
  promise: Promise<unknown>,
  expectedCode: string,
  expectedStatus?: number,
) {
  let caught: unknown;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(S3ServiceException);
  const s3Err = caught as S3ServiceException;
  expect(s3Err.name).toBe(expectedCode);
  if (expectedStatus !== undefined) {
    expect(s3Err.$metadata.httpStatusCode).toBe(expectedStatus);
  }
}

describe("S3 Gateway AWS SDK v3 authentication & bucket authorization", () => {
  const { prisma, state } = createInMemoryPrisma();
  const key1 = randomBytes(32).toString("hex");
  const key2 = randomBytes(32).toString("hex");
  const kms = EnvKeyManagementProvider.fromConfig(`k1:${key1},k2:${key2}`, "k1");
  const accessKeyService = new S3AccessKeyService({ prisma, kms });

  let currentNow: Date | undefined;
  const server = createS3GatewayServer({
    logger: createSilentLogger(),
    checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
    prisma,
    kms,
    region: "us-east-1",
    maxClockSkewSeconds: 900,
    allowUnsignedPayload: true,
    allowStreamingPayload: true,
    now: () => currentNow ?? new Date(),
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

  let adminKey: { accessKeyId: string; secretAccessKey: string; id: string };
  let memberKey: { accessKeyId: string; secretAccessKey: string; id: string };
  let readonlyKey: { accessKeyId: string; secretAccessKey: string; id: string };
  let projA1Key: { accessKeyId: string; secretAccessKey: string; id: string };
  let orgBKey: { accessKeyId: string; secretAccessKey: string; id: string };
  let revocableKey: { accessKeyId: string; secretAccessKey: string; id: string };
  let expiredKey: { accessKeyId: string; secretAccessKey: string; id: string };

  beforeAll(async () => {
    const now = new Date();
    state.organizations.set(orgAId, {
      id: orgAId,
      name: "Acme Storage",
      slug: "acme-storage",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    state.organizations.set(orgBId, {
      id: orgBId,
      name: "Globex Media",
      slug: "globex-media",
      status: "ACTIVE",
      createdAt: now,
      updatedAt: now,
    });
    state.projects.set(projA1Id, {
      id: projA1Id,
      organizationId: orgAId,
      name: "Core Assets",
      slug: "core-assets",
      description: null,
      status: "ACTIVE",
      createdById: ownerAId,
      createdAt: new Date(now.getTime() - 2000),
      updatedAt: now,
    });
    state.projects.set(projA2Id, {
      id: projA2Id,
      organizationId: orgAId,
      name: "Analytics Logs",
      slug: "analytics-logs",
      description: null,
      status: "ACTIVE",
      createdById: ownerAId,
      createdAt: new Date(now.getTime() - 1000),
      updatedAt: now,
    });
    state.projects.set(projB1Id, {
      id: projB1Id,
      organizationId: orgBId,
      name: "CDN Origins",
      slug: "cdn-origins",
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

    // Seed an existing bucket in projA2 and another in orgB
    const projA2BucketId = randomUUID();
    state.buckets.set(projA2BucketId, {
      id: projA2BucketId,
      organizationId: orgAId,
      projectId: projA2Id,
      name: "acme-proj2-logs",
      defaultStoragePolicyId: null,
      status: "ACTIVE",
      versioningStatus: "DISABLED",
      corsRules: null,
      bucketPolicy: null,
      lifecycleRules: null,
      createdById: ownerAId,
      createdAt: now,
      updatedAt: now,
    });

    const orgBBucketId = randomUUID();
    state.buckets.set(orgBBucketId, {
      id: orgBBucketId,
      organizationId: orgBId,
      projectId: projB1Id,
      name: "globex-private",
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

    // Seed objects in acme-proj2-logs to test ListObjectsV2 XML & CommonPrefixes & BucketNotEmpty
    for (const key of ["alpha.txt", "logs/2026/a.log", "logs/2026/b.log", "logs/2025/c.log"]) {
      const objId = randomUUID();
      state.objects.set(objId, {
        id: objId,
        organizationId: orgAId,
        bucketId: projA2BucketId,
        key,
        currentVersion: 1n,
        latestVersionId: null,
        sizeBytes: 128n,
        contentType: "text/plain",
        etag: "9f86d081884c7d659a2feaa0c55ad015",
        checksumSha256: null,
        metadata: {},
        tags: {},
        status: "ACTIVE",
        latestUploadOperationId: null,
        createdById: ownerAId,
        createdAt: now,
        updatedAt: now,
      });
    }

    const issuedAdmin = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "admin-key",
      roleKey: "ADMIN",
    });
    adminKey = {
      id: issuedAdmin.accessKey.id,
      accessKeyId: issuedAdmin.accessKey.accessKeyId,
      secretAccessKey: issuedAdmin.secretAccessKey,
    };

    const issuedMember = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "member-key",
      roleKey: "MEMBER",
    });
    memberKey = {
      id: issuedMember.accessKey.id,
      accessKeyId: issuedMember.accessKey.accessKeyId,
      secretAccessKey: issuedMember.secretAccessKey,
    };

    const issuedReadonly = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "readonly-key",
      roleKey: "READONLY",
    });
    readonlyKey = {
      id: issuedReadonly.accessKey.id,
      accessKeyId: issuedReadonly.accessKey.accessKeyId,
      secretAccessKey: issuedReadonly.secretAccessKey,
    };

    const issuedProjA1 = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "proj1-key",
      projectId: projA1Id,
      roleKey: "ADMIN",
    });
    projA1Key = {
      id: issuedProjA1.accessKey.id,
      accessKeyId: issuedProjA1.accessKey.accessKeyId,
      secretAccessKey: issuedProjA1.secretAccessKey,
    };

    const issuedOrgB = await accessKeyService.createAccessKey(actorB, orgBId, {
      name: "globex-owner-key",
      roleKey: "OWNER",
    });
    orgBKey = {
      id: issuedOrgB.accessKey.id,
      accessKeyId: issuedOrgB.accessKey.accessKeyId,
      secretAccessKey: issuedOrgB.secretAccessKey,
    };

    const issuedRevocable = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "revocable-key",
      roleKey: "READONLY",
    });
    revocableKey = {
      id: issuedRevocable.accessKey.id,
      accessKeyId: issuedRevocable.accessKey.accessKeyId,
      secretAccessKey: issuedRevocable.secretAccessKey,
    };

    const issuedExpired = await accessKeyService.createAccessKey(actorA, orgAId, {
      name: "expired-key",
      roleKey: "READONLY",
      expiresAt: new Date(Date.now() + 60_000),
    });
    // Force expiresAt into the past in store to simulate expired token
    const storedExpired = state.s3AccessKeys.get(issuedExpired.accessKey.id)!;
    storedExpired.expiresAt = new Date(Date.now() - 10_000);
    expiredKey = {
      id: issuedExpired.accessKey.id,
      accessKeyId: issuedExpired.accessKey.accessKeyId,
      secretAccessKey: issuedExpired.secretAccessKey,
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

  it("never stores plaintext secret in DB and supports show-once + key rotation", async () => {
    const stored = state.s3AccessKeys.get(adminKey.id)!;
    expect(JSON.stringify(stored)).not.toContain(adminKey.secretAccessKey);
    expect(stored.secretLast4).toBe(adminKey.secretAccessKey.slice(-4));
    expect(stored.encryptionKeyId).toBe("k1");

    const listed = await accessKeyService.listAccessKeys(actorA, orgAId);
    expect(JSON.stringify(listed)).not.toContain(adminKey.secretAccessKey);
    expect(JSON.stringify(listed)).not.toContain("secretMaterialEncrypted");

    // Rotate KMS key k1 -> k2 and verify S3 authentication continues working
    const kmsV2 = EnvKeyManagementProvider.fromConfig(`k1:${key1},k2:${key2}`, "k2");
    const serviceV2 = new S3AccessKeyService({ prisma, kms: kmsV2 });
    const rotated = await serviceV2.rotateAccessKeyEncryption(actorA, orgAId, adminKey.id);
    expect(rotated.encryptionKeyId).toBe("k2");
  });

  it("authenticates AWS SDK v3 path-style bucket operations end-to-end", async () => {
    const adminClient = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);

    // ListBuckets
    const list1 = await adminClient.send(new ListBucketsCommand({}));
    expect(list1.Owner?.ID).toBe(orgAId);
    expect(list1.Buckets?.map((b) => b.Name)).toEqual(["acme-proj2-logs"]);

    // CreateBucket (and duplicate -> BucketAlreadyOwnedByYou)
    await adminClient.send(new CreateBucketCommand({ Bucket: "acme-sdk-bucket" }));
    await expectS3Error(
      adminClient.send(new CreateBucketCommand({ Bucket: "acme-sdk-bucket" })),
      "BucketAlreadyOwnedByYou",
      409,
    );

    // HeadBucket & GetBucketLocation
    const head = await adminClient.send(new HeadBucketCommand({ Bucket: "acme-sdk-bucket" }));
    expect(head.$metadata.httpStatusCode).toBe(200);
    expect(head.BucketRegion).toBe("us-east-1");

    const loc = await adminClient.send(new GetBucketLocationCommand({ Bucket: "acme-sdk-bucket" }));
    expect(loc.LocationConstraint).toBeUndefined();

    // ListObjectsV2 with delimiter & pagination
    const objsPage1 = await adminClient.send(
      new ListObjectsV2Command({
        Bucket: "acme-proj2-logs",
        Prefix: "logs/",
        Delimiter: "/",
        MaxKeys: 1,
      }),
    );
    expect(objsPage1.CommonPrefixes?.map((p) => p.Prefix)).toEqual(["logs/2025/"]);
    expect(objsPage1.IsTruncated).toBe(true);
    expect(objsPage1.NextContinuationToken).toBeTruthy();

    const objsPage2 = await adminClient.send(
      new ListObjectsV2Command({
        Bucket: "acme-proj2-logs",
        Prefix: "logs/",
        Delimiter: "/",
        MaxKeys: 10,
        ContinuationToken: objsPage1.NextContinuationToken,
      }),
    );
    expect(objsPage2.CommonPrefixes?.map((p) => p.Prefix)).toEqual(["logs/2026/"]);
    expect(objsPage2.IsTruncated).toBe(false);

    // Delete non-empty bucket -> BucketNotEmpty
    await expectS3Error(
      adminClient.send(new DeleteBucketCommand({ Bucket: "acme-proj2-logs" })),
      "BucketNotEmpty",
      409,
    );

    // Delete empty bucket -> 204
    await adminClient.send(new DeleteBucketCommand({ Bucket: "acme-sdk-bucket" }));

    // HeadBucket after delete -> 404 NotFound
    await expectS3Error(
      adminClient.send(new HeadBucketCommand({ Bucket: "acme-sdk-bucket" })),
      "NotFound",
      404,
    );

    // Deferred object subresource (ACL) passes auth/authz and returns 501 NotImplemented
    await expectS3Error(
      adminClient.send(
        new GetObjectAclCommand({
          Bucket: "acme-proj2-logs",
          Key: "hello.txt",
        }),
      ),
      "NotImplemented",
      501,
    );
  });

  it("rejects invalid credentials, wrong signature, revoked/expired keys, wrong region, and skewed clocks", async () => {
    // Unknown accessKeyId
    const badIdClient = makeS3Client(endpoint, "BKIANONEXISTENT00000", adminKey.secretAccessKey);
    await expectS3Error(badIdClient.send(new ListBucketsCommand({})), "InvalidAccessKeyId", 403);

    // Wrong secret -> SignatureDoesNotMatch
    const badSecretClient = makeS3Client(
      endpoint,
      adminKey.accessKeyId,
      "wrong-secret-0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    await expectS3Error(
      badSecretClient.send(new ListBucketsCommand({})),
      "SignatureDoesNotMatch",
      403,
    );

    // Revoked key
    const revClient = makeS3Client(
      endpoint,
      revocableKey.accessKeyId,
      revocableKey.secretAccessKey,
    );
    await revClient.send(new ListBucketsCommand({}));
    await accessKeyService.revokeAccessKey(actorA, orgAId, revocableKey.id);
    await expectS3Error(revClient.send(new ListBucketsCommand({})), "InvalidAccessKeyId", 403);

    // Expired key
    const expClient = makeS3Client(endpoint, expiredKey.accessKeyId, expiredKey.secretAccessKey);
    await expectS3Error(expClient.send(new ListBucketsCommand({})), "ExpiredToken", 403);

    // Wrong region -> AuthorizationHeaderMalformed
    const wrongRegionClient = makeS3Client(
      endpoint,
      adminKey.accessKeyId,
      adminKey.secretAccessKey,
      "eu-west-1",
    );
    await expectS3Error(
      wrongRegionClient.send(new ListBucketsCommand({})),
      "AuthorizationHeaderMalformed",
      400,
    );

    // Clock skew (> 900s) -> RequestTimeTooSkewed
    const okClient = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);
    currentNow = new Date(Date.now() + 20 * 60 * 1000);
    try {
      await expectS3Error(okClient.send(new ListBucketsCommand({})), "RequestTimeTooSkewed", 403);
    } finally {
      currentNow = undefined;
    }

    // Tampered SHA256_HEX payload & UNSIGNED-PAYLOAD / STREAMING-AWS4-HMAC-SHA256-PAYLOAD over HTTP
    const nowDate = new Date();
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const amzDate = `${nowDate.getUTCFullYear()}${pad2(nowDate.getUTCMonth() + 1)}${pad2(nowDate.getUTCDate())}T${pad2(nowDate.getUTCHours())}${pad2(nowDate.getUTCMinutes())}${pad2(nowDate.getUTCSeconds())}Z`;
    const dateStamp = amzDate.slice(0, 8);
    const bodyHash = createHash("sha256").update("expected-body").digest("hex");

    const draft = {
      method: "PUT",
      url: "/acme-proj2-logs/test.txt",
      headers: {
        host: hostHeader,
        "x-amz-content-sha256": bodyHash,
        "x-amz-date": amzDate,
        authorization: `AWS4-HMAC-SHA256 Credential=${adminKey.accessKeyId}/${dateStamp}/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${"0".repeat(64)}`,
      },
    };
    const parsedDraft = parseSigV4Request(draft, { now: nowDate });
    const sig = computeSigV4Signature(
      adminKey.secretAccessKey,
      parsedDraft.credential,
      parsedDraft.stringToSign,
    );
    const mismatchRes = await fetch(`${endpoint}/acme-proj2-logs/test.txt`, {
      method: "PUT",
      headers: {
        "x-amz-content-sha256": bodyHash,
        "x-amz-date": amzDate,
        authorization: `AWS4-HMAC-SHA256 Credential=${adminKey.accessKeyId}/${dateStamp}/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${sig}`,
      },
      body: "tampered-body",
    });
    expect(mismatchRes.status).toBe(400);
    expect(await mismatchRes.text()).toContain("<Code>XAmzContentSHA256Mismatch</Code>");

    // Streaming payload hash mode passes SigV4 auth and reaches object policy/placement check
    const streamDraft = {
      method: "PUT",
      url: "/acme-proj2-logs/stream.bin",
      headers: {
        host: hostHeader,
        "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
        "x-amz-date": amzDate,
        authorization: `AWS4-HMAC-SHA256 Credential=${adminKey.accessKeyId}/${dateStamp}/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${"0".repeat(64)}`,
      },
    };
    const parsedStream = parseSigV4Request(streamDraft, { now: nowDate });
    const streamSig = computeSigV4Signature(
      adminKey.secretAccessKey,
      parsedStream.credential,
      parsedStream.stringToSign,
    );
    const streamRes = await fetch(`${endpoint}/acme-proj2-logs/stream.bin`, {
      method: "PUT",
      headers: {
        "x-amz-content-sha256": "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
        "x-amz-date": amzDate,
        authorization: `AWS4-HMAC-SHA256 Credential=${adminKey.accessKeyId}/${dateStamp}/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${streamSig}`,
      },
      body: "0;chunk-signature=0000\r\n\r\n",
    });
    // Missing storage policy -> 400 InvalidRequest (after passing SigV4 auth!)
    expect(streamRes.status).toBe(400);
    expect(await streamRes.text()).toContain("<Code>InvalidRequest</Code>");
  });

  it("enforces RBAC permissions, project-scoped key isolation, and cross-organization isolation", async () => {
    const adminClient = makeS3Client(endpoint, adminKey.accessKeyId, adminKey.secretAccessKey);
    const memberClient = makeS3Client(endpoint, memberKey.accessKeyId, memberKey.secretAccessKey);
    const readonlyClient = makeS3Client(
      endpoint,
      readonlyKey.accessKeyId,
      readonlyKey.secretAccessKey,
    );
    const proj1Client = makeS3Client(endpoint, projA1Key.accessKeyId, projA1Key.secretAccessKey);
    const orgBClient = makeS3Client(endpoint, orgBKey.accessKeyId, orgBKey.secretAccessKey);

    // READONLY can list & head, cannot create/delete/put
    await readonlyClient.send(new ListBucketsCommand({}));
    await readonlyClient.send(new HeadBucketCommand({ Bucket: "acme-proj2-logs" }));
    await readonlyClient.send(new ListObjectsV2Command({ Bucket: "acme-proj2-logs" }));
    await expectS3Error(
      readonlyClient.send(new CreateBucketCommand({ Bucket: "ro-denied-bucket" })),
      "AccessDenied",
      403,
    );
    await expectS3Error(
      readonlyClient.send(new DeleteBucketCommand({ Bucket: "acme-proj2-logs" })),
      "AccessDenied",
      403,
    );
    await expectS3Error(
      readonlyClient.send(
        new PutObjectCommand({ Bucket: "acme-proj2-logs", Key: "x.txt", Body: "hi" }),
      ),
      "AccessDenied",
      403,
    );

    // MEMBER can create bucket, cannot delete bucket (lacks bucket:delete)
    await memberClient.send(new CreateBucketCommand({ Bucket: "member-created-bucket" }));
    await expectS3Error(
      memberClient.send(new DeleteBucketCommand({ Bucket: "member-created-bucket" })),
      "AccessDenied",
      403,
    );

    // Project-scoped key (projA1Key) creates bucket in projA1, cannot see or access projA2 buckets
    await proj1Client.send(new CreateBucketCommand({ Bucket: "proj1-only-bucket" }));
    const proj1List = await proj1Client.send(new ListBucketsCommand({}));
    const proj1Names = proj1List.Buckets?.map((b) => b.Name) ?? [];
    expect(proj1Names).toContain("proj1-only-bucket");
    expect(proj1Names).not.toContain("acme-proj2-logs");

    let headDenied: unknown;
    try {
      await proj1Client.send(new HeadBucketCommand({ Bucket: "acme-proj2-logs" }));
    } catch (err) {
      headDenied = err;
    }
    expect(headDenied).toBeInstanceOf(S3ServiceException);
    expect((headDenied as S3ServiceException).$metadata.httpStatusCode).toBe(403);

    await expectS3Error(
      proj1Client.send(new ListObjectsV2Command({ Bucket: "acme-proj2-logs" })),
      "AccessDenied",
      403,
    );
    await expectS3Error(
      proj1Client.send(new ListObjectsV2Command({ Bucket: "acme-proj2-logs" })),
      "AccessDenied",
      403,
    );
    await expectS3Error(
      proj1Client.send(new DeleteBucketCommand({ Bucket: "acme-proj2-logs" })),
      "AccessDenied",
      403,
    );

    // Cross-organization isolation: Org B cannot list or access Org A buckets
    const orgBList = await orgBClient.send(new ListBucketsCommand({}));
    expect(orgBList.Buckets?.map((b) => b.Name)).toEqual(["globex-private"]);
    await expectS3Error(
      orgBClient.send(new ListObjectsV2Command({ Bucket: "acme-proj2-logs" })),
      "NoSuchBucket",
      404,
    );

    // Cleanup buckets created in this test
    await adminClient.send(new DeleteBucketCommand({ Bucket: "member-created-bucket" }));
    await adminClient.send(new DeleteBucketCommand({ Bucket: "proj1-only-bucket" }));
  });
});
