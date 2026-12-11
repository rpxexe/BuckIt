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
  const roles = new Map<RoleKey, { id: string; key: RoleKey }>(
    SYSTEM_ROLES.map((r) => [r.key, { id: `role-${r.key}`, key: r.key }]),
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
});
