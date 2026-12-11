import { randomBytes, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { EnvKeyManagementProvider } from "@buckit/crypto";
import {
  Prisma,
  SYSTEM_ROLES,
  type AuditEvent,
  type BuckItPrismaClient,
  type Membership,
  type Organization,
  type PoolAllocationPolicy,
  type PoolMemberStatus,
  type ProviderConnectionStatus,
  type QuotaConfidence,
  type QuotaReservation,
  type Role,
  type RoleKey,
  type StoragePool,
  type StoragePoolMember,
  type StorageProviderConnection,
} from "@buckit/db";
import { ForbiddenError, NotFoundError, type AuthenticatedActor } from "@buckit/identity";
import { createLogger } from "@buckit/logger";
import { describe, expect, it, vi } from "vitest";
import { GoogleDriveTransportError, type GoogleDriveTransport } from "./adapters/google-drive.js";
import { PoolAllocationError, StoragePoolService } from "./pool-service.js";
import { PERSONAL_DRIVE_CAPACITY_DISCLAIMER, evaluateQuotaSnapshot } from "./quota.js";
import { ProviderConnectionService, ProviderOperationError } from "./service.js";

const KEY_1 = randomBytes(32).toString("hex");

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "pools-test", level: "silent", destination });
}

function makePrismaError(code: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("Mock constraint error", {
    code,
    clientVersion: "7.10.1",
  });
}

