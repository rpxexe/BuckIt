import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { EnvKeyManagementProvider } from "@buckit/crypto";
import {
  SYSTEM_ROLES,
  type AuditEvent,
  type BuckItPrismaClient,
  type Membership,
  type Organization,
  type Role,
  type RoleKey,
  type StorageProviderConnection,
} from "@buckit/db";
import type { AuthenticatedActor } from "@buckit/identity";
import { createLogger, redactObjectSecrets, redactStringSecrets } from "@buckit/logger";
import { AlertService, TelemetryRegistry } from "@buckit/telemetry";
import { describe, expect, it } from "vitest";
import { DefaultS3DataTransport } from "./adapters/s3-compatible.js";
import { ProviderConnectionService } from "./service.js";
import {
  SsrfBlockedError,
  assertSafeEndpointUrl,
  isForbiddenIpAddress,
  isSafeEndpointUrl,
  resolveAndValidateEndpointHost,
} from "./ssrf.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "providers-ssrf-test", level: "silent", destination });
}

describe("Phase 13 SSRF protections, secret redaction, and transport resilience", () => {
  it("blocks private, loopback, CGNAT, metadata, IPv4-mapped IPv6, and obfuscated numeric IPs", () => {
    expect(isSafeEndpointUrl("https://s3.us-east-1.amazonaws.com")).toBe(true);
    expect(isSafeEndpointUrl("https://my-minio.example.com:9000")).toBe(true);

    const blockedUrls = [
      "http://127.0.0.1:9000",
      "http://localhost:9000",
      "http://localhost.localdomain:9000",
      "http://sub.localhost:9000",
      "http://[::1]:9000",
      "http://[::]:9000",
      "http://169.254.169.254/latest/meta-data",
      "http://metadata.google.internal",
      "http://metadata.goog",
      "http://[fd00:ec2::254]/",
      "http://10.0.0.5:9000",
      "http://172.16.10.2:9000",
      "http://192.168.1.50:9000",
      "http://100.64.0.10:9000",
      "http://[::ffff:127.0.0.1]:9000",
      "http://[::ffff:169.254.169.254]/",
      "http://[::ffff:7f00:0001]:9000",
      "http://2130706433:9000",
      "http://0x7f000001:9000",
      "http://0177.0.0.1:9000",
      "ftp://example.com",
      "https://user:pass@s3.example.com",
    ];

    for (const url of blockedUrls) {
      expect(isSafeEndpointUrl(url), `expected ${url} to be blocked`).toBe(false);
      expect(() => assertSafeEndpointUrl(url)).toThrow(SsrfBlockedError);
    }

    expect(isForbiddenIpAddress("8.8.8.8")).toBe(false);
    expect(isForbiddenIpAddress("100.64.1.2")).toBe(true);
    expect(isForbiddenIpAddress("fe80::1")).toBe(true);
    expect(isForbiddenIpAddress("fc00::1")).toBe(true);
  });

  it("defeats DNS rebinding attacks via resolveAndValidateEndpointHost in ProviderConnectionService", async () => {
    const orgId = randomUUID();
    const userId = randomUUID();
    const roles = new Map<RoleKey, Role>(
      SYSTEM_ROLES.map((r) => [
        r.key,
        {
          id: randomUUID(),
          key: r.key,
          name: r.name,
          description: r.description,
          permissions: [...r.permissions],
          rank: r.rank,
          isSystem: true,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      ]),
    );
    const org: Organization = {
      id: orgId,
      name: "SSRF Org",
      slug: "ssrf-org",
      status: "ACTIVE",
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const memberships: Membership[] = [
      {
        id: randomUUID(),
        organizationId: orgId,
        userId,
        roleId: roles.get("ADMIN")!.id,
        status: "ACTIVE",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];
    const alertsStored: Array<Record<string, unknown>> = [];
    const connections = new Map<string, StorageProviderConnection>();
    const auditEvents: AuditEvent[] = [];

    const prisma = {
      $transaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
      membership: {
        findFirst: () =>
          Promise.resolve({
            ...memberships[0]!,
            organization: org,
            role: roles.get("ADMIN")!,
          }),
      },
      storageProviderConnection: {
        create: ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: randomUUID(), ...data } as StorageProviderConnection;
          connections.set(row.id, row);
          return Promise.resolve(row);
        },
      },
      auditEvent: {
        create: ({ data }: { data: Record<string, unknown> }) => {
          const ev = { id: randomUUID(), ...data } as AuditEvent;
          auditEvents.push(ev);
          return Promise.resolve(ev);
        },
      },
      operationalAlert: {
        findFirst: () => Promise.resolve(null),
        create: ({ data }: { data: Record<string, unknown> }) => {
          alertsStored.push(data);
          return Promise.resolve({ id: randomUUID(), ...data });
        },
      },
    } as unknown as BuckItPrismaClient;

    const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");
    const metrics = new TelemetryRegistry("providers-test");
    const alerts = new AlertService({ prisma, logger: createSilentLogger(), metrics });

    const service = new ProviderConnectionService({
      prisma,
      kms,
      logger: createSilentLogger(),
      alerts,
      metrics,
      dnsLookup: () => Promise.resolve([{ address: "169.254.169.254", family: 4 }]),
    });

    const actor: AuthenticatedActor = {
      userId,
      sessionId: "sess-1",
      email: "admin@ssrf.test",
      name: "Admin",
    };

    await expect(
      service.createS3Connection(actor, orgId, {
        name: "DNS Rebind Attempt",
        endpoint: "https://rebind.attacker.example",
        region: "us-east-1",
        bucket: "rebind-bucket",
        accessKeyId: "AKIA_TEST_1234",
        secretAccessKey: "secret-key-12345678",
        verifyOnCreate: false,
      }),
    ).rejects.toThrow(/blocked/i);

    expect(alertsStored).toHaveLength(1);
    expect(alertsStored[0]?.["category"]).toBe("SSRF_BLOCKED");
    expect(metrics.renderPrometheusMetrics()).toContain("buckit_ssrf_blocked_total");

    // Direct runtime validation also rejects DNS rebinding
    await expect(
      resolveAndValidateEndpointHost("https://evil-internal.example", {
        dnsLookup: () => Promise.resolve([{ address: "10.20.30.40", family: 4 }]),
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError);
  });

  it("retries transient 503 responses with bounded backoff and aborts hung S3 endpoints cleanly", async () => {
    let deleteAttempts = 0;
    const server = createServer((req, res) => {
      if (req.url?.includes("slow")) {
        // Never responds -> triggers requestTimeoutMs
        return;
      }
      deleteAttempts += 1;
      if (deleteAttempts < 3) {
        res.statusCode = 503;
        res.end("<Error><Code>ServiceUnavailable</Code></Error>");
        return;
      }
      res.statusCode = 204;
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const endpoint = `http://127.0.0.1:${port}`;
    const metrics = new TelemetryRegistry("s3-transport-test");

    const transport = new DefaultS3DataTransport({
      allowPrivateEndpoints: true,
      maxRetries: 3,
      retryBaseMs: 5,
      retryMaxMs: 20,
      requestTimeoutMs: 120,
      metrics,
    });

    try {
      const cfg = {
        endpoint,
        region: "us-east-1",
        bucket: "b1",
        forcePathStyle: true,
        accessKeyIdPreview: "AKIA****",
      };
      const creds = { accessKeyId: "AKIA1234", secretAccessKey: "secret-12345678" };

      await transport.deleteObject({
        providerType: "S3_COMPATIBLE",
        config: cfg,
        credentials: creds,
        key: "retry-obj",
      });
      expect(deleteAttempts).toBe(3);
      expect(metrics.renderPrometheusMetrics()).toContain("buckit_provider_retries_total");

      // Hung endpoint times out cleanly across bounded attempts
      await expect(
        transport.deleteObject({
          providerType: "S3_COMPATIBLE",
          config: cfg,
          credentials: creds,
          key: "slow-obj",
        }),
      ).rejects.toThrow(/timed out/i);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("redacts database URLs, AWS signatures, OAuth tokens, PEM private keys, and nested credential fields", () => {
    const raw = [
      "postgres://buckit:superpass123@db.internal:5433/buckit",
      "Bearer ya29.a0AfH6SMBvSomeRealTokenValue12345",
      "refresh=1//0gRealRefreshTokenValue9999999",
      "AWS4-HMAC-SHA256 Credential=BKIA1234/20261214/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=deadbeef1234",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG\n-----END PRIVATE KEY-----",
    ].join(" | ");

    const redacted = redactStringSecrets(raw);
    expect(redacted).not.toContain("superpass123");
    expect(redacted).not.toContain("SomeRealTokenValue12345");
    expect(redacted).not.toContain("RealRefreshTokenValue9999999");
    expect(redacted).not.toContain("deadbeef1234");
    expect(redacted).not.toContain("MIIEvQIBADANBgkqhkiG");
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).toContain("[REDACTED_PRIVATE_KEY]");

    const sanitizedObj = redactObjectSecrets({
      nested: {
        secretAccessKey: "my-secret-value",
        credentialsEncrypted: { wrappedDek: "abc" },
        safeField: "ok",
        err: new Error("postgres://user:secretpw@localhost:5433/app failed"),
      },
    }) as Record<string, Record<string, unknown>>;

    expect(sanitizedObj["nested"]?.["secretAccessKey"]).toBe("[REDACTED]");
    expect(sanitizedObj["nested"]?.["credentialsEncrypted"]).toBe("[REDACTED]");
    expect(sanitizedObj["nested"]?.["safeField"]).toBe("ok");
    expect((sanitizedObj["nested"]?.["err"] as Record<string, unknown>)["message"]).toBe(
      "postgres://user:[REDACTED]@localhost:5433/app failed",
    );
  });
});
