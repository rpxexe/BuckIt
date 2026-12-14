import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Readable, Writable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { EnvKeyManagementProvider, encryptJsonCredential } from "@buckit/crypto";
import { SYSTEM_ROLES, closePgPool, createPgPool, createPrismaClient } from "@buckit/db";
import { S3AccessKeyService, type AuthenticatedActor } from "@buckit/identity";
import { createLogger } from "@buckit/logger";
import { PlanService, UsageMeteringService } from "@buckit/metering";
import { GoogleDriveTransportError, type GoogleDriveDataTransport } from "@buckit/providers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createS3GatewayServer } from "./app.js";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];

function createSilentLogger() {
  const destination = new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });
  return createLogger({ service: "s3-gateway-metering-it", level: "silent", destination });
}

class InMemoryDriveTransport implements GoogleDriveDataTransport {
  readonly files = new Map<string, Map<string, Buffer>>();
  uploadCalls = 0;

  async uploadFileStream(params: {
    accessToken: string;
    name: string;
    mimeType?: string;
    stream: Readable;
    knownLength?: bigint;
    abortSignal?: AbortSignal;
  }) {
    this.uploadCalls += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of params.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    const buf = Buffer.concat(chunks);
    const fileId = `gd-${randomUUID()}`;
    let acct = this.files.get(params.accessToken);
    if (!acct) {
      acct = new Map();
      this.files.set(params.accessToken, acct);
    }
    acct.set(fileId, buf);
    return {
      fileId,
      sizeBytes: BigInt(buf.byteLength),
      md5Checksum: createHash("md5").update(buf).digest("hex"),
    };
  }

  downloadFileStream(params: {
    accessToken: string;
    fileId: string;
    range?: { start: bigint; end: bigint };
  }) {
    const data = this.files.get(params.accessToken)?.get(params.fileId);
    if (!data) {
      return Promise.reject(
        new GoogleDriveTransportError("DRIVE_FILE_NOT_FOUND", 404, "Not found"),
      );
    }
    const slice = params.range
      ? data.subarray(Number(params.range.start), Number(params.range.end) + 1)
      : data;
    return Promise.resolve({
      stream: Readable.from([slice]),
      contentLength: BigInt(slice.byteLength),
      contentType: "application/octet-stream",
    });
  }

  deleteFile(params: { accessToken: string; fileId: string }): Promise<void> {
    this.files.get(params.accessToken)?.delete(params.fileId);
    return Promise.resolve();
  }
}