function createPoolTestHarness() {
  const now = () => new Date();
  const organizations = new Map<string, Organization>();
  const roles = new Map<RoleKey, Role>();
  const memberships: Membership[] = [];
  const connections = new Map<string, StorageProviderConnection>();
  const pools = new Map<string, StoragePool>();
  const poolMembers = new Map<string, StoragePoolMember>();
  const reservations = new Map<string, QuotaReservation>();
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
      createdAt: now(),
      updatedAt: now(),
    });
  }

  const findRoleById = (id: string): Role => {
    const r = [...roles.values()].find((x) => x.id === id);
    if (!r) throw new Error(`Missing role ${id}`);
    return r;
  };

  // Serialize $transaction calls like PostgreSQL row locks so concurrent allocation tests
  // deterministically prove non-overlapping reservation math.
  let txQueue = Promise.resolve();
  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = txQueue.then(fn, fn);
    txQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const attachPoolMembers = (pool: StoragePool) => ({
    ...pool,
    members: [...poolMembers.values()]
      .filter((m) => m.poolId === pool.id && m.organizationId === pool.organizationId)
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
      .map((m) => ({
        ...m,
        providerConnection: connections.get(m.providerConnectionId)!,
      })),
  });

  const db = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
      runSerialized(() => fn(db)),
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
        const org = organizations.get(m.organizationId);
        if (!org) return Promise.resolve(null);
        return Promise.resolve({ ...m, role: findRoleById(m.roleId), organization: org });
      },
    },
    storageProviderConnection: {
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const c = connections.get(where.id_organizationId.id);
        if (!c || c.organizationId !== where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        return Promise.resolve(c);
      },
      findMany: ({ where }: { where: { organizationId?: string; providerType?: string } }) =>
        Promise.resolve(
          [...connections.values()].filter((c) => {
            if (where.organizationId && c.organizationId !== where.organizationId) return false;
            if (where.providerType && c.providerType !== where.providerType) return false;
            return true;
          }),
        ),
      update: ({
        where,
        data,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Record<string, unknown>;
      }) => {
        const existing = connections.get(where.id_organizationId.id);
        if (!existing || existing.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        const updated: StorageProviderConnection = {
          ...existing,
          ...data,
          credentialsEncrypted:
            data.credentialsEncrypted === Prisma.DbNull
              ? null
              : (data.credentialsEncrypted ?? existing.credentialsEncrypted),
          updatedAt: now(),
        };
        connections.set(updated.id, updated);
        return Promise.resolve(updated);
      },
    },
    storagePool: {
      findMany: ({ where }: { where: { organizationId: string } }) =>
        Promise.resolve(
          [...pools.values()]
            .filter((p) => p.organizationId === where.organizationId)
            .map(attachPoolMembers),
        ),
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const p = pools.get(where.id_organizationId.id);
        if (!p || p.organizationId !== where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        return Promise.resolve(attachPoolMembers(p));
      },
      create: ({
        data,
      }: {
        data: {
          organizationId: string;
          projectId: string | null;
          name: string;
          allocationPolicy: PoolAllocationPolicy;
          quotaStaleAfterSeconds: number;
          minFreeReserveBytes: bigint;
          createdById: string;
        };
      }) => {
        if (
          [...pools.values()].some(
            (p) => p.organizationId === data.organizationId && p.name === data.name,
          )
        ) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const p: StoragePool = {
          id: randomUUID(),
          organizationId: data.organizationId,
          projectId: data.projectId,
          name: data.name,
          allocationPolicy: data.allocationPolicy,
          status: "ACTIVE",
          quotaStaleAfterSeconds: data.quotaStaleAfterSeconds,
          minFreeReserveBytes: data.minFreeReserveBytes,
          roundRobinCursor: 0,
          createdById: data.createdById,
          createdAt: now(),
          updatedAt: now(),
        };
        pools.set(p.id, p);
        return Promise.resolve(p);
      },
      update: ({
        where,
        data,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: Partial<StoragePool>;
      }) => {
        const p = pools.get(where.id_organizationId.id);
        if (!p || p.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        const updated: StoragePool = { ...p, ...data, updatedAt: now() };
        pools.set(p.id, updated);
        return Promise.resolve(updated);
      },
      delete: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const p = pools.get(where.id_organizationId.id);
        if (!p || p.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        pools.delete(p.id);
        return Promise.resolve(p);
      },
    },
    storagePoolMember: {
      create: ({
        data,
      }: {
        data: {
          organizationId: string;
          poolId: string;
          providerConnectionId: string;
          priority: number;
          weight: number;
          status: PoolMemberStatus;
        };
      }) => {
        if (
          [...poolMembers.values()].some(
            (m) => m.poolId === data.poolId && m.providerConnectionId === data.providerConnectionId,
          )
        ) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const member: StoragePoolMember = {
          id: randomUUID(),
          organizationId: data.organizationId,
          poolId: data.poolId,
          providerConnectionId: data.providerConnectionId,
          priority: data.priority,
          weight: data.weight,
          status: data.status,
          lastAllocatedAt: null,
          createdAt: now(),
          updatedAt: now(),
        };
        poolMembers.set(member.id, member);
        return Promise.resolve(member);
      },
      findFirst: ({
        where,
      }: {
        where: { organizationId: string; poolId: string; providerConnectionId: string };
      }) =>
        Promise.resolve(
          [...poolMembers.values()].find(
            (m) =>
              m.organizationId === where.organizationId &&
              m.poolId === where.poolId &&
              m.providerConnectionId === where.providerConnectionId,
          ) ?? null,
        ),
      update: ({ where, data }: { where: { id: string }; data: Partial<StoragePoolMember> }) => {
        const m = poolMembers.get(where.id);
        if (!m) return Promise.reject(makePrismaError("P2025"));
        const updated = { ...m, ...data, updatedAt: now() };
        poolMembers.set(m.id, updated);
        return Promise.resolve(updated);
      },
      delete: ({ where }: { where: { id: string } }) => {
        const m = poolMembers.get(where.id);
        if (!m) return Promise.reject(makePrismaError("P2025"));
        poolMembers.delete(m.id);
        return Promise.resolve(m);
      },
    },
    quotaReservation: {
      count: ({
        where,
      }: {
        where: {
          organizationId: string;
          poolId: string;
          providerConnectionId?: string;
          status: string;
        };
      }) =>
        Promise.resolve(
          [...reservations.values()].filter(
            (r) =>
              r.organizationId === where.organizationId &&
              r.poolId === where.poolId &&
              (where.providerConnectionId
                ? r.providerConnectionId === where.providerConnectionId
                : true) &&
              r.status === where.status,
          ).length,
        ),
      findFirst: ({ where }: { where: { id: string; poolId: string; organizationId: string } }) => {
        const r = reservations.get(where.id);
        if (!r || r.poolId !== where.poolId || r.organizationId !== where.organizationId) {
          return Promise.resolve(null);
        }
        return Promise.resolve(r);
      },
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(reservations.get(where.id) ?? null),
      findMany: ({ where }: { where: { status: string; expiresAt: { lte: Date } } }) =>
        Promise.resolve(
          [...reservations.values()].filter(
            (r) => r.status === where.status && r.expiresAt <= where.expiresAt.lte,
          ),
        ),
      create: ({
        data,
      }: {
        data: {
          organizationId: string;
          poolId: string;
          providerConnectionId: string;
          reservedBytes: bigint;
          status: QuotaReservation["status"];
          purpose: string;
          expiresAt: Date;
        };
      }) => {
        const r: QuotaReservation = {
          id: randomUUID(),
          organizationId: data.organizationId,
          poolId: data.poolId,
          providerConnectionId: data.providerConnectionId,
          reservedBytes: data.reservedBytes,
          status: data.status,
          purpose: data.purpose,
          expiresAt: data.expiresAt,
          releasedAt: null,
          createdAt: now(),
        };
        reservations.set(r.id, r);
        return Promise.resolve(r);
      },
      updateMany: ({
        where,
        data,
      }: {
        where: { id: string; status: string; expiresAt?: { lte: Date } };
        data: { status: QuotaReservation["status"]; releasedAt: Date };
      }) => {
        const r = reservations.get(where.id);
        if (!r || r.status !== where.status) {
          return Promise.resolve({ count: 0 });
        }
        if (where.expiresAt && r.expiresAt > where.expiresAt.lte) {
          return Promise.resolve({ count: 0 });
        }
        reservations.set(r.id, { ...r, status: data.status, releasedAt: data.releasedAt });
        return Promise.resolve({ count: 1 });
      },
    },
    auditEvent: {
      create: ({ data }: { data: Omit<AuditEvent, "id" | "createdAt"> }) => {
        const event: AuditEvent = {
          id: randomUUID(),
          organizationId: data.organizationId ?? null,
          actorUserId: data.actorUserId ?? null,
          actorSessionId: data.actorSessionId ?? null,
          action: data.action,
          targetType: data.targetType,
          targetId: data.targetId,
          metadata: data.metadata ?? {},
          ipAddress: data.ipAddress ?? null,
          userAgent: data.userAgent ?? null,
          requestId: data.requestId ?? null,
          createdAt: now(),
        };
        auditEvents.push(event);
        return Promise.resolve(event);
      },
    },
  };

  function seedOrg(slug: string, roleKey: RoleKey = "OWNER") {
    const org: Organization = {
      id: randomUUID(),
      name: slug,
      slug,
      status: "ACTIVE",
      createdAt: now(),
      updatedAt: now(),
    };
    organizations.set(org.id, org);
    const userId = randomUUID();
    memberships.push({
      id: randomUUID(),
      organizationId: org.id,
      userId,
      roleId: roles.get(roleKey)!.id,
      status: "ACTIVE",
      createdAt: now(),
      updatedAt: now(),
    });
    const actor: AuthenticatedActor = {
      userId,
      sessionId: randomUUID(),
      email: `owner@${slug}.test`,
      name: `${slug} owner`,
    };
    return { org, actor };
  }

  function seedDriveConnection(
    orgId: string,
    opts: {
      name: string;
      status?: ProviderConnectionStatus;
      availableBytes?: bigint | null;
      totalBytes?: bigint | null;
      quotaSyncedAt?: Date | null;
      rateLimitedUntil?: Date | null;
      quotaConfidence?: QuotaConfidence;
    },
  ): StorageProviderConnection {
    const conn: StorageProviderConnection = {
      id: randomUUID(),
      organizationId: orgId,
      projectId: null,
      name: opts.name,
      providerType: "GOOGLE_DRIVE",
      status: opts.status ?? "CONNECTED",
      publicConfig: { googleAccountEmail: `${opts.name}@gmail.com` },
      credentialsEncrypted: { v: 1, alg: "AES-256-GCM", keyId: "k1" },
      encryptionKeyId: "k1",
      tokenExpiresAt: new Date(Date.now() + 3600_000),
      quotaTotalBytes: opts.totalBytes ?? 15_000_000_000n,
      quotaUsedBytes: 0n,
      quotaAvailableBytes: opts.availableBytes === undefined ? 10_000n : opts.availableBytes,
      quotaSyncedAt: opts.quotaSyncedAt === undefined ? new Date() : opts.quotaSyncedAt,
      quotaConfidence: opts.quotaConfidence ?? "HIGH",
      reservedBytes: 0n,
      rateLimitedUntil: opts.rateLimitedUntil ?? null,
      consecutiveFailures: 0,
      lastHealthCheckAt: new Date(),
      lastHealthStatus: "ok",
      lastErrorCode: null,
      lastErrorMessage: null,
      createdById: null,
      createdAt: new Date(Date.now() + connections.size),
      updatedAt: new Date(),
    };
    connections.set(conn.id, conn);
    return conn;
  }

  return {
    prisma: db as unknown as BuckItPrismaClient,
    seedOrg,
    seedDriveConnection,
    connections,
    pools,
    auditEvents,
  };
}

