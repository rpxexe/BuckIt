import { randomBytes } from "node:crypto";
import { Writable } from "node:stream";
import { EnvKeyManagementProvider } from "@buckit/crypto";
import { SYSTEM_ROLES, closePgPool, createPgPool, createPrismaClient } from "@buckit/db";
import { createBuckItAuth } from "@buckit/identity";
import { createLogger } from "@buckit/logger";
import type { GoogleDriveTransport, S3HealthTransport } from "@buckit/providers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildManagementApiApp } from "./app.js";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "management-api-it", level: "silent", destination });
}

function extractCookieHeader(setCookieHeaders: string | string[] | undefined): string {
  const list = Array.isArray(setCookieHeaders)
    ? setCookieHeaders
    : setCookieHeaders
      ? [setCookieHeaders]
      : [];
  return list
    .map((entry) => entry.split(";", 1)[0] ?? "")
    .filter((entry) => entry.length > 0)
    .join("; ");
}

describe.skipIf(!testDatabaseUrl)("management-api PostgreSQL + better-auth integration", () => {
  const pool = createPgPool({ connectionString: testDatabaseUrl ?? "", max: 5 });
  const prisma = createPrismaClient(pool);
  const logger = createSilentLogger();
  const key1 = randomBytes(32).toString("hex");
  const key2 = randomBytes(32).toString("hex");
  const kms = EnvKeyManagementProvider.fromConfig(`k1:${key1},k2:${key2}`, "k2");

  const s3Transport: S3HealthTransport = {
    headBucket: vi.fn().mockResolvedValue(undefined),
  };

  const getDriveAboutMock = vi.fn().mockResolvedValue({
    emailAddress: "it-drive@test.local",
    permissionId: "perm-it-1",
    quotaLimitBytes: 53687091200n,
    quotaUsageBytes: 1073741824n,
  });

  const googleTransport: GoogleDriveTransport = {
    buildAuthorizationUrl: ({ state }) =>
      `https://accounts.google.com/o/oauth2/v2/auth?state=${encodeURIComponent(state)}`,
    exchangeCode: vi.fn().mockResolvedValue({
      accessToken: "ya29.it-access-token",
      refreshToken: "1//it-refresh-token",
      expiresAt: new Date(Date.now() + 3600_000),
      scope: "https://www.googleapis.com/auth/drive.file",
      tokenType: "Bearer",
    }),
    refreshAccessToken: vi.fn().mockResolvedValue({
      accessToken: "ya29.it-refreshed-token",
      refreshToken: "1//it-refresh-token",
      expiresAt: new Date(Date.now() + 7200_000),
    }),
    revokeToken: vi.fn().mockResolvedValue(undefined),
    getDriveAbout: getDriveAboutMock,
  };

  const auth = createBuckItAuth({
    prisma,
    secret: "integration-test-auth-secret-at-least-32-chars",
    baseURL: "http://localhost:3001",
    trustedOrigins: ["http://localhost:3000", "http://localhost:3001"],
    isProduction: false,
    logger,
  });

  const app = buildManagementApiApp({
    logger,
    checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
    prisma,
    auth,
    kms,
    googleOAuthConfig: {
      clientId: "it-client-id",
      clientSecret: "it-client-secret",
      redirectUri: "http://localhost:3001/api/v1/providers/google-drive/oauth/callback",
    },
    googleTransport,
    s3Transport,
    trustedOrigins: ["http://localhost:3000", "http://localhost:3001"],
  });

  beforeAll(async () => {
    for (const def of SYSTEM_ROLES) {
      await prisma.role.upsert({
        where: { key: def.key },
        update: {
          name: def.name,
          description: def.description,
          rank: def.rank,
          permissions: [...def.permissions],
        },
        create: {
          key: def.key,
          name: def.name,
          description: def.description,
          rank: def.rank,
          permissions: [...def.permissions],
        },
      });
    }
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    await closePgPool(pool);
  });

  it("handles real sign-up, cookie sessions, cross-org isolation, audit events, and session revocation", async () => {
    const suffix = Date.now().toString(36);
    const aliceEmail = `alice-${suffix}@test.local`;
    const bobEmail = `bob-${suffix}@test.local`;

    // 1. Sign up Alice & Bob via better-auth
    const aliceSignup = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      payload: {
        name: "Alice",
        email: aliceEmail,
        password: "StrongPassword!1234",
      },
    });
    expect(aliceSignup.statusCode).toBe(200);
    const aliceCookies = aliceSignup.headers["set-cookie"];
    const aliceCookie = extractCookieHeader(aliceCookies);
    expect(aliceCookie).toContain("better-auth.session_token=");
    const rawSetCookie = Array.isArray(aliceCookies)
      ? aliceCookies.join("; ")
      : (aliceCookies ?? "");
    expect(rawSetCookie.toLowerCase()).toContain("httponly");
    expect(rawSetCookie.toLowerCase()).toContain("samesite=lax");

    const bobSignup = await app.inject({
      method: "POST",
      url: "/api/auth/sign-up/email",
      payload: {
        name: "Bob",
        email: bobEmail,
        password: "StrongPassword!5678",
      },
    });
    expect(bobSignup.statusCode).toBe(200);
    const bobCookie = extractCookieHeader(bobSignup.headers["set-cookie"]);

    // 2. Alice creates Org A & Project A; Bob creates Org B & Project B
    const orgARes = await app.inject({
      method: "POST",
      url: "/api/v1/orgs",
      headers: { cookie: aliceCookie },
      payload: { name: "Alice Org", slug: `alice-org-${suffix}` },
    });
    expect(orgARes.statusCode).toBe(201);
    const orgAId = orgARes.json<{ organization: { id: string } }>().organization.id;

    const orgBRes = await app.inject({
      method: "POST",
      url: "/api/v1/orgs",
      headers: { cookie: bobCookie },
      payload: { name: "Bob Org", slug: `bob-org-${suffix}` },
    });
    expect(orgBRes.statusCode).toBe(201);
    const orgBId = orgBRes.json<{ organization: { id: string } }>().organization.id;

    const projBRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgBId}/projects`,
      headers: { cookie: bobCookie },
      payload: { name: "Bob Secret Project", slug: `bob-proj-${suffix}` },
    });
    expect(projBRes.statusCode).toBe(201);
    const projBId = projBRes.json<{ project: { id: string } }>().project.id;

    // 3. Negative cross-org authorization checks against real PostgreSQL
    const aliceReadsBobOrg = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgBId}/projects`,
      headers: { cookie: aliceCookie },
    });
    expect(aliceReadsBobOrg.statusCode).toBe(403);

    const aliceReadsBobProjectUnderOwnOrg = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/projects/${projBId}`,
      headers: { cookie: aliceCookie },
    });
    expect(aliceReadsBobProjectUnderOwnOrg.statusCode).toBe(404);

    // 4. Audit events recorded in PostgreSQL for Alice's org
    const auditRes = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/audit-events`,
      headers: { cookie: aliceCookie },
    });
    expect(auditRes.statusCode).toBe(200);
    const auditActions = auditRes
      .json<{ events: Array<{ action: string }> }>()
      .events.map((e) => e.action);
    expect(auditActions).toContain("organization.created");

    // 5. Session revocation takes effect immediately (cookieCache disabled)
    const aliceMe = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: aliceCookie },
    });
    expect(aliceMe.statusCode).toBe(200);
    const aliceSessionId = aliceMe.json<{ session: { id: string } }>().session.id;

    const revokeRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/sessions/${aliceSessionId}`,
      headers: { cookie: aliceCookie },
    });
    expect(revokeRes.statusCode).toBe(204);

    const afterRevoke = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: aliceCookie },
    });
    expect(afterRevoke.statusCode).toBe(401);

    // 6. Seeded account sign-in works with better-auth and suspended users are blocked
    const seededLogin = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      payload: {
        email: "owner@acme.buckit.local",
        password: process.env["SEED_DEV_PASSWORD"] ?? "BuckItDev!1234",
      },
    });
    expect(seededLogin.statusCode).toBe(200);
    const seededCookie = extractCookieHeader(seededLogin.headers["set-cookie"]);
    expect(seededCookie).toContain("better-auth.session_token=");

    await prisma.user.update({
      where: { email: bobEmail },
      data: { status: "SUSPENDED" },
    });
    const suspendedCheck = await app.inject({
      method: "GET",
      url: "/api/v1/me",
      headers: { cookie: bobCookie },
    });
    expect(suspendedCheck.statusCode).toBe(403);

    // 7. Provider connections lifecycle over HTTP + PostgreSQL (S3 + Google Drive OAuth + isolation)
    const s3CreateRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/providers/s3`,
      headers: { cookie: seededCookie },
      payload: {
        name: `MinIO-${suffix}`,
        endpoint: "https://minio.local:9000",
        region: "us-east-1",
        bucket: "buckit-test-bucket",
        accessKeyId: "AKIATESTACCESSKEY123",
        secretAccessKey: "super-secret-s3-credential-value",
      },
    });
    // seededCookie belongs to owner@acme.buckit.local, NOT orgAId -> must return 403!
    expect(s3CreateRes.statusCode).toBe(403);

    // Re-authenticate Alice? Alice's session was self-revoked in step 5, so sign in as Alice again
    const aliceLogin = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      payload: { email: aliceEmail, password: "StrongPassword!1234" },
    });
    expect(aliceLogin.statusCode).toBe(200);
    const aliceCookie2 = extractCookieHeader(aliceLogin.headers["set-cookie"]);

    const aliceS3Res = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/providers/s3`,
      headers: { cookie: aliceCookie2 },
      payload: {
        name: `MinIO-${suffix}`,
        endpoint: "https://minio.local:9000",
        region: "us-east-1",
        bucket: "buckit-test-bucket",
        accessKeyId: "AKIATESTACCESSKEY123",
        secretAccessKey: "super-secret-s3-credential-value",
      },
    });
    expect(aliceS3Res.statusCode).toBe(201);
    expect(aliceS3Res.body).not.toContain("AKIATESTACCESSKEY123");
    expect(aliceS3Res.body).not.toContain("super-secret-s3-credential-value");

    const oauthStart = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/providers/google-drive/oauth/start`,
      headers: { cookie: aliceCookie2 },
      payload: { name: `Drive-${suffix}` },
    });
    expect(oauthStart.statusCode).toBe(201);
    const authUrl = oauthStart.json<{ authorizationUrl: string }>().authorizationUrl;
    const oauthState = new URL(authUrl).searchParams.get("state")!;

    const oauthCallback = await app.inject({
      method: "GET",
      url: `/api/v1/providers/google-drive/oauth/callback?code=it-code-1&state=${encodeURIComponent(oauthState)}`,
      headers: { cookie: aliceCookie2 },
    });
    expect(oauthCallback.statusCode).toBe(200);
    expect(oauthCallback.body).not.toContain("ya29.it-access-token");
    expect(oauthCallback.body).not.toContain("1//it-refresh-token");
    const driveProviderId = oauthCallback.json<{ provider: { id: string } }>().provider.id;

    const healthRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/providers/${driveProviderId}/health-check`,
      headers: { cookie: aliceCookie2 },
    });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json()).toMatchObject({
      healthy: true,
      quota: {
        supported: true,
        totalBytes: "53687091200",
        usedBytes: "1073741824",
      },
    });

    const disconnectRes = await app.inject({
      method: "DELETE",
      url: `/api/v1/orgs/${orgAId}/providers/${driveProviderId}`,
      headers: { cookie: aliceCookie2 },
    });
    expect(disconnectRes.statusCode).toBe(200);
    expect(disconnectRes.json()).toMatchObject({
      provider: { status: "DISCONNECTED" },
    });

    // 8. Phase 4 multi-account Google Drive pool, policies, sync refresh & concurrent FOR UPDATE allocation
    const connectPoolDrive = async (
      label: string,
      email: string,
      permissionId: string,
      quotaLimitBytes: bigint,
      quotaUsageBytes: bigint,
    ): Promise<string> => {
      getDriveAboutMock.mockResolvedValueOnce({
        emailAddress: email,
        permissionId,
        quotaLimitBytes,
        quotaUsageBytes,
      });

      const startRes = await app.inject({
        method: "POST",
        url: `/api/v1/orgs/${orgAId}/providers/google-drive/oauth/start`,
        headers: { cookie: aliceCookie2 },
        payload: { name: `${label}-${suffix}` },
      });
      expect(startRes.statusCode).toBe(201);
      const url = startRes.json<{ authorizationUrl: string }>().authorizationUrl;
      const state = new URL(url).searchParams.get("state")!;

      const cbRes = await app.inject({
        method: "GET",
        url: `/api/v1/providers/google-drive/oauth/callback?code=${encodeURIComponent(label)}&state=${encodeURIComponent(state)}`,
        headers: { cookie: aliceCookie2 },
      });
      expect(cbRes.statusCode).toBe(200);
      return cbRes.json<{ provider: { id: string } }>().provider.id;
    };

    const drive1Id = await connectPoolDrive(
      "PoolDrive1",
      "pool-drive-1@test.local",
      `perm-pool-1-${suffix}`,
      2000n,
      1000n, // 1000 available
    );
    const drive2Id = await connectPoolDrive(
      "PoolDrive2",
      "pool-drive-2@test.local",
      `perm-pool-2-${suffix}`,
      4000n,
      500n, // 3500 available
    );

    const createPoolRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/pools`,
      headers: { cookie: aliceCookie2 },
      payload: {
        name: `Drive Pool ${suffix}`,
        allocationPolicy: "MOST_AVAILABLE",
        minFreeReserveBytes: 0,
        members: [
          { providerConnectionId: drive1Id, priority: 1 },
          { providerConnectionId: drive2Id, priority: 2 },
        ],
      },
    });
    expect(createPoolRes.statusCode).toBe(201);
    const createdPool = createPoolRes.json<{
      pool: {
        id: string;
        summary: {
          estimatedUsableBytes: string;
          isCapacityGuaranteed: boolean;
          disclaimer: string;
        };
        members: Array<{ providerConnectionId: string }>;
      };
    }>().pool;
    expect(createdPool.summary.estimatedUsableBytes).toBe("4500");
    expect(createdPool.summary.isCapacityGuaranteed).toBe(false);
    expect(createdPool.summary.disclaimer.toLowerCase()).toContain(
      "do not guarantee commercial storage",
    );
    expect(createdPool.members).toHaveLength(2);

    // MOST_AVAILABLE picks drive2 (3500 free -> 2500 free)
    const allocMostAvail = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/pools/${createdPool.id}/allocate`,
      headers: { cookie: aliceCookie2 },
      payload: { requiredBytes: 1000, purpose: "it-most-avail" },
    });
    expect(allocMostAvail.statusCode).toBe(201);
    expect(allocMostAvail.json()).toMatchObject({
      policyApplied: "MOST_AVAILABLE",
      isCapacityGuaranteed: false,
      selectedConnection: { id: drive2Id },
    });

    // Switch to PRIORITY -> priority 1 (drive1, 1000 free) wins over priority 2 (drive2, 2500 free)
    const patchPriority = await app.inject({
      method: "PATCH",
      url: `/api/v1/orgs/${orgAId}/pools/${createdPool.id}`,
      headers: { cookie: aliceCookie2 },
      payload: { allocationPolicy: "PRIORITY" },
    });
    expect(patchPriority.statusCode).toBe(200);

    const allocPriority = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/pools/${createdPool.id}/allocate`,
      headers: { cookie: aliceCookie2 },
      payload: { requiredBytes: 400, purpose: "it-priority" },
    });
    expect(allocPriority.statusCode).toBe(201);
    expect(allocPriority.json()).toMatchObject({
      policyApplied: "PRIORITY",
      selectedConnection: { id: drive1Id },
    });

    // Concurrent PostgreSQL FOR UPDATE race:
    // drive1 has 600 remaining, drive2 has 2500 remaining.
    // Two parallel requests for 1600 bytes -> exactly ONE succeeds (201), ONE fails (409).
    const [raceA, raceB] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/orgs/${orgAId}/pools/${createdPool.id}/allocate`,
        headers: { cookie: aliceCookie2 },
        payload: { requiredBytes: 1600, purpose: "race-a" },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/orgs/${orgAId}/pools/${createdPool.id}/allocate`,
        headers: { cookie: aliceCookie2 },
        payload: { requiredBytes: 1600, purpose: "race-b" },
      }),
    ]);

    const raceStatuses = [raceA.statusCode, raceB.statusCode].sort();
    expect(raceStatuses).toEqual([201, 409]);

    const winnerRes = raceA.statusCode === 201 ? raceA : raceB;
    const winnerReservationId = winnerRes.json<{ reservation: { id: string } }>().reservation.id;

    // Release the reservation and verify 1600 can be allocated again
    const releaseRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/pools/${createdPool.id}/reservations/${winnerReservationId}/release`,
      headers: { cookie: aliceCookie2 },
    });
    expect(releaseRes.statusCode).toBe(200);
    expect(releaseRes.json()).toMatchObject({
      reservation: { id: winnerReservationId, status: "RELEASED" },
    });

    const retryAlloc = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/pools/${createdPool.id}/allocate`,
      headers: { cookie: aliceCookie2 },
      payload: { requiredBytes: 1600, purpose: "after-release" },
    });
    expect(retryAlloc.statusCode).toBe(201);

    // Sync refresh across pool members + cross-org pool isolation
    const syncRefreshRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/pools/${createdPool.id}/refresh`,
      headers: { cookie: aliceCookie2 },
      payload: { mode: "sync" },
    });
    expect(syncRefreshRes.statusCode).toBe(200);
    expect(syncRefreshRes.json()).toMatchObject({
      mode: "sync",
      results: [
        { connectionId: drive1Id, healthy: true },
        { connectionId: drive2Id, healthy: true },
      ],
    });

    const bobPoolRes = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/pools/${createdPool.id}`,
      headers: { cookie: bobCookie },
    });
    expect(bobPoolRes.statusCode).toBe(403);

    // 9. Phase 5 storage policies, buckets, idempotency, safe overwrite, rollback, and concurrent FOR UPDATE placement
    const drive3Id = await connectPoolDrive(
      "StorageDrive3",
      "storage-drive-3@test.local",
      `perm-storage-3-${suffix}`,
      5000n,
      1000n, // 4000 available
    );
    const s3Id = aliceS3Res.json<{ provider: { id: string } }>().provider.id;

    // 9a. Create PREFERRED_PROVIDER_GROUP policy preferring drive3 over S3 fallback, plus a PINNED_PROVIDER policy
    const groupPolicyRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/storage-policies`,
      headers: { cookie: aliceCookie2 },
      payload: {
        name: `GroupPolicy-${suffix}`,
        mode: "PREFERRED_PROVIDER_GROUP",
        allocationPolicy: "PRIORITY",
        members: [
          { providerConnectionId: drive3Id, priority: 1, isPreferred: true },
          { providerConnectionId: s3Id, priority: 2, isPreferred: false },
        ],
      },
    });
    expect(groupPolicyRes.statusCode).toBe(201);
    const groupPolicyId = groupPolicyRes.json<{ policy: { id: string } }>().policy.id;

    const pinnedPolicyRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/storage-policies`,
      headers: { cookie: aliceCookie2 },
      payload: {
        name: `PinnedDrive3-${suffix}`,
        mode: "PINNED_PROVIDER",
        pinnedProviderConnectionId: drive3Id,
      },
    });
    expect(pinnedPolicyRes.statusCode).toBe(201);
    const pinnedPolicyId = pinnedPolicyRes.json<{ policy: { id: string } }>().policy.id;

    // 9b. Create Org A project & create a unique bucket
    const createProjectRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/projects`,
      headers: { cookie: aliceCookie2 },
      payload: { name: `Phase5 Project ${suffix}`, slug: `p5-${suffix}` },
    });
    expect(createProjectRes.statusCode).toBe(201);
    const projectId = createProjectRes.json<{ project: { id: string } }>().project.id;

    const bucketName = `it-assets-${suffix}`;
    const createBucketRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets`,
      headers: { cookie: aliceCookie2 },
      payload: {
        name: bucketName,
        projectId,
        defaultStoragePolicyId: groupPolicyId,
      },
    });
    expect(createBucketRes.statusCode).toBe(201);
    const bucketId = createBucketRes.json<{ bucket: { id: string } }>().bucket.id;

    // Duplicate bucket name in same org -> 409
    const dupBucketRes = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets`,
      headers: { cookie: aliceCookie2 },
      payload: { name: bucketName, projectId },
    });
    expect(dupBucketRes.statusCode).toBe(409);

    // 9c. Upload v1 with Idempotency-Key: INITIATED -> RESERVED -> UPLOADING -> PROVIDER_STORED -> COMPLETED
    const initV1 = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads`,
      headers: { cookie: aliceCookie2, "idempotency-key": `init-v1-${suffix}` },
      payload: {
        key: "configs/app.json",
        expectedBytes: 1000,
        contentType: "application/json",
      },
    });
    expect(initV1.statusCode).toBe(201);
    const uploadV1Id = initV1.json<{ upload: { id: string } }>().upload.id;

    const initV1Replay = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads`,
      headers: { cookie: aliceCookie2, "idempotency-key": `init-v1-${suffix}` },
      payload: {
        key: "configs/app.json",
        expectedBytes: 1000,
        contentType: "application/json",
      },
    });
    expect(initV1Replay.statusCode).toBe(200);
    expect(initV1Replay.json()).toMatchObject({ replayed: true, upload: { id: uploadV1Id } });

    const initV1Mismatch = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads`,
      headers: { cookie: aliceCookie2, "idempotency-key": `init-v1-${suffix}` },
      payload: {
        key: "configs/app.json",
        expectedBytes: 9999,
        contentType: "application/json",
      },
    });
    expect(initV1Mismatch.statusCode).toBe(409);

    const reserveV1 = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${uploadV1Id}/reserve`,
      headers: { cookie: aliceCookie2 },
      payload: {},
    });
    expect(reserveV1.statusCode).toBe(200);
    expect(reserveV1.json()).toMatchObject({
      upload: { status: "RESERVED" },
      selectedConnection: { id: drive3Id },
    });

    const uploadingV1 = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${uploadV1Id}/uploading`,
      headers: { cookie: aliceCookie2 },
    });
    expect(uploadingV1.statusCode).toBe(200);
    expect(uploadingV1.json()).toMatchObject({ upload: { status: "UPLOADING" } });

    const storedV1 = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${uploadV1Id}/provider-stored`,
      headers: { cookie: aliceCookie2 },
      payload: { remoteFileId: "it-drive-v1", remoteEtag: '"v1"', actualBytes: 1000 },
    });
    expect(storedV1.statusCode).toBe(200);
    expect(storedV1.json()).toMatchObject({ upload: { status: "PROVIDER_STORED" } });

    const commitV1 = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${uploadV1Id}/commit`,
      headers: { cookie: aliceCookie2, "idempotency-key": `commit-v1-${suffix}` },
      payload: { actualBytes: 1000 },
    });
    expect(commitV1.statusCode).toBe(200);
    expect(commitV1.json()).toMatchObject({
      upload: { status: "COMPLETED", targetVersion: "1" },
      object: { currentVersion: "1", sizeBytes: "1000" },
    });

    // 9d. In-flight overwrite reaching PROVIDER_STORED then rolled back without remote cleanup -> RECONCILIATION_REQUIRED, v1 preserved
    const overwriteAbort = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/reserve`,
      headers: { cookie: aliceCookie2 },
      payload: { key: "configs/app.json", expectedBytes: 500, storagePolicyId: pinnedPolicyId },
    });
    expect(overwriteAbort.statusCode).toBe(201);
    const abortId = overwriteAbort.json<{ upload: { id: string } }>().upload.id;
    await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${abortId}/uploading`,
      headers: { cookie: aliceCookie2 },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${abortId}/provider-stored`,
      headers: { cookie: aliceCookie2 },
      payload: { remoteFileId: "it-orphan-v2" },
    });
    const rollbackRecon = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${abortId}/rollback`,
      headers: { cookie: aliceCookie2 },
      payload: { reasonCode: "CHECKSUM_MISMATCH", remoteCleanedUp: false },
    });
    expect(rollbackRecon.statusCode).toBe(200);
    expect(rollbackRecon.json()).toMatchObject({ upload: { status: "RECONCILIATION_REQUIRED" } });

    // Confirm remote cleanup -> FAILED and v1 still active
    const reconcileClean = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${abortId}/reconcile`,
      headers: { cookie: aliceCookie2 },
      payload: { resolution: "CLEANUP_CONFIRMED" },
    });
    expect(reconcileClean.statusCode).toBe(200);
    expect(reconcileClean.json()).toMatchObject({ upload: { status: "FAILED" } });

    const objCheckV1 = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/object?key=${encodeURIComponent("configs/app.json")}`,
      headers: { cookie: aliceCookie2 },
    });
    expect(objCheckV1.statusCode).toBe(200);
    expect(objCheckV1.json()).toMatchObject({
      object: { currentVersion: "1", sizeBytes: "1000" },
    });

    // 9e. Safe overwrite commit -> version 2
    const overwriteV2 = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/reserve`,
      headers: { cookie: aliceCookie2 },
      payload: {
        key: "configs/app.json",
        expectedBytes: 2000,
        expectedVersion: 1,
        storagePolicyId: pinnedPolicyId,
      },
    });
    expect(overwriteV2.statusCode).toBe(201);
    const v2Id = overwriteV2.json<{ upload: { id: string } }>().upload.id;
    await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${v2Id}/uploading`,
      headers: { cookie: aliceCookie2 },
    });
    await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${v2Id}/provider-stored`,
      headers: { cookie: aliceCookie2 },
      payload: { remoteFileId: "it-drive-v2", remoteEtag: '"v2"', actualBytes: 2000 },
    });
    const commitV2 = await app.inject({
      method: "POST",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/${v2Id}/commit`,
      headers: { cookie: aliceCookie2 },
      payload: {},
    });
    expect(commitV2.statusCode).toBe(200);
    expect(commitV2.json()).toMatchObject({
      upload: { status: "COMPLETED", targetVersion: "2" },
      object: { currentVersion: "2", sizeBytes: "2000" },
    });

    // 9f. Concurrent FOR UPDATE placement race against remaining 1000 bytes on pinned drive3:
    // two simultaneous 600-byte placements -> exactly ONE succeeds (201) and ONE fails (409)!
    const [placeRaceA, placeRaceB] = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/reserve`,
        headers: { cookie: aliceCookie2 },
        payload: { key: "race-a.bin", expectedBytes: 600, storagePolicyId: pinnedPolicyId },
      }),
      app.inject({
        method: "POST",
        url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}/uploads/reserve`,
        headers: { cookie: aliceCookie2 },
        payload: { key: "race-b.bin", expectedBytes: 600, storagePolicyId: pinnedPolicyId },
      }),
    ]);
    expect([placeRaceA.statusCode, placeRaceB.statusCode].sort()).toEqual([201, 409]);

    // 9g. Cross-organization bucket isolation
    const bobBucketRes = await app.inject({
      method: "GET",
      url: `/api/v1/orgs/${orgAId}/buckets/${bucketId}`,
      headers: { cookie: bobCookie },
    });
    expect(bobBucketRes.statusCode).toBe(403);

    // 10. Phase 11 usage metering, plan quotas, billing adapters, and reconciliation routes
    const adaptersRes = await app.inject({
      method: "GET",
      url: "/api/v1/billing/adapters",
      headers: { cookie: aliceCookie2 },
    });
    expect(adaptersRes.statusCode).toBe(200);
    expect(
      adaptersRes
        .json<{ adapters: Array<{ providerKey: string }> }>()
        .adapters.map((a) => a.providerKey),
    ).toEqual(expect.arrayContaining(["none", "manual"]));

    // Non-platform-admin rejected on admin plan creation
    const blockedPlanCreate = await app.inject({
      method: "POST",
      url: "/api/v1/admin/plans",
      headers: { cookie: aliceCookie2 },
      payload: { slug: `it-plan-${suffix}`, name: "Blocked Plan" },
    });
    expect(blockedPlanCreate.statusCode).toBe(403);

    // Promote Alice to platform admin & create a tight quota plan
    await prisma.user.update({
      where: { email: aliceEmail },
      data: { isPlatformAdmin: true },
    });

    const createPlanRes = await app.inject({
      method: "POST",
      url: "/api/v1/admin/plans",
      headers: { cookie: aliceCookie2 },
      payload: {
        slug: `it-plan-${suffix}`,
        name: "Integration Tight Plan",
        isPublic: true,
        maxStorageBytes: "50000",
        maxBuckets: 1,
        maxProviderConnections: 4,
        maxAccessKeys: 1,
        hardQuotaEnforcement: true,
      },
    });
    expect(createPlanRes.statusCode).toBe(201);
    const createdPlanId = createPlanRes.json<{ plan: { id: string } }>().plan.id;

    try {
      const assignRes = await app.inject({
        method: "PUT",
        url: `/api/v1/admin/orgs/${orgAId}/plan`,
        headers: { cookie: aliceCookie2 },
        payload: {
          planId: createdPlanId,
          billingAdapterKey: "manual",
        },
      });
      expect(assignRes.statusCode).toBe(200);
      expect(assignRes.json()).toMatchObject({
        plan: {
          planId: createdPlanId,
          billingAdapterKey: "manual",
          maxBuckets: 1,
          maxAccessKeys: 1,
        },
      });

      const orgProjRes = await app.inject({
        method: "GET",
        url: `/api/v1/orgs/${orgAId}/projects`,
        headers: { cookie: aliceCookie2 },
      });
      const firstProjId = orgProjRes.json<{ projects: Array<{ id: string }> }>().projects[0]!.id;

      // Second bucket creation blocked because bucketId already exists (maxBuckets = 1)
      const blockedBucketRes = await app.inject({
        method: "POST",
        url: `/api/v1/orgs/${orgAId}/buckets`,
        headers: { cookie: aliceCookie2 },
        payload: { projectId: firstProjId, name: `quota-blocked-${suffix}` },
      });
      expect(blockedBucketRes.statusCode).toBe(403);
      expect(blockedBucketRes.json()).toMatchObject({ error: "PLAN_QUOTA_EXCEEDED" });

      // First access key succeeds, second access key blocked (maxAccessKeys = 1)
      const firstKeyRes = await app.inject({
        method: "POST",
        url: `/api/v1/orgs/${orgAId}/access-keys`,
        headers: { cookie: aliceCookie2 },
        payload: { name: "Quota Key 1", permissions: ["READ"] },
      });
      expect(firstKeyRes.statusCode).toBe(201);

      const secondKeyRes = await app.inject({
        method: "POST",
        url: `/api/v1/orgs/${orgAId}/access-keys`,
        headers: { cookie: aliceCookie2 },
        payload: { name: "Quota Key 2", permissions: ["READ"] },
      });
      expect(secondKeyRes.statusCode).toBe(403);
      expect(secondKeyRes.json()).toMatchObject({ error: "PLAN_QUOTA_EXCEEDED" });

      // Usage views + reconciliation autoRepair syncs OrganizationUsageState to manifest (2000B stored, 600B reserved)
      const reconRes = await app.inject({
        method: "POST",
        url: `/api/v1/orgs/${orgAId}/usage/reconcile`,
        headers: { cookie: aliceCookie2 },
        payload: { granularity: "DAILY", autoRepair: true },
      });
      expect(reconRes.statusCode).toBe(200);
      expect(reconRes.json()).toMatchObject({
        report: {
          healthy: true,
          manifestLogicalStoredBytes: "2000",
          manifestReservedBytes: "600",
          stateLogicalStoredBytes: "2000",
          stateReservedBytes: "600",
        },
      });

      const usageSummaryRes = await app.inject({
        method: "GET",
        url: `/api/v1/orgs/${orgAId}/usage`,
        headers: { cookie: aliceCookie2 },
      });
      expect(usageSummaryRes.statusCode).toBe(200);
      expect(usageSummaryRes.json()).toMatchObject({
        usageState: { logicalStoredBytes: "2000", reservedBytes: "600" },
        counts: { buckets: 1, accessKeys: 1 },
      });

      const eventsRes = await app.inject({
        method: "GET",
        url: `/api/v1/orgs/${orgAId}/usage/events`,
        headers: { cookie: aliceCookie2 },
      });
      expect(eventsRes.statusCode).toBe(200);
      expect(eventsRes.json<{ events: unknown[] }>().events.length).toBeGreaterThanOrEqual(1);

      const aggsRes = await app.inject({
        method: "GET",
        url: `/api/v1/orgs/${orgAId}/usage/aggregates?granularity=DAILY`,
        headers: { cookie: aliceCookie2 },
      });
      expect(aggsRes.statusCode).toBe(200);
    } finally {
      await prisma.organizationPlanAssignment.deleteMany({ where: { organizationId: orgAId } });
      await prisma.plan.deleteMany({ where: { id: createdPlanId } });
    }
  }, 30_000);
});