describe.skipIf(!testDatabaseUrl)(
  "s3-gateway usage metering, quotas & reconciliation integration",
  () => {
    const pool = createPgPool({ connectionString: testDatabaseUrl ?? "", max: 5 });
    const prisma = createPrismaClient(pool);
    const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");
    const driveTransport = new InMemoryDriveTransport();
    const planService = new PlanService({ prisma });
    const metering = new UsageMeteringService({ prisma, planService });

    const suffix = randomUUID().slice(0, 8);
    const bucketName = `gw-meter-${suffix}`;
    let ownerActor: AuthenticatedActor;
    let ownerUserId = "";
    let orgId = "";
    const planSlug = `gw-quota-${suffix}`;
    let drive1Id = "";
    let drive2Id = "";
    let s3Client: S3Client;
    let server: ReturnType<typeof createS3GatewayServer>;

    beforeAll(async () => {
      for (const def of SYSTEM_ROLES) {
        await prisma.role.upsert({
          where: { key: def.key },
          update: { permissions: [...def.permissions], rank: def.rank },
          create: {
            key: def.key,
            name: def.name,
            description: def.description,
            permissions: [...def.permissions],
            rank: def.rank,
            isSystem: true,
          },
        });
      }

      const user = await prisma.user.create({
        data: {
          email: `gw-meter-${suffix}@buckit.test`,
          name: "Gateway Meter User",
          emailVerified: true,
          isPlatformAdmin: true,
          status: "ACTIVE",
        },
      });
      ownerUserId = user.id;
      ownerActor = {
        userId: user.id,
        email: user.email,
        name: user.name,
        sessionId: `sess-${randomUUID()}`,
      };

      const org = await prisma.organization.create({
        data: {
          name: `GW Meter Org ${suffix}`,
          slug: `gw-meter-org-${suffix}`,
        },
      });
      orgId = org.id;

      const ownerRole = await prisma.role.findUniqueOrThrow({ where: { key: "OWNER" } });
      await prisma.membership.create({
        data: {
          organizationId: org.id,
          userId: user.id,
          roleId: ownerRole.id,
          status: "ACTIVE",
        },
      });

      const project = await prisma.project.create({
        data: {
          organizationId: org.id,
          name: "GW Project",
          slug: `gw-proj-${suffix}`,
          createdById: user.id,
        },
      });

      const conn1Id = randomUUID();
      const conn2Id = randomUUID();
      const enc1 = await encryptJsonCredential(
        kms,
        {
          accessToken: "tok-drive-1",
          refreshToken: "ref-1",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          scope: "drive.file",
        },
        `provider-conn:${org.id}:${conn1Id}`,
      );
      const enc2 = await encryptJsonCredential(
        kms,
        {
          accessToken: "tok-drive-2",
          refreshToken: "ref-2",
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          scope: "drive.file",
        },
        `provider-conn:${org.id}:${conn2Id}`,
      );

      const conn1 = await prisma.storageProviderConnection.create({
        data: {
          id: conn1Id,
          organizationId: org.id,
          name: "Drive 1",
          providerType: "GOOGLE_DRIVE",
          status: "CONNECTED",
          quotaConfidence: "HIGH",
          quotaTotalBytes: 100_000n,
          quotaUsedBytes: 0n,
          quotaAvailableBytes: 100_000n,
          quotaSyncedAt: new Date(),
          publicConfig: { accountEmail: `d1-${suffix}@gmail.com` },
          credentialsEncrypted: { ...enc1 },
          encryptionKeyId: enc1.keyId,
        },
      });
      const conn2 = await prisma.storageProviderConnection.create({
        data: {
          id: conn2Id,
          organizationId: org.id,
          name: "Drive 2",
          providerType: "GOOGLE_DRIVE",
          status: "CONNECTED",
          quotaConfidence: "HIGH",
          quotaTotalBytes: 100_000n,
          quotaUsedBytes: 0n,
          quotaAvailableBytes: 100_000n,
          quotaSyncedAt: new Date(),
          publicConfig: { accountEmail: `d2-${suffix}@gmail.com` },
          credentialsEncrypted: { ...enc2 },
          encryptionKeyId: enc2.keyId,
        },
      });
      drive1Id = conn1.id;
      drive2Id = conn2.id;

      const poolRow = await prisma.storagePool.create({
        data: {
          organizationId: org.id,
          name: "Drive Pool",
          allocationPolicy: "ROUND_ROBIN",
          status: "ACTIVE",
          createdById: user.id,
        },
      });
      await prisma.storagePoolMember.createMany({
        data: [
          {
            organizationId: org.id,
            poolId: poolRow.id,
            providerConnectionId: drive1Id,
            priority: 10,
          },
          {
            organizationId: org.id,
            poolId: poolRow.id,
            providerConnectionId: drive2Id,
            priority: 10,
          },
        ],
      });

      const policy = await prisma.storagePolicy.create({
        data: {
          organizationId: org.id,
          name: "Round Robin Policy",
          mode: "PREFERRED_POOL",
          allocationPolicy: "ROUND_ROBIN",
          preferredPoolId: poolRow.id,
          isDefault: true,
          createdById: user.id,
        },
      });

      await prisma.bucket.create({
        data: {
          organizationId: org.id,
          projectId: project.id,
          name: bucketName,
          defaultStoragePolicyId: policy.id,
          status: "ACTIVE",
          createdById: user.id,
        },
      });

      // Tight plan: 200B max storage, 500B monthly ingress, 50B monthly egress, 10 monthly requests
      const plan = await planService.createPlanAdmin(ownerActor, {
        slug: planSlug,
        name: "Gateway Quota Test Plan",
        isPublic: false,
        maxStorageBytes: "200",
        maxMonthlyIngressBytes: "500",
        maxMonthlyEgressBytes: "50",
        maxMonthlyRequests: "10",
        hardQuotaEnforcement: true,
      });
      await planService.assignOrganizationPlanAdmin(ownerActor, org.id, { planId: plan.id });

      const keySvc = new S3AccessKeyService({ prisma, kms });
      const issued = await keySvc.createAccessKey(ownerActor, org.id, {
        name: "Gateway Test Key",
        permissions: ["READ", "WRITE", "LIST", "DELETE"],
      });

      server = createS3GatewayServer({
        logger: createSilentLogger(),
        checkPostgres: () => Promise.resolve({ status: "ok", latencyMs: 1 }),
        prisma,
        kms,
        region: "us-east-1",
        driveSegmentSizeBytes: 64,
        driveDataTransport: driveTransport,
        metering,
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;

      s3Client = new S3Client({
        region: "us-east-1",
        endpoint: `http://127.0.0.1:${port}`,
        forcePathStyle: true,
        credentials: {
          accessKeyId: issued.accessKey.accessKeyId,
          secretAccessKey: issued.secretAccessKey,
        },
      });
    });

    afterAll(async () => {
      if (server) {
        await new Promise<void>((resolve, reject) =>
          server.close((err) => (err ? reject(err) : resolve())),
        );
      }
      if (orgId) {
        await prisma.organization.deleteMany({ where: { id: orgId } });
      }
      await prisma.plan.deleteMany({ where: { slug: planSlug } });
      if (ownerUserId) {
        await prisma.user.deleteMany({ where: { id: ownerUserId } });
      }
      await prisma.$disconnect();
      await closePgPool(pool);
    });

    it("enforces upload quota before accepting data, tracks segmented ingress/egress/requests, and reconciles cleanly", async () => {
      // 1. Over-quota PutObject (250B > 200B maxStorageBytes) MUST fail before any Drive upload occurs
      const oversizedPayload = Buffer.alloc(250, 0x41);
      let quotaErr: unknown;
      try {
        await s3Client.send(
          new PutObjectCommand({
            Bucket: bucketName,
            Key: "too-big.bin",
            Body: oversizedPayload,
          }),
        );
      } catch (err) {
        quotaErr = err;
      }
      expect(quotaErr).toBeInstanceOf(S3ServiceException);
      expect(quotaErr).toMatchObject({
        $metadata: { httpStatusCode: 507 },
        name: "InsufficientStorage",
      });
      expect((quotaErr as Error).message).toContain("STORAGE_BYTES");
      expect(driveTransport.uploadCalls).toBe(0);

      // 2. Upload 150B object (3 Drive segments: 64 + 64 + 22 across Drive1/Drive2)
      const obj1Payload = Buffer.from("A".repeat(64) + "B".repeat(64) + "C".repeat(22), "utf8");
      const put1 = await s3Client.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: "doc.bin",
          Body: obj1Payload,
        }),
      );
      expect(put1.ETag).toBeTruthy();
      expect(driveTransport.uploadCalls).toBe(3);

      // 3. Partial Range GetObject (bytes=60-79 -> 20B) must record exact EGRESS_BYTES & PROVIDER_EGRESS_BYTES
      const getRange = await s3Client.send(
        new GetObjectCommand({
          Bucket: bucketName,
          Key: "doc.bin",
          Range: "bytes=60-79",
        }),
      );
      const bytesRead = Buffer.from(await getRange.Body!.transformToByteArray());
      expect(bytesRead.toString("utf8")).toBe("A".repeat(4) + "B".repeat(16));

      // Reading another 40B exceeds maxMonthlyEgressBytes (20 + 40 = 60 > 50)
      await expect(
        s3Client.send(
          new GetObjectCommand({
            Bucket: bucketName,
            Key: "doc.bin",
            Range: "bytes=0-39",
          }),
        ),
      ).rejects.toBeInstanceOf(S3ServiceException);

      // 4. Overwrite with 80B object (fits inside 200B logical cap because replacement swaps 150 -> 80B? Wait: 150 + 80 reserved = 230 > 200 unless cap raised or smaller object!)
      // Put 40B replacement: 150 + 40 = 190 <= 200! After commit, logicalStoredBytes = 40B!
      const obj2Payload = Buffer.from("Z".repeat(40), "utf8");
      await s3Client.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: "doc.bin",
          Body: obj2Payload,
        }),
      );

      // Roll up usage events & check reconciliation while 40B active
      await metering.aggregatePendingEvents({ organizationId: orgId });
      const midRecon = await metering.reconcileOrganization(ownerActor, orgId, {
        granularity: "DAILY",
        autoRepair: false,
      });
      expect(midRecon.healthy).toBe(true);
      expect(midRecon.manifestLogicalStoredBytes).toBe("40");
      expect(midRecon.stateLogicalStoredBytes).toBe("40");
      expect(midRecon.stateReservedBytes).toBe("0");

      // 5. Delete object -> logicalStoredBytes returns to 0 and reconciles cleanly
      await s3Client.send(
        new DeleteObjectCommand({
          Bucket: bucketName,
          Key: "doc.bin",
        }),
      );
      await metering.aggregatePendingEvents({ organizationId: orgId });
      const finalRecon = await metering.reconcileOrganization(ownerActor, orgId, {
        granularity: "MONTHLY",
        autoRepair: false,
      });
      expect(finalRecon.healthy).toBe(true);
      expect(finalRecon.manifestLogicalStoredBytes).toBe("0");
      expect(finalRecon.eventsLogicalStoredBytes).toBe("0");
      expect(finalRecon.aggregateLogicalStoredBytes).toBe("0");
      expect(finalRecon.stateLogicalStoredBytes).toBe("0");
      expect(drive1Id && drive2Id).toBeTruthy();

      const summary = await metering.getOrganizationUsageSummary(ownerActor, orgId);
      expect(summary.usageState.monthIngressBytes).toBe("190"); // 150 + 40
      expect(summary.usageState.monthEgressBytes).toBe("20");
      expect(BigInt(summary.usageState.monthRequestCount)).toBeGreaterThanOrEqual(3n);
    }, 30_000);
  },
);