describe("@buckit/providers pools & quota confidence", () => {
  it("models quota confidence, staleness, and non-guarantee disclaimer honestly", () => {
    const now = new Date("2026-12-11T10:00:00Z");

    const high = evaluateQuotaSnapshot({
      providerType: "GOOGLE_DRIVE",
      status: "CONNECTED",
      quotaTotalBytes: 15_000n,
      quotaUsedBytes: 5_000n,
      quotaAvailableBytes: 10_000n,
      reservedBytes: 2_000n,
      quotaSyncedAt: new Date(now.getTime() - 60_000),
      rateLimitedUntil: null,
      staleAfterSeconds: 3600,
      now,
    });
    expect(high.confidence).toBe("HIGH");
    expect(high.isStale).toBe(false);
    expect(high.isGuaranteed).toBe(false);
    expect(high.effectiveEstimatedAvailableBytes).toBe(8_000n);
    expect(high.disclaimer).toBe(PERSONAL_DRIVE_CAPACITY_DISCLAIMER);

    const stale = evaluateQuotaSnapshot({
      providerType: "GOOGLE_DRIVE",
      status: "CONNECTED",
      quotaTotalBytes: 15_000n,
      quotaUsedBytes: 5_000n,
      quotaAvailableBytes: 10_000n,
      reservedBytes: 0n,
      quotaSyncedAt: new Date(now.getTime() - 7200_000),
      rateLimitedUntil: null,
      staleAfterSeconds: 3600,
      now,
    });
    expect(stale.confidence).toBe("STALE");
    expect(stale.isStale).toBe(true);
    expect(stale.isGuaranteed).toBe(false);
  });

  it("allocates across MOST_AVAILABLE, PRIORITY, and ROUND_ROBIN policies and handles exhaustion", async () => {
    const harness = createPoolTestHarness();
    const { org, actor } = harness.seedOrg("acme-pools");
    const service = new StoragePoolService({ prisma: harness.prisma });

    const driveA = harness.seedDriveConnection(org.id, { name: "drive-a", availableBytes: 1000n });
    const driveB = harness.seedDriveConnection(org.id, { name: "drive-b", availableBytes: 5000n });
    const driveC = harness.seedDriveConnection(org.id, { name: "drive-c", availableBytes: 3000n });

    const pool = await service.createPool(actor, org.id, {
      name: "Primary Drive Pool",
      allocationPolicy: "MOST_AVAILABLE",
      members: [
        { providerConnectionId: driveA.id, priority: 10 },
        { providerConnectionId: driveB.id, priority: 20 },
        { providerConnectionId: driveC.id, priority: 30 },
      ],
    });
    expect(pool.summary.isCapacityGuaranteed).toBe(false);
    expect(pool.summary.estimatedUsableBytes).toBe("9000");

    // 1. MOST_AVAILABLE picks driveB (5000 bytes)
    const alloc1 = await service.allocate(actor, org.id, pool.id, { requiredBytes: 2500 });
    expect(alloc1.selectedConnection.id).toBe(driveB.id);
    expect(alloc1.isCapacityGuaranteed).toBe(false);

    // Now driveC has 3000 > driveB remaining 2500 -> MOST_AVAILABLE picks driveC
    const alloc2 = await service.allocate(actor, org.id, pool.id, { requiredBytes: 1500 });
    expect(alloc2.selectedConnection.id).toBe(driveC.id);

    // 2. Switch to PRIORITY -> picks driveA (priority 10) while it has headroom, then spills
    await service.updatePool(actor, org.id, pool.id, { allocationPolicy: "PRIORITY" });
    const alloc3 = await service.allocate(actor, org.id, pool.id, { requiredBytes: 600 });
    expect(alloc3.selectedConnection.id).toBe(driveA.id);
    // driveA only has 400 left, so requesting 600 spills to driveB (priority 20)
    const alloc4 = await service.allocate(actor, org.id, pool.id, { requiredBytes: 600 });
    expect(alloc4.selectedConnection.id).toBe(driveB.id);

    // 3. Switch to ROUND_ROBIN -> rotates across eligible accounts (driveA, driveB, driveC)
    await service.updatePool(actor, org.id, pool.id, { allocationPolicy: "ROUND_ROBIN" });
    const rr1 = await service.allocate(actor, org.id, pool.id, { requiredBytes: 100 });
    const rr2 = await service.allocate(actor, org.id, pool.id, { requiredBytes: 100 });
    const rr3 = await service.allocate(actor, org.id, pool.id, { requiredBytes: 100 });
    expect(
      new Set([rr1.selectedConnection.id, rr2.selectedConnection.id, rr3.selectedConnection.id])
        .size,
    ).toBe(3);

    // 4. Exhaustion throws POOL_EXHAUSTED, releasing reservation restores capacity
    await expect(
      service.allocate(actor, org.id, pool.id, { requiredBytes: 10_000 }),
    ).rejects.toThrow(PoolAllocationError);

    await service.releaseReservation(actor, org.id, pool.id, alloc1.reservation.id);
    const afterRelease = await service.getPool(actor, org.id, pool.id);
    expect(
      afterRelease.members.find((m) => m.providerConnectionId === driveB.id)
        ?.estimatedAvailableBytes,
    ).toBe("4300");
  });

  it("excludes stale quota, revoked OAuth, rate-limited, and disconnected accounts", async () => {
    const harness = createPoolTestHarness();
    const { org, actor } = harness.seedOrg("stale-org");
    const service = new StoragePoolService({ prisma: harness.prisma });
    const now = new Date();

    const staleDrive = harness.seedDriveConnection(org.id, {
      name: "stale-drive",
      availableBytes: 50_000n,
      quotaSyncedAt: new Date(now.getTime() - 4000_000),
    });
    const revokedDrive = harness.seedDriveConnection(org.id, {
      name: "revoked-drive",
      status: "ERROR",
      availableBytes: 50_000n,
    });
    const rateLimitedDrive = harness.seedDriveConnection(org.id, {
      name: "rl-drive",
      status: "DEGRADED",
      availableBytes: 50_000n,
      rateLimitedUntil: new Date(now.getTime() + 120_000),
    });
    const disconnectedDrive = harness.seedDriveConnection(org.id, {
      name: "disconnected-drive",
      status: "DISCONNECTED",
      availableBytes: null,
      quotaSyncedAt: null,
    });

    const pool = await service.createPool(actor, org.id, {
      name: "Mixed Health Pool",
      quotaStaleAfterSeconds: 3600,
      members: [
        { providerConnectionId: staleDrive.id },
        { providerConnectionId: revokedDrive.id },
        { providerConnectionId: rateLimitedDrive.id },
        { providerConnectionId: disconnectedDrive.id },
      ],
    });

    // Stale quota MUST NOT be counted as usable capacity!
    expect(pool.summary.estimatedUsableBytes).toBe("0");
    expect(pool.summary.staleObservedBytes).toBe("50000");
    expect(pool.summary.staleCount).toBe(1);
    expect(pool.summary.rateLimitedCount).toBe(1);
    expect(pool.summary.unhealthyOrDisconnectedCount).toBe(2);

    // Strict allocation fails with POOL_QUOTA_STALE
    await expect(
      service.allocate(actor, org.id, pool.id, { requiredBytes: 1000 }, now),
    ).rejects.toMatchObject({ code: "POOL_QUOTA_STALE" });

    // Once staleDrive's quota is refreshed, allocation succeeds
    harness.connections.set(staleDrive.id, {
      ...harness.connections.get(staleDrive.id)!,
      quotaSyncedAt: now,
    });
    const ok = await service.allocate(actor, org.id, pool.id, { requiredBytes: 1000 }, now);
    expect(ok.selectedConnection.id).toBe(staleDrive.id);
    expect(ok.usedStaleQuota).toBe(false);
  });

  it("prevents over-allocation under concurrent requests and reclaims expired reservations", async () => {
    const harness = createPoolTestHarness();
    const { org, actor } = harness.seedOrg("race-org");
    const service = new StoragePoolService({ prisma: harness.prisma });

    const singleDrive = harness.seedDriveConnection(org.id, {
      name: "race-drive",
      availableBytes: 1000n,
    });
    const pool = await service.createPool(actor, org.id, {
      name: "Race Pool",
      members: [{ providerConnectionId: singleDrive.id }],
    });

    const results = await Promise.allSettled([
      service.allocate(actor, org.id, pool.id, { requiredBytes: 600, ttlSeconds: 30 }),
      service.allocate(actor, org.id, pool.id, { requiredBytes: 600, ttlSeconds: 30 }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(harness.connections.get(singleDrive.id)?.reservedBytes).toBe(600n);

    // Fast-forward past TTL and reclaim expired reservations
    const future = new Date(Date.now() + 60_000);
    const reclaimed = await service.reclaimExpiredReservations(future);
    expect(reclaimed.reclaimedCount).toBe(1);
    expect(harness.connections.get(singleDrive.id)?.reservedBytes).toBe(0n);
  });

  it("persists rate-limit cooldowns and revoked OAuth state during systemRefreshDriveAccount and blocks cross-org access", async () => {
    const harness = createPoolTestHarness();
    const { org: orgA, actor: ownerA } = harness.seedOrg("org-a");
    const { org: orgB, actor: ownerB } = harness.seedOrg("org-b");
    const kms = EnvKeyManagementProvider.fromConfig(`k1:${KEY_1}`, "k1");

    const connA = harness.seedDriveConnection(orgA.id, { name: "drive-a" });
    const { encryptJsonCredential } = await import("@buckit/crypto");
    const enc = await encryptJsonCredential(
      kms,
      { accessToken: "ya29.a", refreshToken: "1//r-a" },
      `provider-conn:${orgA.id}:${connA.id}`,
    );
    harness.connections.set(connA.id, {
      ...connA,
      credentialsEncrypted: enc,
    });

    const getDriveAbout = vi
      .fn()
      .mockRejectedValueOnce(
        new GoogleDriveTransportError("RATE_LIMITED", 429, "Rate limited", 180),
      );
    const refreshAccessToken = vi
      .fn()
      .mockRejectedValueOnce(new GoogleDriveTransportError("OAUTH_REVOKED", 401, "invalid_grant"));

    const googleTransport: GoogleDriveTransport = {
      buildAuthorizationUrl: () => "https://accounts.google.com/auth",
      exchangeCode: vi.fn(),
      refreshAccessToken,
      revokeToken: vi.fn(),
      getDriveAbout,
    };

    const providerService = new ProviderConnectionService({
      prisma: harness.prisma,
      kms,
      logger: createSilentLogger(),
      googleOAuthConfig: {
        clientId: "cid",
        clientSecret: "csec",
        redirectUri: "http://localhost:3001/cb",
      },
      googleTransport,
    });

    // 429 marks DEGRADED + rateLimitedUntil
    await expect(
      providerService.systemRefreshDriveAccount({
        organizationId: orgA.id,
        connectionId: connA.id,
      }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfterSeconds: 180 });
    const after429 = harness.connections.get(connA.id)!;
    expect(after429.status).toBe("DEGRADED");
    expect(after429.rateLimitedUntil).not.toBeNull();
    expect(after429.consecutiveFailures).toBe(1);

    // Revoked OAuth token when expiring marks ERROR + UNKNOWN confidence
    harness.connections.set(connA.id, {
      ...after429,
      tokenExpiresAt: new Date(Date.now() - 1000),
    });
    await expect(
      providerService.systemRefreshDriveAccount({
        organizationId: orgA.id,
        connectionId: connA.id,
      }),
    ).rejects.toBeInstanceOf(ProviderOperationError);
    expect(harness.connections.get(connA.id)?.status).toBe("ERROR");
    expect(harness.connections.get(connA.id)?.quotaConfidence).toBe("UNKNOWN");

    // Cross-org pool isolation
    const poolService = new StoragePoolService({ prisma: harness.prisma });
    const poolB = await poolService.createPool(ownerB, orgB.id, { name: "Org B Pool" });
    await expect(poolService.getPool(ownerA, orgB.id, poolB.id)).rejects.toThrow(ForbiddenError);
    await expect(poolService.getPool(ownerA, orgA.id, poolB.id)).rejects.toThrow(NotFoundError);
    await expect(
      poolService.createPool(ownerA, orgA.id, {
        name: "Cross Tenant Member",
        members: [{ providerConnectionId: harness.seedDriveConnection(orgB.id, { name: "b" }).id }],
      }),
    ).rejects.toThrow(NotFoundError);
  });
});
