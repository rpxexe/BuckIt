import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable, Writable } from "node:stream";
import { CreateMultipartUploadCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { EnvKeyManagementProvider } from "@buckit/crypto";
import {
  Prisma,
  type AuditEvent,
  type BuckItPrismaClient,
  type Membership,
  type Organization,
  type Project,
  type ProviderOAuthState,
  type StorageProviderConnection,
} from "@buckit/db";
import type { AuthenticatedActor } from "@buckit/identity";
import { createLogger } from "@buckit/logger";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AwsS3ProviderAdapter } from "./adapters/aws-s3.js";
import { CloudflareR2ProviderAdapter } from "./adapters/cloudflare-r2.js";
import { MinioProviderAdapter } from "./adapters/minio.js";
import {
  DefaultS3DataTransport,
  DefaultS3HealthTransport,
  S3CompatibleProviderAdapter,
  S3_PROVIDER_DIALECTS,
  buildS3ClientOptions,
  type BaseS3ProviderAdapter,
  type S3HealthTransport,
} from "./adapters/s3-compatible.js";
import { PROVIDER_CAPABILITIES, type S3ProviderType } from "./contract.js";
import { ProviderCredentialResolver } from "./credentials-resolver.js";
import { ProviderConnectionService } from "./service.js";

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "providers-contract-test", level: "silent", destination });
}

