import { randomBytes, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { EnvKeyManagementProvider } from "@buckit/crypto";
import {
  SYSTEM_ROLES,
  type BuckItPrismaClient,
  type Membership,
  type Organization,
  type Project,
  type RoleKey,
} from "@buckit/db";
import type { AuthenticatedActor } from "@buckit/identity";
import { createLogger } from "@buckit/logger";
import { AlertService, SlidingWindowRateLimiter, createServiceTelemetry } from "@buckit/telemetry";
import { describe, expect, it, vi } from "vitest";
import { buildManagementApiApp } from "./app.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "management-api", level: "silent", destination });
}

function createMockApiPrisma(orgs: Organization[], memberships: Membership[], projects: Project[]) {
  const roles = new Map<
    RoleKey,
    { id: string; key: RoleKey; rank: number; permissions: readonly string[] }
  >(
    SYSTEM_ROLES.map((r) => [
      r.key,
      { id: `role-${r.key}`, key: r.key, rank: r.rank, permissions: [...r.permissions] },
    ]),
  );

  const db = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
    organization: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(orgs.find((o) => o.id === where.id) ?? null),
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
        const org = orgs.find((o) => o.id === m.organizationId);
        if (!org) return Promise.resolve(null);
        const role = [...roles.values()].find((r) => r.id === m.roleId)!;
        return Promise.resolve({ ...m, role, organization: org });
      },
      findMany: ({ where }: { where: { userId?: string; organizationId?: string } }) =>
        Promise.resolve(
          memberships
            .filter((m) => (where.userId ? m.userId === where.userId : true))
            .filter((m) =>
              where.organizationId ? m.organizationId === where.organizationId : true,
            )
            .map((m) => ({
              ...m,
              role: [...roles.values()].find((r) => r.id === m.roleId)!,
              organization: orgs.find((o) => o.id === m.organizationId)!,
              user: { id: m.userId, name: "User", email: "user@test", status: "ACTIVE" },
            })),
        ),
    },
    project: {
      findMany: ({ where }: { where: { organizationId: string } }) =>
        Promise.resolve(projects.filter((p) => p.organizationId === where.organizationId)),
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) =>
        Promise.resolve(
          projects.find(
            (p) =>
              p.id === where.id_organizationId.id &&
              p.organizationId === where.id_organizationId.organizationId,
          ) ?? null,
        ),
    },
    auditEvent: {
      findMany: () => Promise.resolve([]),
    },
    storagePool: {
      findMany: () => Promise.resolve([]),
      findUnique: () => Promise.resolve(null),
    },
    storagePolicy: {
      findMany: () => Promise.resolve([]),
    },
    bucket: {
      findMany: () => Promise.resolve([]),
      findFirst: () => Promise.resolve(null),
    },
    s3AccessKey: {
      findMany: () => Promise.resolve([]),
      findUnique: () => Promise.resolve(null),
    },
  };

  return db as unknown as BuckItPrismaClient;
}

