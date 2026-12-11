import { randomBytes, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { EnvKeyManagementProvider, decryptJsonCredential } from "@buckit/crypto";
import {
  Prisma,
  SYSTEM_ROLES,
  type AuditEvent,
  type BuckItPrismaClient,
  type Membership,
  type Organization,
  type Project,
  type ProviderOAuthState,
  type Role,
  type RoleKey,
  type StorageProviderConnection,
} from "@buckit/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
  type AuthenticatedActor,
} from "@buckit/identity";
import { createLogger } from "@buckit/logger";
import { describe, expect, it, vi } from "vitest";
import { GoogleDriveTransportError, type GoogleDriveTransport } from "./adapters/google-drive.js";
import type { S3HealthTransport } from "./adapters/s3-compatible.js";
import { PROVIDER_CAPABILITIES } from "./contract.js";
import { isSafeEndpointUrl, maskSecretPreview } from "./schemas.js";
import { ProviderConnectionService } from "./service.js";

const KEY_1 = randomBytes(32).toString("hex");
const KEY_2 = randomBytes(32).toString("hex");

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "providers-test", level: "silent", destination });
}

function makePrismaError(code: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("Mock error", {
    code,
    clientVersion: "7.10.1",
  });
}

function createMockProvidersPrisma() {
  const now = () => new Date();
  const organizations = new Map<string, Organization>();
  const roles = new Map<RoleKey, Role>();
  const memberships: Membership[] = [];
  const projects = new Map<string, Project>();
  const connections = new Map<string, StorageProviderConnection>();
  const oauthStates = new Map<string, ProviderOAuthState>();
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
    const role = [...roles.values()].find((r) => r.id === id);
    if (!role) throw new Error(`Missing role ${id}`);
    return role;
  };

  const db = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(db),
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
    project: {
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const p = projects.get(where.id_organizationId.id);
        if (!p || p.organizationId !== where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        return Promise.resolve(p);
      },
    },
    storageProviderConnection: {
      findMany: ({ where }: { where: { organizationId: string } }) =>
        Promise.resolve(
          [...connections.values()].filter((c) => c.organizationId === where.organizationId),
        ),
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
      create: ({ data }: { data: Omit<StorageProviderConnection, "createdAt" | "updatedAt"> }) => {
        if (
          [...connections.values()].some(
            (c) => c.organizationId === data.organizationId && c.name === data.name,
          )
        ) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const row: StorageProviderConnection = {
          id: data.id ?? randomUUID(),
          organizationId: data.organizationId,
          projectId: data.projectId ?? null,
          name: data.name,
          providerType: data.providerType,
          status: data.status,
          publicConfig: data.publicConfig,
          credentialsEncrypted: data.credentialsEncrypted ?? null,
          encryptionKeyId: data.encryptionKeyId ?? null,
          tokenExpiresAt: data.tokenExpiresAt ?? null,
          quotaTotalBytes: data.quotaTotalBytes ?? null,
          quotaUsedBytes: data.quotaUsedBytes ?? null,
          quotaAvailableBytes: data.quotaAvailableBytes ?? null,
          quotaSyncedAt: data.quotaSyncedAt ?? null,
          quotaConfidence: data.quotaConfidence ?? "UNKNOWN",
          reservedBytes: data.reservedBytes ?? 0n,
          rateLimitedUntil: data.rateLimitedUntil ?? null,
          consecutiveFailures: data.consecutiveFailures ?? 0,
          lastHealthCheckAt: data.lastHealthCheckAt ?? null,
          lastHealthStatus: data.lastHealthStatus ?? null,
          lastErrorCode: data.lastErrorCode ?? null,
          lastErrorMessage: data.lastErrorMessage ?? null,
          createdById: data.createdById ?? null,
          createdAt: now(),
          updatedAt: now(),
        };
        connections.set(row.id, row);
        return Promise.resolve(row);
      },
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
    providerOAuthState: {
      create: ({ data }: { data: Omit<ProviderOAuthState, "id" | "consumedAt" | "createdAt"> }) => {
        const row: ProviderOAuthState = {
          id: randomUUID(),
          stateHash: data.stateHash,
          organizationId: data.organizationId,
          projectId: data.projectId ?? null,
          connectionName: data.connectionName,
          codeVerifierEncrypted: data.codeVerifierEncrypted,
          createdById: data.createdById,
          expiresAt: data.expiresAt,
          consumedAt: null,
          createdAt: now(),
        };
        oauthStates.set(row.stateHash, row);
        return Promise.resolve(row);
      },
      updateMany: ({
        where,
        data,
      }: {
        where: {
          stateHash: string;
          createdById: string;
          organizationId?: string;
          consumedAt: null;
          expiresAt: { gt: Date };
        };
        data: { consumedAt: Date };
      }) => {
        const row = oauthStates.get(where.stateHash);
        if (
          !row ||
          row.createdById !== where.createdById ||
          (where.organizationId !== undefined && row.organizationId !== where.organizationId) ||
          row.consumedAt !== null ||
          row.expiresAt <= where.expiresAt.gt
        ) {
          return Promise.resolve({ count: 0 });
        }
        oauthStates.set(where.stateHash, { ...row, consumedAt: data.consumedAt });
        return Promise.resolve({ count: 1 });
      },
      findUnique: ({ where }: { where: { stateHash: string } }) =>
        Promise.resolve(oauthStates.get(where.stateHash) ?? null),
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

  function seedOrgAndActor(
    slug: string,
    roleKey: RoleKey,
  ): {
    org: Organization;
    project: Project;
    actor: AuthenticatedActor;
  } {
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
    const role = roles.get(roleKey)!;
    memberships.push({
      id: randomUUID(),
      organizationId: org.id,
      userId,
      roleId: role.id,
      status: "ACTIVE",
      createdAt: now(),
      updatedAt: now(),
    });

    const project: Project = {
      id: randomUUID(),
      organizationId: org.id,
      name: `${slug}-proj`,
      slug: `${slug}-proj`,
      description: null,
      status: "ACTIVE",
      createdById: userId,
      createdAt: now(),
      updatedAt: now(),
    };
    projects.set(project.id, project);

    const actor: AuthenticatedActor = {
      userId,
      sessionId: randomUUID(),
      email: `${roleKey.toLowerCase()}@${slug}.test`,
      name: `${slug} ${roleKey}`,
    };

    return { org, project, actor };
  }

  return {
    prisma: db as unknown as BuckItPrismaClient,
    seedOrgAndActor,
    addMember(orgId: string, roleKey: RoleKey): AuthenticatedActor {
      const userId = randomUUID();
      const role = roles.get(roleKey)!;
      memberships.push({
        id: randomUUID(),
        organizationId: orgId,
        userId,
        roleId: role.id,
        status: "ACTIVE",
        createdAt: now(),
        updatedAt: now(),
      });
      return {
        userId,
        sessionId: randomUUID(),
        email: `${roleKey.toLowerCase()}-${userId.slice(0, 6)}@org.test`,
        name: roleKey,
      };
    },
    connections,
    auditEvents,
  };
}

describe("@buckit/providers", () => {
  it("declares honest capabilities and enforces SSRF endpoint guardrails", () => {
    expect(PROVIDER_CAPABILITIES.GOOGLE_DRIVE.supportsQuota).toBe(true);
    expect(PROVIDER_CAPABILITIES.GOOGLE_DRIVE.consistencyModel).toBe("eventual");
    expect(PROVIDER_CAPABILITIES.S3_COMPATIBLE.supportsQuota).toBe(false);
    expect(PROVIDER_CAPABILITIES.S3_COMPATIBLE.consistencyModel).toBe("strong");

    expect(isSafeEndpointUrl("https://s3.us-east-1.amazonaws.com")).toBe(true);
    expect(isSafeEndpointUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isSafeEndpointUrl("http://metadata.google.internal")).toBe(false);
    expect(isSafeEndpointUrl("https://user:pass@s3.example.com")).toBe(false);
    expect(maskSecretPreview("AKIAIOSFODNN7EXAMPLE")).toBe("AKIA****MPLE");
  });

  it("configures S3-compatible provider, encrypts credentials at rest, never leaks secrets, and runs health checks", async () => {
    const harness = createMockProvidersPrisma();
    const { org, project, actor } = harness.seedOrgAndActor("acme", "OWNER");
    const kms = EnvKeyManagementProvider.fromConfig(`k1:${KEY_1}`, "k1");

    const headBucket = vi.fn().mockResolvedValue(undefined);
    const s3Transport: S3HealthTransport = { headBucket };

    const service = new ProviderConnectionService({
      prisma: harness.prisma,
      kms,
      logger: createSilentLogger(),
      s3Transport,
    });

    const created = await service.createS3Connection(actor, org.id, {
      name: "MinIO Primary",
      projectId: project.id,
      endpoint: "https://minio.acme.internal:9000",
      region: "us-east-1",
      bucket: "acme-raw-blobs",
      forcePathStyle: true,
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    });

    expect(headBucket).toHaveBeenCalledTimes(1);
    expect(created.status).toBe("CONNECTED");
    expect(created.encryptionKeyId).toBe("k1");
    expect(created.publicConfig.accessKeyIdPreview).toBe("AKIA****MPLE");

    // Verify no secrets in serialized DTO or audit events
    const serializedDto = JSON.stringify(created);
    expect(serializedDto).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(serializedDto).not.toContain("wJalrXUtnFEMI");
    expect(serializedDto).not.toContain("credentialsEncrypted");

    const auditJson = JSON.stringify(harness.auditEvents);
    expect(auditJson).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(auditJson).not.toContain("wJalrXUtnFEMI");

    // Verify stored ciphertext decrypts cleanly with correct AAD
    const rawRow = harness.connections.get(created.id)!;
    const decrypted = await decryptJsonCredential<{
      accessKeyId: string;
      secretAccessKey: string;
    }>(kms, rawRow.credentialsEncrypted, `provider-conn:${org.id}:${created.id}`);
    expect(decrypted.accessKeyId).toBe("AKIAIOSFODNN7EXAMPLE");
    expect(decrypted.secretAccessKey).toBe("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY");

    // Simulated S3 failure marks ERROR and redacts any embedded secret
    headBucket.mockRejectedValueOnce(
      new Error(
        "AccessDenied for key AKIAIOSFODNN7EXAMPLE secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      ),
    );
    const healthFail = await service.checkProviderHealth(actor, org.id, created.id);
    expect(healthFail.healthy).toBe(false);
    expect(healthFail.connection.status).toBe("ERROR");
    expect(healthFail.connection.lastErrorMessage).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(healthFail.connection.lastErrorMessage).not.toContain("wJalrXUtnFEMI");
    expect(healthFail.quota.supported).toBe(false);
  });

  it("handles Google Drive OAuth connect, callback, auto-refresh, revoked-token handling, rotation, and disconnect", async () => {
    const harness = createMockProvidersPrisma();
    const { org, actor } = harness.seedOrgAndActor("drive-org", "OWNER");
    let kms = EnvKeyManagementProvider.fromConfig(`k1:${KEY_1}`, "k1");

    const refreshAccessToken = vi.fn().mockResolvedValue({
      accessToken: "ya29.refreshed-access-token",
      refreshToken: "1//initial-refresh-token",
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const revokeToken = vi.fn().mockResolvedValue(undefined);
    const getDriveAbout = vi.fn().mockResolvedValue({
      emailAddress: "storage@drive-org.test",
      permissionId: "perm-123",
      quotaLimitBytes: 1099511627776n,
      quotaUsageBytes: 1073741824n,
    });

    const googleTransport: GoogleDriveTransport = {
      buildAuthorizationUrl: ({ state, codeChallenge }) =>
        `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}&code_challenge=${encodeURIComponent(codeChallenge)}`,
      exchangeCode: vi.fn().mockResolvedValue({
        accessToken: "ya29.initial-access-token",
        refreshToken: "1//initial-refresh-token",
        expiresAt: new Date(Date.now() + 60_000), // expires within 5m refresh buffer
        scope: "https://www.googleapis.com/auth/drive.file",
        tokenType: "Bearer",
      }),
      refreshAccessToken,
      revokeToken,
      getDriveAbout,
    };

    const service = new ProviderConnectionService({
      prisma: harness.prisma,
      kms,
      logger: createSilentLogger(),
      googleOAuthConfig: {
        clientId: "google-client-id",
        clientSecret: "google-client-secret",
        redirectUri: "http://localhost:3001/api/v1/providers/google-drive/oauth/callback",
      },
      googleTransport,
    });

    // 1. Initiate OAuth
    const started = await service.startGoogleDriveOAuth(actor, org.id, {
      name: "Drive Pool 1",
    });
    const parsedUrl = new URL(started.authorizationUrl);
    const state = parsedUrl.searchParams.get("state")!;
    expect(state).toBeTruthy();

    // 2. Complete OAuth callback
    const connected = await service.completeGoogleDriveOAuth(
      actor,
      { code: "auth-code-1", state },
      org.id,
    );
    expect(connected.status).toBe("CONNECTED");
    expect(connected.publicConfig.googleAccountEmail).toBe("storage@drive-org.test");
    expect(connected.quotaTotalBytes).toBe("1099511627776");
    expect(connected.quotaUsedBytes).toBe("1073741824");
    expect(connected.quotaAvailableBytes).toBe((1099511627776n - 1073741824n).toString());
    expect(JSON.stringify(connected)).not.toContain("ya29.");
    expect(JSON.stringify(connected)).not.toContain("1//initial-refresh-token");

    // Replaying the same state must fail
    await expect(
      service.completeGoogleDriveOAuth(actor, { code: "auth-code-1", state }, org.id),
    ).rejects.toThrow(ForbiddenError);

    // 3. Health check triggers automatic refresh because token expires within 5 minutes
    const health = await service.checkProviderHealth(actor, org.id, connected.id);
    expect(health.healthy).toBe(true);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(getDriveAbout).toHaveBeenLastCalledWith({
      accessToken: "ya29.refreshed-access-token",
      abortSignal: undefined,
    });

    // 4. Key rotation k1 -> k2
    kms = EnvKeyManagementProvider.fromConfig(`k1:${KEY_1},k2:${KEY_2}`, "k2");
    const rotatingService = new ProviderConnectionService({
      prisma: harness.prisma,
      kms,
      logger: createSilentLogger(),
      googleOAuthConfig: {
        clientId: "google-client-id",
        clientSecret: "google-client-secret",
        redirectUri: "http://localhost:3001/api/v1/providers/google-drive/oauth/callback",
      },
      googleTransport,
    });
    const rotated = await rotatingService.rotateConnectionKey(actor, org.id, connected.id);
    expect(rotated.encryptionKeyId).toBe("k2");

    // 5. Revoked refresh token marks connection ERROR without leaking token
    refreshAccessToken.mockRejectedValueOnce(
      new GoogleDriveTransportError(
        "OAUTH_REVOKED",
        401,
        "invalid_grant for 1//initial-refresh-token",
      ),
    );
    await expect(
      rotatingService.refreshGoogleDriveToken(actor, org.id, connected.id),
    ).rejects.toThrow("invalid_grant for [REDACTED]");
    const errored = await rotatingService.getConnection(actor, org.id, connected.id);
    expect(errored.status).toBe("ERROR");
    expect(errored.lastErrorCode).toBe("OAUTH_REVOKED");
    expect(errored.lastErrorMessage).not.toContain("1//initial-refresh-token");

    // 6. Disconnect wipes credentials and revokes token
    const disconnected = await rotatingService.disconnectConnection(actor, org.id, connected.id);
    expect(disconnected.status).toBe("DISCONNECTED");
    expect(disconnected.encryptionKeyId).toBeNull();
    expect(revokeToken).toHaveBeenCalledTimes(1);
    expect(harness.connections.get(connected.id)?.credentialsEncrypted).toBeNull();
    await expect(
      rotatingService.refreshGoogleDriveToken(actor, org.id, connected.id),
    ).rejects.toThrow(ConflictError);
  });

  it("enforces cross-organization isolation, project ownership, and RBAC boundaries", async () => {
    const harness = createMockProvidersPrisma();
    const { org: orgA, actor: ownerA } = harness.seedOrgAndActor("org-a", "OWNER");
    const { org: orgB, project: projB, actor: ownerB } = harness.seedOrgAndActor("org-b", "OWNER");
    const memberA = harness.addMember(orgA.id, "MEMBER");

    const kms = EnvKeyManagementProvider.fromConfig(`k1:${KEY_1}`, "k1");
    const service = new ProviderConnectionService({
      prisma: harness.prisma,
      kms,
      logger: createSilentLogger(),
      s3Transport: { headBucket: vi.fn().mockResolvedValue(undefined) },
    });

    const connB = await service.createS3Connection(ownerB, orgB.id, {
      name: "Org B Bucket",
      projectId: projB.id,
      endpoint: "https://s3.us-east-1.amazonaws.com",
      region: "us-east-1",
      bucket: "org-b-bucket",
      accessKeyId: "AKIAORGACCESSKEY123",
      secretAccessKey: "orgBsecretKeyValue12345",
    });

    // Cross-org isolation: ownerA cannot touch orgB's provider connection
    await expect(service.listConnections(ownerA, orgB.id)).rejects.toThrow(ForbiddenError);
    await expect(service.getConnection(ownerA, orgB.id, connB.id)).rejects.toThrow(ForbiddenError);
    await expect(service.getConnection(ownerA, orgA.id, connB.id)).rejects.toThrow(NotFoundError);
    await expect(service.checkProviderHealth(ownerA, orgB.id, connB.id)).rejects.toThrow(
      ForbiddenError,
    );
    await expect(service.disconnectConnection(ownerA, orgB.id, connB.id)).rejects.toThrow(
      ForbiddenError,
    );

    // Cross-org projectId binding rejected
    await expect(
      service.createS3Connection(ownerA, orgA.id, {
        name: "Cross Project Conn",
        projectId: projB.id,
        endpoint: "https://s3.us-east-1.amazonaws.com",
        region: "us-east-1",
        bucket: "org-a-bucket",
        accessKeyId: "AKIAORGACCESSKEY999",
        secretAccessKey: "orgAsecretKeyValue12345",
      }),
    ).rejects.toThrow(NotFoundError);

    // SSRF metadata endpoint blocked
    await expect(
      service.createS3Connection(ownerA, orgA.id, {
        name: "Metadata SSRF",
        endpoint: "http://169.254.169.254/latest",
        region: "us-east-1",
        bucket: "ssrf-bucket",
        accessKeyId: "AKIAORGACCESSKEY999",
        secretAccessKey: "orgAsecretKeyValue12345",
      }),
    ).rejects.toThrow(ValidationError);

    // MEMBER can list connections, cannot create or disconnect
    expect(await service.listConnections(memberA, orgA.id)).toEqual([]);
    await expect(
      service.createS3Connection(memberA, orgA.id, {
        name: "Blocked Member Conn",
        endpoint: "https://s3.us-east-1.amazonaws.com",
        region: "us-east-1",
        bucket: "blocked-bucket",
        accessKeyId: "AKIAORGACCESSKEY999",
        secretAccessKey: "orgAsecretKeyValue12345",
      }),
    ).rejects.toThrow(ForbiddenError);
  });
});
