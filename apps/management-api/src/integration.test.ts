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
    getDriveAbout: vi.fn().mockResolvedValue({
      emailAddress: "it-drive@test.local",
      permissionId: "perm-it-1",
      quotaLimitBytes: 53687091200n,
      quotaUsageBytes: 1073741824n,
    }),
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
  });
});