function createTestMockPrisma(orgId: string, userId: string): BuckItPrismaClient {
  const connections = new Map<string, StorageProviderConnection>();
  const oauthStates = new Map<string, ProviderOAuthState>();
  const auditEvents: AuditEvent[] = [];

  const org: Organization = {
    id: orgId,
    name: "Phase 9 Org",
    slug: "phase-9-org",
    status: "ACTIVE",
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const membership: Membership = {
    id: randomUUID(),
    organizationId: orgId,
    userId,
    roleId: "role-OWNER",
    status: "ACTIVE",
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const db = {
    organization: {
      findUnique: ({ where }: { where: { id: string } }) =>
        Promise.resolve(where.id === org.id ? org : null),
    },
    membership: {
      findFirst: ({
        where,
      }: {
        where: { organizationId?: string; userId?: string; status?: string };
      }) => {
        if (where.organizationId === orgId && where.userId === userId) {
          return Promise.resolve({
            ...membership,
            role: {
              id: "role-OWNER",
              key: "OWNER",
              name: "OWNER",
              description: "Owner",
              isSystem: true,
              rank: 1,
              permissions: [
                "org:read",
                "provider:create",
                "provider:read",
                "provider:update",
                "provider:delete",
              ],
              createdAt: new Date(),
              updatedAt: new Date(),
            },
            organization: org,
          });
        }
        return Promise.resolve(null);
      },
      findUnique: ({
        where,
      }: {
        where: { organizationId_userId: { organizationId: string; userId: string } };
      }) => {
        if (
          where.organizationId_userId.organizationId === orgId &&
          where.organizationId_userId.userId === userId
        ) {
          return Promise.resolve({
            ...membership,
            role: {
              id: "role-OWNER",
              key: "OWNER",
              name: "OWNER",
              description: "Owner",
              isSystem: true,
              rank: 1,
              permissions: [
                "org:read",
                "provider:create",
                "provider:read",
                "provider:update",
                "provider:delete",
              ],
              createdAt: new Date(),
              updatedAt: new Date(),
            },
            organization: org,
          });
        }
        return Promise.resolve(null);
      },
    },
    project: {
      findUnique: (): Promise<Project | null> => Promise.resolve(null),
    },
    storageProviderConnection: {
      findMany: ({ where }: { where: { organizationId: string } }) =>
        Promise.resolve(
          [...connections.values()].filter((row) => row.organizationId === where.organizationId),
        ),
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const row = connections.get(where.id_organizationId.id);
        if (!row || row.organizationId !== where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        return Promise.resolve(row);
      },
      create: ({ data }: { data: Omit<StorageProviderConnection, "createdAt" | "updatedAt"> }) => {
        const now = new Date();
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
          createdAt: now,
          updatedAt: now,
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
          return Promise.reject(new Error("Connection not found"));
        }
        const updated: StorageProviderConnection = {
          ...existing,
          ...data,
          credentialsEncrypted:
            data.credentialsEncrypted === Prisma.DbNull
              ? null
              : ((data.credentialsEncrypted as StorageProviderConnection["credentialsEncrypted"]) ??
                existing.credentialsEncrypted),
          updatedAt: new Date(),
        };
        connections.set(updated.id, updated);
        return Promise.resolve(updated);
      },
    },
    providerOAuthState: {
      updateMany: () => Promise.resolve({ count: oauthStates.size }),
    },
    auditEvent: {
      create: ({ data }: { data: Omit<AuditEvent, "id" | "createdAt"> }) => {
        const ev: AuditEvent = {
          id: randomUUID(),
          createdAt: new Date(),
          ...data,
        };
        auditEvents.push(ev);
        return Promise.resolve(ev);
      },
    },
    $transaction: async <T>(fn: (tx: BuckItPrismaClient) => Promise<T>): Promise<T> => {
      return fn(db);
    },
  } as unknown as BuckItPrismaClient;

  return db;
}

interface CapturedHttpRequest {
  hostname: string;
  path: string;
  method: string;
  headers: Record<string, string>;
}

function captureS3ClientRequest(client: S3Client, captured: CapturedHttpRequest[]): void {
  client.middlewareStack.add(
    (next) => async (args) => {
      const req = args.request as {
        hostname: string;
        path: string;
        method: string;
        headers: Record<string, string>;
      };
      captured.push({
        hostname: req.hostname,
        path: req.path,
        method: req.method,
        headers: { ...req.headers },
      });
      return next(args);
    },
    { step: "finalizeRequest", name: "captureRequestMiddleware", override: true },
  );
}

function createFakeS3Server() {
  const objects = new Map<string, { body: Buffer; contentType: string; etag: string }>();
  const uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  const requestLog: Array<{ method: string; url: string; headers: Record<string, unknown> }> = [];
  let serverUrl = "";

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const reqUrl = new URL(req.url ?? "/", serverUrl);
      requestLog.push({
        method: req.method ?? "GET",
        url: reqUrl.pathname + reqUrl.search,
        headers: req.headers,
      });

      const chunks: Uint8Array[] = [];
      for await (const rawChunk of req as AsyncIterable<Uint8Array | string>) {
        chunks.push(
          typeof rawChunk === "string"
            ? Buffer.from(rawChunk)
            : new Uint8Array(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength),
        );
      }
      const rawPayload = Buffer.concat(chunks);
      // Decode aws-chunked flexible-checksum framing if present (sent when AWS_S3 uses WHEN_SUPPORTED)
      const isAwsChunked =
        typeof req.headers["x-amz-decoded-content-length"] === "string" ||
        String(req.headers["content-encoding"] ?? "").includes("aws-chunked");
      let rawBody = rawPayload;
      if (isAwsChunked) {
        const decodedParts: Buffer[] = [];
        let cursor = 0;
        while (cursor < rawPayload.length) {
          const lineEnd = rawPayload.indexOf("\r\n", cursor);
          if (lineEnd < 0) break;
          const sizeLine = rawPayload.subarray(cursor, lineEnd).toString("utf8");
          const sizeHex = (sizeLine.split(";")[0] ?? "").trim();
          const chunkLen = Number.parseInt(sizeHex, 16);
          if (Number.isNaN(chunkLen) || chunkLen === 0) break;
          const dataStart = lineEnd + 2;
          decodedParts.push(rawPayload.subarray(dataStart, dataStart + chunkLen));
          cursor = dataStart + chunkLen + 2;
        }
        rawBody = Buffer.concat(decodedParts);
      }

      // Expect path-style: /<bucket> or /<bucket>/<key...>
      const trimmed = reqUrl.pathname.replace(/^\/+/, "");
      const slashIdx = trimmed.indexOf("/");
      const objectKey = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : "";

      if (req.method === "HEAD" && objectKey === "") {
        res.writeHead(200);
        res.end();
        return;
      }

      if (req.method === "POST" && reqUrl.searchParams.has("uploads")) {
        const uploadId = `u-${randomUUID()}`;
        uploads.set(uploadId, { key: objectKey, parts: new Map() });
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>test</Bucket><Key>${objectKey}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        );
        return;
      }

      if (
        req.method === "PUT" &&
        reqUrl.searchParams.has("uploadId") &&
        reqUrl.searchParams.has("partNumber")
      ) {
        const uploadId = reqUrl.searchParams.get("uploadId")!;
        const partNum = Number(reqUrl.searchParams.get("partNumber"));
        const upload = uploads.get(uploadId);
        if (!upload) {
          res.writeHead(404);
          res.end();
          return;
        }
        upload.parts.set(partNum, rawBody);
        const md5 = `"${createHash("md5").update(rawBody).digest("hex")}"`;
        res.writeHead(200, { etag: md5 });
        res.end();
        return;
      }

      if (req.method === "POST" && reqUrl.searchParams.has("uploadId")) {
        const uploadId = reqUrl.searchParams.get("uploadId")!;
        const upload = uploads.get(uploadId);
        if (!upload) {
          res.writeHead(404);
          res.end();
          return;
        }
        const ordered = [...upload.parts.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, buf]) => buf);
        const assembled = Buffer.concat(ordered);
        const etag = `"${createHash("md5").update(assembled).digest("hex")}-${ordered.length}"`;
        objects.set(upload.key, {
          body: assembled,
          contentType: "application/octet-stream",
          etag,
        });
        uploads.delete(uploadId);
        res.writeHead(200, { "content-type": "application/xml" });
        res.end(
          `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Key>${upload.key}</Key><ETag>${etag}</ETag></CompleteMultipartUploadResult>`,
        );
        return;
      }

      if (req.method === "DELETE" && reqUrl.searchParams.has("uploadId")) {
        const uploadId = reqUrl.searchParams.get("uploadId")!;
        uploads.delete(uploadId);
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "PUT" && objectKey !== "") {
        const etag = `"${createHash("md5").update(rawBody).digest("hex")}"`;
        const contentType =
          typeof req.headers["content-type"] === "string"
            ? req.headers["content-type"]
            : "application/octet-stream";
        objects.set(objectKey, { body: rawBody, contentType, etag });
        res.writeHead(200, { etag });
        res.end();
        return;
      }

      if (req.method === "GET" && objectKey !== "") {
        const item = objects.get(objectKey);
        if (!item) {
          res.writeHead(404);
          res.end();
          return;
        }
        const rangeHeader = req.headers.range;
        if (typeof rangeHeader === "string" && rangeHeader.startsWith("bytes=")) {
          const [startStr, endStr] = rangeHeader.slice(6).split("-");
          const start = Number(startStr);
          const end = endStr ? Number(endStr) : item.body.length - 1;
          const slice = item.body.subarray(start, end + 1);
          res.writeHead(206, {
            "content-type": item.contentType,
            "content-length": String(slice.length),
            "content-range": `bytes ${start}-${end}/${item.body.length}`,
            etag: item.etag,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          "content-type": item.contentType,
          "content-length": String(item.body.length),
          etag: item.etag,
        });
        res.end(item.body);
        return;
      }

      if (req.method === "DELETE" && objectKey !== "") {
        objects.delete(objectKey);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(400);
      res.end();
    })().catch((err: unknown) => {
      res.writeHead(500);
      res.end(err instanceof Error ? err.message : "Internal error");
    });
  });

  return {
    objects,
    uploads,
    requestLog,
    async start(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
      const address = server.address() as AddressInfo;
      serverUrl = `http://127.0.0.1:${address.port}`;
      return serverUrl;
    },
    async stop(): Promise<void> {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    },
  };
}