describe("@buckit/management-api", () => {
  it("returns 200 on /healthz and echoes safe x-request-id", async () => {
    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
    });

    const res = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { "x-request-id": "mgmt-req-123" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["x-request-id"]).toBe("mgmt-req-123");
    expect(res.json()).toMatchObject({ status: "ok", service: "management-api" });
    await app.close();
  });

  it("replaces malformed x-request-id with a UUID", async () => {
    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
    });

    const res = await app.inject({
      method: "GET",
      url: "/",
      headers: { "x-request-id": "invalid spaces!!" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["x-request-id"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    await app.close();
  });

  it("returns 503 on /readyz when postgres check fails", async () => {
    const checkPostgres = vi
      .fn()
      .mockResolvedValue({ status: "error", latencyMs: 5, error: "db down" });
    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres,
    });

    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      status: "not_ready",
      service: "management-api",
      checks: {
        postgres: { status: "error" },
        redis: { status: "skipped" },
      },
    });
    await app.close();
  });

  it("rejects unauthenticated requests and untrusted cookie mutation origins", async () => {
    const prisma = createMockApiPrisma([], [], []);
    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      trustedOrigins: ["http://localhost:3000"],
    });

    const unauth = await app.inject({ method: "GET", url: "/api/v1/orgs" });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json()).toMatchObject({ error: "UNAUTHORIZED" });

    const csrfBlocked = await app.inject({
      method: "POST",
      url: "/api/v1/orgs",
      headers: {
        cookie: "better-auth.session_token=abc",
        origin: "https://evil.example",
      },
      payload: { name: "Evil", slug: "evil-org" },
    });
    expect(csrfBlocked.statusCode).toBe(403);
    expect(csrfBlocked.json()).toMatchObject({ error: "FORBIDDEN" });

    await app.close();
  });

  it("enforces HTTP tenant scoping, RBAC, and input validation on /api/v1 routes", async () => {
    const now = new Date();
    const orgAId = randomUUID();
    const orgBId = randomUUID();
    const userAId = randomUUID();
    const userBId = randomUUID();
    const projectAId = randomUUID();
    const projectBId = randomUUID();

    const prisma = createMockApiPrisma(
      [
        {
          id: orgAId,
          name: "Org A",
          slug: "org-a",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: orgBId,
          name: "Org B",
          slug: "org-b",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        {
          id: randomUUID(),
          organizationId: orgAId,
          userId: userAId,
          roleId: "role-READONLY",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: randomUUID(),
          organizationId: orgBId,
          userId: userBId,
          roleId: "role-OWNER",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        {
          id: projectAId,
          organizationId: orgAId,
          name: "Proj A",
          slug: "proj-a",
          description: null,
          status: "ACTIVE",
          createdById: userAId,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: projectBId,
          organizationId: orgBId,
          name: "Proj B",
          slug: "proj-b",
          description: null,
          status: "ACTIVE",
          createdById: userBId,
          createdAt: now,
          updatedAt: now,
        },
      ],
    );

    const actorA: AuthenticatedActor = {
      userId: userAId,
      sessionId: randomUUID(),
      email: "usera@org-a.test",
      name: "User A",
    };

    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      resolveActor: () => Promise.resolve(actorA),
    });

    // Allowed read in own org
    const ownProjects = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/projects`,
    });
    expect(ownProjects.statusCode).toBe(200);
    expect(ownProjects.json()).toMatchObject({
      projects: [{ id: projectAId }],
    });

    // Negative cross-org access -> 403
    const crossOrgProjects = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgBId}/projects`,
    });
    expect(crossOrgProjects.statusCode).toBe(403);

    // Negative cross-org project ID under own org -> 404
    const crossProjectId = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/projects/${projectBId}`,
    });
    expect(crossProjectId.statusCode).toBe(404);

    // Negative RBAC: READONLY cannot read audit events or create projects -> 403
    const readonlyAudit = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/audit-events`,
    });
    expect(readonlyAudit.statusCode).toBe(403);

    const readonlyCreateProject = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/projects`,
      payload: { name: "Blocked", slug: "blocked-proj" },
    });
    expect(readonlyCreateProject.statusCode).toBe(403);

    // Invalid UUID orgId -> 400 VALIDATION_ERROR
    const badOrgId = await app.inject({
      method: "GET",
      url: "/api/v1/orgs/not-a-uuid/projects",
    });
    expect(badOrgId.statusCode).toBe(400);
    expect(badOrgId.json()).toMatchObject({ error: "VALIDATION_ERROR" });

    await app.close();
  });

  it("exposes provider capabilities and enforces RBAC on provider endpoints", async () => {
    const now = new Date();
    const orgAId = randomUUID();
    const userAId = randomUUID();
    const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");

    const prisma = createMockApiPrisma(
      [
        {
          id: orgAId,
          name: "Org A",
          slug: "org-a",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        {
          id: randomUUID(),
          organizationId: orgAId,
          userId: userAId,
          roleId: "role-READONLY",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [],
    );

    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      resolveActor: () =>
        Promise.resolve({
          userId: userAId,
          sessionId: randomUUID(),
          email: "ro@org-a.test",
          name: "Readonly",
        }),
    });

    const capsRes = await app.inject({
      method: "GET",
      url: "/api/v1/providers/capabilities",
    });
    expect(capsRes.statusCode).toBe(200);
    expect(capsRes.json()).toMatchObject({
      capabilities: {
        GOOGLE_DRIVE: { supportsQuota: true, supportsOAuthRefresh: true },
        S3_COMPATIBLE: { supportsQuota: false, supportsNativeMultipart: true },
        AWS_S3: {
          supportsQuota: false,
          supportsNativeMultipart: true,
          supportsFlexibleChecksums: true,
          preferredAddressingStyle: "virtual-hosted",
        },
        CLOUDFLARE_R2: {
          supportsQuota: false,
          supportsNativeMultipart: true,
          supportsFlexibleChecksums: false,
          preferredAddressingStyle: "path",
        },
        MINIO: {
          supportsQuota: false,
          supportsNativeMultipart: true,
          supportsFlexibleChecksums: false,
          preferredAddressingStyle: "path",
        },
      },
    });

    const createBlocked = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/providers/s3`,
      payload: {
        name: "Blocked S3",
        endpoint: "https://s3.us-east-1.amazonaws.com",
        region: "us-east-1",
        bucket: "blocked-bucket",
        accessKeyId: "AKIA12345678",
        secretAccessKey: "supersecretkey123",
      },
    });
    expect(createBlocked.statusCode).toBe(403);

    const createR2Blocked = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/providers/cloudflare-r2`,
      payload: {
        name: "Blocked R2",
        accountId: "0123456789abcdef0123456789abcdef",
        bucket: "blocked-r2-bucket",
        accessKeyId: "AKIA12345678",
        secretAccessKey: "supersecretkey123",
      },
    });
    expect(createR2Blocked.statusCode).toBe(403);

    const createMinioBlocked = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/providers/minio`,
      payload: {
        name: "Blocked MinIO",
        endpoint: "https://minio.local:9000",
        bucket: "blocked-minio",
        accessKeyId: "AKIA12345678",
        secretAccessKey: "supersecretkey123",
      },
    });
    expect(createMinioBlocked.statusCode).toBe(403);

    const createAwsBlocked = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/providers/aws-s3`,
      payload: {
        name: "Blocked AWS",
        region: "us-east-1",
        bucket: "blocked-aws",
        accessKeyId: "AKIA12345678",
        secretAccessKey: "supersecretkey123",
      },
    });
    expect(createAwsBlocked.statusCode).toBe(403);

    const listPoolsAllowed = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/pools`,
    });
    expect(listPoolsAllowed.statusCode).toBe(200);
    expect(listPoolsAllowed.json()).toEqual({ pools: [] });

    const createPoolBlocked = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/pools`,
      payload: { name: "Blocked Pool" },
    });
    expect(createPoolBlocked.statusCode).toBe(403);

    const allocateBlocked = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/pools/${randomUUID()}/allocate`,
      payload: { requiredBytes: 1024 },
    });
    expect(allocateBlocked.statusCode).toBe(403);

    await app.close();
  });

  it("rejects cross-organization pool access and supports async refresh dispatch", async () => {
    const now = new Date();
    const userAId = randomUUID();
    const orgAId = randomUUID();
    const orgBId = randomUUID();
    const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");

    const prisma = createMockApiPrisma(
      [
        {
          id: orgAId,
          name: "Org A",
          slug: "org-a",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: orgBId,
          name: "Org B",
          slug: "org-b",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        {
          id: randomUUID(),
          organizationId: orgAId,
          userId: userAId,
          roleId: "role-ADMIN",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [],
    );

    const poolId = randomUUID();
    const connId = randomUUID();
    (
      prisma as unknown as {
        storagePool: { findUnique: () => Promise<unknown> };
      }
    ).storagePool.findUnique = () =>
      Promise.resolve({
        id: poolId,
        organizationId: orgAId,
        projectId: null,
        name: "Primary Pool",
        allocationPolicy: "MOST_AVAILABLE",
        status: "ACTIVE",
        quotaStaleAfterSeconds: 3600,
        minFreeReserveBytes: 0n,
        roundRobinCursor: 0,
        createdById: userAId,
        createdAt: now,
        updatedAt: now,
        members: [
          {
            id: randomUUID(),
            organizationId: orgAId,
            poolId,
            providerConnectionId: connId,
            priority: 1,
            weight: 100,
            status: "ACTIVE",
            lastAllocatedAt: null,
            createdAt: now,
            updatedAt: now,
            providerConnection: {
              id: connId,
              organizationId: orgAId,
              projectId: null,
              providerType: "GOOGLE_DRIVE",
              name: "Drive 1",
              status: "CONNECTED",
              publicConfig: {
                providerType: "GOOGLE_DRIVE",
                googleAccountEmail: "drive1@test.local",
                googleAccountId: "perm-1",
              },
              credentialsEncrypted: null,
              encryptionKeyId: "k1",
              tokenExpiresAt: null,
              quotaTotalBytes: 1000n,
              quotaUsedBytes: 100n,
              quotaAvailableBytes: 900n,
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
              disconnectedAt: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        ],
      });

    const inngestSend = vi.fn().mockResolvedValue({ ids: ["evt-1"] });

    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      inngest: { send: inngestSend } as never,
      resolveActor: () =>
        Promise.resolve({
          userId: userAId,
          sessionId: randomUUID(),
          email: "admin@org-a.test",
          name: "Admin",
        }),
    });

    const crossOrgRes = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgBId}/pools`,
    });
    expect(crossOrgRes.statusCode).toBe(403);

    const refreshRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/pools/${poolId}/refresh`,
      payload: { mode: "async" },
    });
    expect(refreshRes.statusCode).toBe(202);
    expect(refreshRes.json()).toEqual({
      queuedCount: 1,
      mode: "async",
      poolId,
    });
    expect(inngestSend).toHaveBeenCalledTimes(1);

    await app.close();
  });

  it("enforces RBAC and tenant isolation on Phase 5 bucket, policy, and upload endpoints", async () => {
    const now = new Date();
    const roUserId = randomUUID();
    const orgAId = randomUUID();
    const orgBId = randomUUID();
    const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");

    const prisma = createMockApiPrisma(
      [
        {
          id: orgAId,
          name: "Org A",
          slug: "org-a",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: orgBId,
          name: "Org B",
          slug: "org-b",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        {
          id: randomUUID(),
          organizationId: orgAId,
          userId: roUserId,
          roleId: "role-READONLY",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [],
    );

    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      resolveActor: () =>
        Promise.resolve({
          userId: roUserId,
          sessionId: randomUUID(),
          email: "ro@org-a.test",
          name: "Readonly",
        }),
    });

    const listPoliciesOk = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/storage-policies`,
    });
    expect(listPoliciesOk.statusCode).toBe(200);
    expect(listPoliciesOk.json()).toEqual({ policies: [] });

    const listBucketsOk = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/buckets`,
    });
    expect(listBucketsOk.statusCode).toBe(200);
    expect(listBucketsOk.json()).toEqual({ buckets: [] });

    const createPolicyBlocked = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/storage-policies`,
      payload: {
        name: "Blocked Policy",
        mode: "PINNED_PROVIDER",
        pinnedProviderConnectionId: randomUUID(),
      },
    });
    expect(createPolicyBlocked.statusCode).toBe(403);

    const createBucketBlocked = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets`,
      payload: { name: "blocked-bucket", projectId: randomUUID() },
    });
    expect(createBucketBlocked.statusCode).toBe(403);

    const initiateUploadBlocked = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${randomUUID()}/uploads`,
      payload: { key: "obj.txt", expectedBytes: 128 },
    });
    expect(initiateUploadBlocked.statusCode).toBe(403);

    const crossOrgPolicies = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgBId}/storage-policies`,
    });
    expect(crossOrgPolicies.statusCode).toBe(403);

    await app.close();
  });

  it("enforces RBAC, show-once secret issuance, and role ceiling on Phase 6 S3 access keys", async () => {
    const now = new Date();
    const adminUserId = randomUUID();
    const orgAId = randomUUID();
    const orgBId = randomUUID();
    const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");

    const storedKeys = new Map<string, Record<string, unknown>>();
    const prisma = createMockApiPrisma(
      [
        {
          id: orgAId,
          name: "Org A",
          slug: "org-a",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [
        {
          id: randomUUID(),
          organizationId: orgAId,
          userId: adminUserId,
          roleId: "role-ADMIN",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      [],
    );

    const mutablePrisma = prisma as unknown as {
      s3AccessKey: Record<string, unknown>;
      auditEvent: Record<string, unknown>;
    };
    mutablePrisma.auditEvent["create"] = () => Promise.resolve({ id: randomUUID() });
    mutablePrisma.s3AccessKey = {
      findMany: ({ where }: { where: { organizationId: string } }) =>
        Promise.resolve(
          [...storedKeys.values()].filter((k) => k["organizationId"] === where.organizationId),
        ),
      findUnique: ({
        where,
      }: {
        where: { id_organizationId?: { id: string; organizationId: string } };
      }) => {
        if (where.id_organizationId) {
          const item = storedKeys.get(where.id_organizationId.id);
          if (item && item["organizationId"] === where.id_organizationId.organizationId) {
            return Promise.resolve(item);
          }
        }
        return Promise.resolve(null);
      },
      create: ({ data }: { data: Record<string, unknown> }) => {
        const row: Record<string, unknown> = {
          ...data,
          status: "ACTIVE",
          lastUsedAt: null,
          revokedAt: null,
          revokedById: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        storedKeys.set(row["id"] as string, row);
        return Promise.resolve(row);
      },
      update: ({
        where,
        data,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const row = storedKeys.get(where.id_organizationId.id)!;
        const updated = { ...row, ...data, updatedAt: new Date() };
        storedKeys.set(where.id_organizationId.id, updated);
        return Promise.resolve(updated);
      },
    };

    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      resolveActor: () =>
        Promise.resolve({
          userId: adminUserId,
          sessionId: randomUUID(),
          email: "admin@org-a.test",
          name: "Admin",
        }),
    });

    // ADMIN cannot mint OWNER access key (privilege boundary)
    const escalateRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/access-keys`,
      payload: { name: "escalated-key", roleKey: "OWNER" },
    });
    expect(escalateRes.statusCode).toBe(403);

    // ADMIN can issue MEMBER access key; secret returned once
    const createRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/access-keys`,
      payload: { name: "ci-key", roleKey: "MEMBER" },
    });
    expect(createRes.statusCode).toBe(201);
    const issued = createRes.json<{
      accessKey: { id: string; accessKeyId: string; secretLast4: string; status: string };
      secretAccessKey: string;
    }>();
    expect(issued.accessKey.accessKeyId).toMatch(/^BKIA[A-Z2-7]{16}$/);
    expect(issued.secretAccessKey).toHaveLength(64);
    expect(issued.accessKey.secretLast4).toBe(issued.secretAccessKey.slice(-4));

    // Listing & fetching never expose secretAccessKey or encrypted envelope
    const listRes = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/access-keys`,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body).not.toContain(issued.secretAccessKey);
    expect(listRes.body).not.toContain("secretMaterialEncrypted");

    // Revoking key marks status REVOKED
    const revokeRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/orgs/${orgAId}/access-keys/${issued.accessKey.id}`,
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json()).toMatchObject({
      accessKey: { id: issued.accessKey.id, status: "REVOKED" },
    });

    // Cross-org access denied
    const crossOrgRes = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgBId}/access-keys`,
    });
    expect(crossOrgRes.statusCode).toBe(403);

    await app.close();
  });

  it("redirects browser Google Drive OAuth callbacks back to the dashboard instead of returning raw JSON", async () => {
    const kms = EnvKeyManagementProvider.fromConfig(
      `k1:${randomBytes(32).toString("hex")}`,
      "k1",
    );
    const prisma = createMockApiPrisma([], [], []);
    const mutablePrisma = prisma as unknown as {
      oauthState: Record<string, unknown>;
    };
    mutablePrisma.oauthState = {
      findUnique: () => Promise.resolve(null),
    };

    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      trustedOrigins: ["http://localhost:3000", "http://localhost:3001"],
      googleOAuthConfig: {
        clientId: "test-client-id",
        clientSecret: "test-client-secret",
        redirectUri: "http://localhost:3001/api/v1/providers/google-drive/oauth/callback",
      },
      resolveActor: () =>
        Promise.resolve({
          userId: randomUUID(),
          sessionId: randomUUID(),
          email: "owner@org-a.test",
          name: "Owner",
        }),
    });

    // Browser navigation with Google OAuth error redirects cleanly to dashboard
    const deniedRes = await app.inject({
      method: "GET",
      url: "/api/v1/providers/google-drive/oauth/callback?error=access_denied",
      headers: {
        host: "localhost:3001",
        accept: "text/html,application/xhtml+xml",
      },
    });
    expect(deniedRes.statusCode).toBe(302);
    expect(deniedRes.headers["location"]).toBe(
      "http://localhost:3000/providers?oauth=error&message=Google%20authorization%20failed%20(access_denied)",
    );

    // Browser navigation with invalid/unconfigured state redirects cleanly to dashboard
    const errorRes = await app.inject({
      method: "GET",
      url: "/api/v1/providers/google-drive/oauth/callback?code=abc&state=bad-state",
      headers: {
        host: "localhost:3001",
        accept: "text/html,application/xhtml+xml",
      },
    });
    expect(errorRes.statusCode).toBe(302);
    expect(errorRes.headers["location"]).toMatch(
      /^http:\/\/localhost:3000\/providers\?oauth=error&message=/,
    );

    // Non-browser API call preserves JSON error response
    const apiRes = await app.inject({
      method: "GET",
      url: "/api/v1/providers/google-drive/oauth/callback?code=abc&state=bad-state",
    });
    expect(apiRes.statusCode).toBe(400);

    await app.close();
  });

  it("publishes the Phase 12 S3 compatibility matrix on GET /api/v1/s3/compatibility without claiming universal support", async () => {
    const kms = EnvKeyManagementProvider.fromConfig(
      `k1:${randomBytes(32).toString("hex")}`,
      "k1",
    );
    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma: createMockApiPrisma([], [], []),
      kms,
      resolveActor: () =>
        Promise.resolve({
          userId: randomUUID(),
          sessionId: randomUUID(),
          email: "guest@test",
          name: "Guest",
        }),
    });

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/s3/compatibility",
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      phase: string;
      universalS3CompatibilityClaimed: boolean;
      operations: Array<{ operation: string; providers: Record<string, string> }>;
    }>();
    expect(body.universalS3CompatibilityClaimed).toBe(false);
    expect(body.operations.some((op) => op.operation === "PutBucketCors")).toBe(true);
    expect(body.operations.some((op) => op.operation === "PutBucketPolicy")).toBe(true);
    expect(body.operations.some((op) => op.operation === "PutBucketVersioning")).toBe(true);
    expect(
      body.operations.some((op) => op.operation === "PutBucketLifecycleConfiguration"),
    ).toBe(true);
    expect(
      body.operations.find((op) => op.operation === "GetObject")?.providers["GOOGLE_DRIVE"],
    ).toBe("emulated");
    expect(
      body.operations.find((op) => op.operation === "CopyObject")?.providers["AWS_S3"],
    ).toBe("unsupported");

    await app.close();
  });

  it("enforces rate limits, exposes Prometheus /metrics, propagates traceparent, and serves dead-letters & alerts APIs", async () => {
    const orgId = randomUUID();
    const userId = randomUUID();
    const kms = EnvKeyManagementProvider.fromConfig(
      `k1:${randomBytes(32).toString("hex")}`,
      "k1",
    );
    const telemetry = createServiceTelemetry({ service: "management-api-test" });
    const rateLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 5 });

    const org: Organization = {
      id: orgId,
      name: "Ops Org",
      slug: "ops-org",
      status: "ACTIVE",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const membership: Membership = {
      id: randomUUID(),
      organizationId: orgId,
      userId,
      roleId: "role-ADMIN",
      status: "ACTIVE",
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const alerts = new AlertService({ logger: createSilentLogger(), metrics: telemetry.metrics });
    const mockRecon = {
      listDeadLetters: vi.fn().mockResolvedValue([{ id: "dlq-1", status: "PENDING_REVIEW" }]),
      resolveDeadLetter: vi.fn().mockResolvedValue({ id: "dlq-1", status: "RESOLVED" }),
      runFullReconciliation: vi.fn().mockResolvedValue({
        reconciledIncompleteCount: 1,
        verifiedCommittedCount: 0,
        cleanedOrphanSegmentsCount: 2,
        abortedMultipartsCount: 0,
        reclaimedReservationsCount: 0,
        deadLetterRetriedCount: 0,
        deadLetterResolvedCount: 0,
        deadLetterEscalatedCount: 0,
      }),
    };

    const prisma = createMockApiPrisma([org], [membership], []);
    const prismaAny = prisma as unknown as Record<string, unknown>;
    prismaAny["operationalAlert"] = {
      findFirst: () => Promise.resolve(null),
      findMany: () => Promise.resolve([]),
      findUnique: () =>
        Promise.resolve({ id: "alert-1", organizationId: orgId, status: "OPEN" }),
      create: ({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: "alert-1", ...data }),
      update: ({ data }: { data: Record<string, unknown> }) => Promise.resolve({ id: "alert-1", ...data }),
    };

    const dbAlerts = new AlertService({
      prisma,
      logger: createSilentLogger(),
      metrics: telemetry.metrics,
    });
    void alerts;

    const app = buildManagementApiApp({
      logger: createSilentLogger(),
      checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
      prisma,
      kms,
      rateLimiter,
      telemetry,
      alerts: dbAlerts,
      reconciliationService: mockRecon as never,
      resolveActor: () =>
        Promise.resolve({
          userId,
          sessionId: randomUUID(),
          email: "admin@ops.test",
          name: "Ops",
        }),
    });

    const dlqList = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgId}/reconciliation/dead-letters`,
      headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
    });
    expect(dlqList.statusCode).toBe(200);
    expect(dlqList.headers["traceparent"]).toBe(
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    );
    expect(dlqList.json<{ deadLetters: unknown[] }>().deadLetters).toHaveLength(1);

    const runRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgId}/reconciliation/run`,
      payload: { scope: "all", async: false },
    });
    expect(runRes.statusCode).toBe(200);
    expect(mockRecon.runFullReconciliation).toHaveBeenCalledTimes(1);

    const metricsRes = await app.inject({ method: "GET", url: "/metrics" });
    expect(metricsRes.statusCode).toBe(200);
    expect(metricsRes.body).toContain("buckit_http_requests_total");

    // Exhaust remaining rate limit quota (2 already consumed of 5 -> consume 3 more, then 6th gets 429)
    await app.inject({ method: "GET", url: `/api/v1/orgs/${orgId}/alerts` });
    await app.inject({ method: "GET", url: `/api/v1/orgs/${orgId}/alerts` });
    await app.inject({ method: "GET", url: `/api/v1/orgs/${orgId}/alerts` });
    const limitedRes = await app.inject({ method: "GET", url: `/api/v1/orgs/${orgId}/alerts` });
    expect(limitedRes.statusCode).toBe(429);
    expect(limitedRes.headers["retry-after"]).toBeTruthy();

    await app.close();
  });
});