describe("Provider Adapters Contract Suite (AWS S3, Cloudflare R2, MinIO, S3-Compatible)", () => {
  const fakeS3 = createFakeS3Server();
  let endpointUrl = "";

  beforeAll(async () => {
    endpointUrl = await fakeS3.start();
  });

  afterAll(async () => {
    await fakeS3.stop();
  });

  it("declares honest per-provider capabilities for all supported providers", () => {
    expect(PROVIDER_CAPABILITIES.AWS_S3).toMatchObject({
      supportsHealthCheck: true,
      supportsQuota: false,
      supportsOAuthRefresh: false,
      supportsRangeRead: true,
      supportsNativeMultipart: true,
      supportsFlexibleChecksums: true,
      supportsPathStyle: true,
      supportsVirtualHostedStyle: true,
      preferredAddressingStyle: "virtual-hosted",
      minMultipartPartBytes: 5 * 1024 * 1024,
      maxMultipartParts: 10_000,
      consistencyModel: "strong",
    });

    expect(PROVIDER_CAPABILITIES.CLOUDFLARE_R2).toMatchObject({
      supportsHealthCheck: true,
      supportsQuota: false,
      supportsOAuthRefresh: false,
      supportsRangeRead: true,
      supportsNativeMultipart: true,
      supportsFlexibleChecksums: false,
      supportsPathStyle: true,
      supportsVirtualHostedStyle: false,
      preferredAddressingStyle: "path",
      consistencyModel: "strong",
    });

    expect(PROVIDER_CAPABILITIES.MINIO).toMatchObject({
      supportsHealthCheck: true,
      supportsQuota: false,
      supportsOAuthRefresh: false,
      supportsRangeRead: true,
      supportsNativeMultipart: true,
      supportsFlexibleChecksums: false,
      supportsPathStyle: true,
      supportsVirtualHostedStyle: true,
      preferredAddressingStyle: "path",
      consistencyModel: "strong",
    });

    expect(PROVIDER_CAPABILITIES.GOOGLE_DRIVE).toMatchObject({
      supportsQuota: true,
      supportsOAuthRefresh: true,
      supportsNativeMultipart: false,
      supportsFlexibleChecksums: false,
      consistencyModel: "eventual",
    });
  });

  it("configures AWS SDK v3 addressing style, region, endpoint, and checksums per dialect", async () => {
    expect(S3_PROVIDER_DIALECTS.AWS_S3.requestChecksumCalculation).toBe("WHEN_SUPPORTED");
    expect(S3_PROVIDER_DIALECTS.CLOUDFLARE_R2.requestChecksumCalculation).toBe("WHEN_REQUIRED");
    expect(S3_PROVIDER_DIALECTS.MINIO.requestChecksumCalculation).toBe("WHEN_REQUIRED");

    const awsClient = new S3Client({
      ...buildS3ClientOptions(
        "AWS_S3",
        {
          endpoint: "https://s3.eu-west-1.amazonaws.com",
          region: "eu-west-1",
          forcePathStyle: false,
        },
        { accessKeyId: "AKIA1234567890", secretAccessKey: "aws-secret-key-value" },
      ),
      requestHandler: {
        handle: () =>
          Promise.resolve({
            response: { statusCode: 200, headers: { etag: '"aws-etag"' }, body: undefined },
          }),
      },
    });
    const awsRequests: CapturedHttpRequest[] = [];
    captureS3ClientRequest(awsClient, awsRequests);

    await awsClient.send(
      new PutObjectCommand({
        Bucket: "buckit-aws-prod",
        Key: "folder/hello.txt",
        Body: Buffer.from("hello-aws"),
      }),
    );
    expect(awsRequests).toHaveLength(1);
    expect(awsRequests[0]!.hostname).toBe("buckit-aws-prod.s3.eu-west-1.amazonaws.com");
    expect(awsRequests[0]!.path).toBe("/folder/hello.txt");
    expect(awsRequests[0]!.headers["x-amz-checksum-crc32"]).toBeDefined();
    awsClient.destroy();

    const r2Client = new S3Client({
      ...buildS3ClientOptions(
        "CLOUDFLARE_R2",
        {
          endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
          region: "auto",
          forcePathStyle: true,
        },
        { accessKeyId: "R2ACCESSKEY123", secretAccessKey: "r2-secret-key-value" },
      ),
      requestHandler: {
        handle: () =>
          Promise.resolve({
            response: { statusCode: 200, headers: { etag: '"r2-etag"' }, body: undefined },
          }),
      },
    });
    const r2Requests: CapturedHttpRequest[] = [];
    captureS3ClientRequest(r2Client, r2Requests);

    await r2Client.send(
      new PutObjectCommand({
        Bucket: "buckit-r2-bucket",
        Key: "folder/hello.txt",
        Body: Buffer.from("hello-r2"),
      }),
    );
    expect(r2Requests).toHaveLength(1);
    expect(r2Requests[0]!.hostname).toBe(
      "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    );
    expect(r2Requests[0]!.path).toBe("/buckit-r2-bucket/folder/hello.txt");
    // WHEN_REQUIRED omits unsolicited CRC32 checksum headers on standard PutObject for R2 compatibility
    expect(r2Requests[0]!.headers["x-amz-checksum-crc32"]).toBeUndefined();
    r2Client.destroy();

    const minioClient = new S3Client({
      ...buildS3ClientOptions(
        "MINIO",
        {
          endpoint: "https://minio.internal.local:9000",
          region: "us-east-1",
          forcePathStyle: true,
        },
        { accessKeyId: "minioadminkey", secretAccessKey: "minio-secret-value" },
      ),
      requestHandler: {
        handle: () =>
          Promise.resolve({
            response: { statusCode: 200, headers: { etag: '"minio-etag"' }, body: undefined },
          }),
      },
    });
    const minioRequests: CapturedHttpRequest[] = [];
    captureS3ClientRequest(minioClient, minioRequests);

    await minioClient.send(
      new CreateMultipartUploadCommand({
        Bucket: "minio-bucket",
        Key: "archive/part.bin",
      }),
    );
    expect(minioRequests[0]!.hostname).toBe("minio.internal.local");
    expect(minioRequests[0]!.path).toContain("/minio-bucket/archive/part.bin");
    minioClient.destroy();
  });

  it("supports end-to-end streaming PutObject, Range GetObject, Multipart, Abort, and Delete per dialect via DefaultS3DataTransport", async () => {
    const transport = new DefaultS3DataTransport({ allowPrivateEndpoints: true });
    const providerTypes: S3ProviderType[] = ["AWS_S3", "CLOUDFLARE_R2", "MINIO", "S3_COMPATIBLE"];

    for (const providerType of providerTypes) {
      const config = {
        endpoint: endpointUrl,
        region: providerType === "CLOUDFLARE_R2" ? "auto" : "us-east-1",
        bucket: `bucket-${providerType.toLowerCase()}`,
        forcePathStyle: true,
        accessKeyIdPreview: "AKIA****1234",
      };
      const credentials = {
        accessKeyId: `AKIA${providerType}`,
        secretAccessKey: "super-secret-contract-key",
      };

      const singleKey = `${providerType}/single.txt`;
      const payload = Buffer.from(`hello-from-${providerType}`);
      const putRes = await transport.putObjectStream({
        providerType,
        config,
        credentials,
        key: singleKey,
        body: Readable.from([payload]),
        contentLength: payload.byteLength,
        contentType: "text/plain",
      });
      expect(putRes.etag).toBeTruthy();

      const ranged = await transport.getObjectStream({
        providerType,
        config,
        credentials,
        key: singleKey,
        range: { start: 6n, end: 9n },
      });
      const chunks: Uint8Array[] = [];
      for await (const rawChunk of ranged.stream as AsyncIterable<Uint8Array | string>) {
        chunks.push(typeof rawChunk === "string" ? Buffer.from(rawChunk) : rawChunk);
      }
      expect(Buffer.concat(chunks).toString("utf8")).toBe("from");

      // Multipart lifecycle
      const mpKey = `${providerType}/multipart.bin`;
      const { uploadId } = await transport.createMultipartUpload({
        providerType,
        config,
        credentials,
        key: mpKey,
        contentType: "application/octet-stream",
      });
      const part1 = Buffer.from("AAAA-");
      const part2 = Buffer.from("BBBB");
      const up1 = await transport.uploadPart({
        providerType,
        config,
        credentials,
        key: mpKey,
        uploadId,
        partNumber: 1,
        body: part1,
      });
      const up2 = await transport.uploadPart({
        providerType,
        config,
        credentials,
        key: mpKey,
        uploadId,
        partNumber: 2,
        body: part2,
      });
      const comp = await transport.completeMultipartUpload({
        providerType,
        config,
        credentials,
        key: mpKey,
        uploadId,
        parts: [
          { partNumber: 1, etag: up1.etag },
          { partNumber: 2, etag: up2.etag },
        ],
      });
      expect(comp.etag).toBeTruthy();

      const fullGet = await transport.getObjectStream({
        providerType,
        config,
        credentials,
        key: mpKey,
      });
      const mpChunks: Uint8Array[] = [];
      for await (const rawChunk of fullGet.stream as AsyncIterable<Uint8Array | string>) {
        mpChunks.push(typeof rawChunk === "string" ? Buffer.from(rawChunk) : rawChunk);
      }
      expect(Buffer.concat(mpChunks).toString("utf8")).toBe("AAAA-BBBB");

      // Abort multipart lifecycle
      const aborted = await transport.createMultipartUpload({
        providerType,
        config,
        credentials,
        key: `${providerType}/aborted.bin`,
      });
      await transport.abortMultipartUpload({
        providerType,
        config,
        credentials,
        key: `${providerType}/aborted.bin`,
        uploadId: aborted.uploadId,
      });
      expect(fakeS3.uploads.has(aborted.uploadId)).toBe(false);

      // Delete cleanup
      await transport.deleteObject({ providerType, config, credentials, key: singleKey });
      await transport.deleteObject({ providerType, config, credentials, key: mpKey });
    }
  });

  it("satisfies StorageProviderContract checkHealth, secret redaction, rate-limit classification, and getQuota across all S3 adapters", async () => {
    const adapters: BaseS3ProviderAdapter[] = [
      new AwsS3ProviderAdapter(new DefaultS3HealthTransport({ allowPrivateEndpoints: true })),
      new CloudflareR2ProviderAdapter(new DefaultS3HealthTransport({ allowPrivateEndpoints: true })),
      new MinioProviderAdapter(new DefaultS3HealthTransport({ allowPrivateEndpoints: true })),
      new S3CompatibleProviderAdapter(new DefaultS3HealthTransport({ allowPrivateEndpoints: true })),
    ];

    for (const adapter of adapters) {
      const healthy = await adapter.checkHealth({
        config: {
          endpoint: endpointUrl,
          region: "us-east-1",
          bucket: "health-bucket",
          forcePathStyle: true,
          accessKeyIdPreview: "AKIA****1234",
        },
        credentials: {
          accessKeyId: "AKIAHEALTHKEY",
          secretAccessKey: "super-secret-health-key",
        },
      });
      expect(healthy.healthy).toBe(true);
      expect(healthy.status).toBe("CONNECTED");
      expect(healthy.quota.supported).toBe(false);

      const quota = await adapter.getQuota();
      expect(quota.supported).toBe(false);
    }

    const failingTransport: S3HealthTransport = {
      headBucket: () =>
        Promise.reject(
          new Error("Denied for AKIASECRETID using secret my-ultra-secret-access-key"),
        ),
    };
    const rateLimitedTransport: S3HealthTransport = {
      headBucket: () => {
        const err = Object.assign(new Error("Slow down"), {
          Code: "SlowDown",
          $metadata: { httpStatusCode: 429 },
        });
        return Promise.reject(err);
      },
    };

    const failAdapter = new CloudflareR2ProviderAdapter(failingTransport);
    const failed = await failAdapter.checkHealth({
      config: {
        endpoint: "https://acct.r2.cloudflarestorage.com",
        region: "auto",
        bucket: "r2-bucket",
        forcePathStyle: true,
        accessKeyIdPreview: "AKIA****ETID",
      },
      credentials: {
        accessKeyId: "AKIASECRETID",
        secretAccessKey: "my-ultra-secret-access-key",
      },
    });
    expect(failed.healthy).toBe(false);
    expect(failed.status).toBe("ERROR");
    expect(failed.errorMessage).not.toContain("AKIASECRETID");
    expect(failed.errorMessage).not.toContain("my-ultra-secret-access-key");
    expect(failed.errorMessage).toContain("[REDACTED]");

    const throttledAdapter = new AwsS3ProviderAdapter(rateLimitedTransport);
    const throttled = await throttledAdapter.checkHealth({
      config: {
        endpoint: "https://s3.us-east-1.amazonaws.com",
        region: "us-east-1",
        bucket: "aws-bucket",
        forcePathStyle: false,
        accessKeyIdPreview: "AKIA****ETID",
      },
      credentials: {
        accessKeyId: "AKIASECRETID",
        secretAccessKey: "my-ultra-secret-access-key",
      },
    });
    expect(throttled.healthy).toBe(false);
    expect(throttled.status).toBe("DEGRADED");
    expect(throttled.retryAfterSeconds).toBe(30);
    expect(throttled.errorCode).toBe("SlowDown");
  });

  it("creates, health-checks, and decrypts AWS S3, Cloudflare R2, and MinIO connections through ProviderConnectionService and ProviderCredentialResolver", async () => {
    const orgId = randomUUID();
    const userId = randomUUID();
    const actor: AuthenticatedActor = {
      userId,
      sessionId: randomUUID(),
      email: "owner@phase9.test",
      name: "Owner",
    };
    const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");
    const prisma = createTestMockPrisma(orgId, userId);

    const calls: Array<{
      providerType: string | undefined;
      forcePathStyle: boolean;
      region: string;
    }> = [];
    let nextShouldFail = false;

    const s3Transport: S3HealthTransport = {
      headBucket: (params) => {
        calls.push({
          providerType: params.providerType,
          forcePathStyle: params.forcePathStyle,
          region: params.region,
        });
        if (nextShouldFail) {
          return Promise.reject(
            Object.assign(new Error("TooManyRequests"), {
              $metadata: { httpStatusCode: 429 },
            }),
          );
        }
        return Promise.resolve();
      },
    };

    const service = new ProviderConnectionService({
      prisma,
      kms,
      logger: createSilentLogger(),
      allowPrivateEndpoints: true,
      s3Transport,
    });

    const awsConn = await service.createAwsS3Connection(actor, orgId, {
      name: "AWS US East",
      region: "us-west-2",
      bucket: "buckit-aws-east",
      accessKeyId: "AKIA111122223333",
      secretAccessKey: "aws-secret-value-1234",
    });
    expect(awsConn.providerType).toBe("AWS_S3");
    expect(awsConn.publicConfig.endpoint).toBe("https://s3.us-west-2.amazonaws.com");
    expect(awsConn.publicConfig.forcePathStyle).toBe(false);
    expect(awsConn.capabilities.preferredAddressingStyle).toBe("virtual-hosted");

    const r2Conn = await service.createCloudflareR2Connection(actor, orgId, {
      name: "Cloudflare R2 Primary",
      accountId: "0123456789abcdef0123456789abcdef",
      bucket: "buckit-r2-primary",
      accessKeyId: "R2ACCESSKEY123456",
      secretAccessKey: "r2-secret-value-1234",
    });
    expect(r2Conn.providerType).toBe("CLOUDFLARE_R2");
    expect(r2Conn.publicConfig.endpoint).toBe(
      "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    );
    expect(r2Conn.publicConfig.region).toBe("auto");
    expect(r2Conn.publicConfig.forcePathStyle).toBe(true);

    const minioConn = await service.createMinioConnection(actor, orgId, {
      name: "Local MinIO Cluster",
      endpoint: endpointUrl,
      bucket: "buckit-minio-local",
      accessKeyId: "minioadminkey123",
      secretAccessKey: "minio-secret-value-1234",
    });
    expect(minioConn.providerType).toBe("MINIO");
    expect(minioConn.publicConfig.forcePathStyle).toBe(true);
    expect(minioConn.publicConfig.region).toBe("us-east-1");

    expect(calls).toEqual([
      { providerType: "AWS_S3", forcePathStyle: false, region: "us-west-2" },
      { providerType: "CLOUDFLARE_R2", forcePathStyle: true, region: "auto" },
      { providerType: "MINIO", forcePathStyle: true, region: "us-east-1" },
    ]);

    // SSRF guard still protects MinIO / AWS custom endpoint overrides
    await expect(
      service.createMinioConnection(actor, orgId, {
        name: "Bad Metadata",
        endpoint: "http://169.254.169.254/latest/meta-data",
        bucket: "bad-bucket",
        accessKeyId: "minioadminkey123",
        secretAccessKey: "minio-secret-value-1234",
      }),
    ).rejects.toThrow();

    // Health check updates consecutiveFailures and rateLimitedUntil on S3 429
    nextShouldFail = true;
    const degraded = await service.checkProviderHealth(actor, orgId, awsConn.id);
    expect(degraded.healthy).toBe(false);
    expect(degraded.connection.status).toBe("DEGRADED");
    expect(degraded.connection.consecutiveFailures).toBe(1);
    expect(degraded.connection.rateLimitedUntil).not.toBeNull();

    // Resolver decrypts AWS_S3 / CLOUDFLARE_R2 / MINIO cleanly with preserved providerType
    const resolver = new ProviderCredentialResolver({ prisma, kms });
    const row = await prisma.storageProviderConnection.findUnique({
      where: { id_organizationId: { id: r2Conn.id, organizationId: orgId } },
    });
    const runtime = await resolver.resolve(row!);
    expect(runtime.providerType).toBe("CLOUDFLARE_R2");
    if (runtime.providerType !== "GOOGLE_DRIVE") {
      expect(runtime.credentials.accessKeyId).toBe("R2ACCESSKEY123456");
    }
  });
});
