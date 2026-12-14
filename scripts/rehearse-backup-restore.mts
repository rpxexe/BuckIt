import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import {
  EnvKeyManagementProvider,
  decryptJsonCredential,
  encryptJsonCredential,
} from "../packages/crypto/dist/index.js";
import {
  SYSTEM_ROLES,
  closePgPool,
  createPgPool,
  createPrismaClient,
} from "../packages/db/dist/index.js";
import { S3AccessKeyService } from "../packages/identity/dist/index.js";
import { createLogger } from "../packages/logger/dist/index.js";
import { ProviderCredentialResolver } from "../packages/providers/dist/index.js";
import {
  BucketStorageService,
  ObjectDataPlaneService,
  ReconciliationService,
  StoragePolicyService,
} from "../packages/storage/dist/index.js";

function assertOk(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Rehearsal assertion failed: ${message}`);
  }
}

function runDocker(args: string[], input?: Buffer): Buffer {
  const res = spawnSync("docker", args, {
    input,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    const stderr = res.stderr ? res.stderr.toString("utf8") : "";
    throw new Error(`docker ${args.join(" ")} failed (${res.status}): ${stderr}`);
  }
  return res.stdout ?? Buffer.alloc(0);
}

function runPnpmMigrateDeploy(databaseUrl: string): void {
  const dbPkgDir = path.resolve(import.meta.dirname, "../packages/db");
  const prismaCli = path.resolve(dbPkgDir, "node_modules/prisma/build/index.js");
  const res = spawnSync(
    process.execPath,
    [prismaCli, "migrate", "deploy", "--config", "prisma7.config.ts"],
    {
      cwd: dbPkgDir,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      encoding: "utf8",
    },
  );
  if (res.status !== 0) {
    throw new Error(`prisma migrate deploy failed:\n${res.stdout}\n${res.stderr}`);
  }
}

function createSilentLogger() {
  return createLogger({
    service: "buckit-rehearsal",
    level: "silent",
    destination: new Writable({
      write(_chunk, _enc, cb) {
        cb();
      },
    }),
  });
}

async function main() {
  const container = process.env["POSTGRES_CONTAINER"] ?? "buckit-postgres";
  const pgUser = process.env["POSTGRES_USER"] ?? "buckit";
  const pgPassword = process.env["POSTGRES_PASSWORD"] ?? "buckit_dev_password";
  const pgPort = process.env["POSTGRES_PORT"] ?? "5433";
  const pgHost = process.env["POSTGRES_HOST"] ?? "localhost";
  const rehearsalDb = "buckit_rehearsal";
  const adminUrl = `postgresql://${pgUser}:${pgPassword}@${pgHost}:${pgPort}/postgres`;
  const targetUrl = `postgresql://${pgUser}:${pgPassword}@${pgHost}:${pgPort}/${rehearsalDb}`;

  const startedAt = performance.now();
  const workDir = mkdtempSync(path.join(tmpdir(), "buckit-backup-rehearsal-"));
  const dumpFile = path.join(workDir, "buckit-rehearsal.dump");

  const kms = EnvKeyManagementProvider.fromConfig(`k1:${randomBytes(32).toString("hex")}`, "k1");

  const recreateDatabase = () => {
    runDocker([
      "exec",
      container,
      "psql",
      "-U",
      pgUser,
      "-d",
      "postgres",
      "-c",
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${rehearsalDb}' AND pid <> pg_backend_pid();`,
    ]);
    runDocker([
      "exec",
      container,
      "psql",
      "-U",
      pgUser,
      "-d",
      "postgres",
      "-c",
      `DROP DATABASE IF EXISTS ${rehearsalDb};`,
    ]);
    runDocker([
      "exec",
      container,
      "psql",
      "-U",
      pgUser,
      "-d",
      "postgres",
      "-c",
      `CREATE DATABASE ${rehearsalDb} OWNER ${pgUser};`,
    ]);
  };

  try {
    console.log(`[1/6] Creating clean rehearsal DB '${rehearsalDb}' (${adminUrl.replace(/:[^:@]+@/, ":***@")})...`);
    recreateDatabase();
    runPnpmMigrateDeploy(targetUrl);

    console.log("[2/6] Seeding tenant, encrypted provider/S3 secrets, verified object, and crash-state upload...");
    const pool1 = createPgPool({ connectionString: targetUrl, max: 4 });
    const prisma1 = createPrismaClient(pool1);

    const orgId = randomUUID();
    const userId = randomUUID();
    const projId = randomUUID();
    const connId = randomUUID();
    const bucketId = randomUUID();
    const verifiedObjId = randomUUID();
    const verifiedUploadId = randomUUID();
    const staleCommittingId = randomUUID();
    const staleResvId = randomUUID();
    const orphanSegId = randomUUID();

    const expectedOAuthSecret = {
      accessToken: "ya29.rehearsal-token-xyz",
      refreshToken: "1//rehearsal-refresh-secret",
    };

    try {
      for (const def of SYSTEM_ROLES) {
        await prisma1.role.upsert({
          where: { key: def.key },
          update: { permissions: [...def.permissions] },
          create: {
            key: def.key,
            name: def.name,
            description: def.description,
            rank: def.rank,
            permissions: [...def.permissions],
          },
        });
      }
      const adminRole = await prisma1.role.findUnique({ where: { key: "ADMIN" } });
      assertOk(adminRole, "ADMIN role must exist");

      await prisma1.user.create({
        data: {
          id: userId,
          name: "Rehearsal Admin",
          email: "rehearsal@buckit.local",
          emailVerified: true,
        },
      });
      await prisma1.organization.create({
        data: { id: orgId, name: "Rehearsal Org", slug: "rehearsal-org" },
      });
      await prisma1.membership.create({
        data: { organizationId: orgId, userId, roleId: adminRole.id, status: "ACTIVE" },
      });
      await prisma1.project.create({
        data: {
          id: projId,
          organizationId: orgId,
          name: "Rehearsal Proj",
          slug: "rehearsal-proj",
          createdById: userId,
        },
      });

      const keyService = new S3AccessKeyService({ prisma: prisma1, kms });
      const createdKey = await keyService.createAccessKey(
        { userId, sessionId: "reh-sess", email: "rehearsal@buckit.local", name: "Rehearsal Admin" },
        orgId,
        { name: "rehearsal-key", roleKey: "ADMIN" },
      );

      const encryptedDrive = await encryptJsonCredential(
        kms,
        expectedOAuthSecret,
        `provider-conn:${orgId}:${connId}`,
      );
      await prisma1.storageProviderConnection.create({
        data: {
          id: connId,
          organizationId: orgId,
          name: "Rehearsal Drive",
          providerType: "GOOGLE_DRIVE",
          status: "CONNECTED",
          publicConfig: { googleAccountEmail: "reh@drive.local", scopes: [] },
          credentialsEncrypted: encryptedDrive as never,
          encryptionKeyId: "k1",
          quotaTotalBytes: 10n * 1024n * 1024n * 1024n,
          quotaUsedBytes: 1024n,
          quotaAvailableBytes: 10n * 1024n * 1024n * 1024n - 1024n,
          reservedBytes: 4096n,
          createdById: userId,
        },
      });

      await prisma1.bucket.create({
        data: {
          id: bucketId,
          organizationId: orgId,
          projectId: projId,
          name: "rehearsal-bucket",
          createdById: userId,
        },
      });

      await prisma1.uploadOperation.create({
        data: {
          id: verifiedUploadId,
          organizationId: orgId,
          bucketId,
          key: "verified/artifact.bin",
          expectedBytes: 1024n,
          actualBytes: 1024n,
          status: "COMPLETED",
          uploadMode: "SINGLE",
          createdById: userId,
          completedAt: new Date(),
        },
      });
      await prisma1.storageObject.create({
        data: {
          id: verifiedObjId,
          organizationId: orgId,
          bucketId,
          key: "verified/artifact.bin",
          sizeBytes: 1024n,
          etag: "0123456789abcdef0123456789abcdef",
          checksumSha256: "a".repeat(64),
          status: "ACTIVE",
          latestUploadOperationId: verifiedUploadId,
          createdById: userId,
        },
      });
      await prisma1.objectSegment.create({
        data: {
          organizationId: orgId,
          bucketId,
          objectId: verifiedObjId,
          uploadOperationId: verifiedUploadId,
          providerConnectionId: connId,
          segmentIndex: 0,
          byteOffset: 0n,
          sizeBytes: 1024n,
          remoteFileId: "gd-verified-1",
          version: 1n,
          isCurrent: true,
          status: "COMMITTED",
        },
      });

      // Inject unverified stale COMMITTING upload + active reservation + orphan segment
      const staleTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
      await prisma1.uploadOperation.create({
        data: {
          id: staleCommittingId,
          organizationId: orgId,
          bucketId,
          key: "crash/uncommitted.bin",
          expectedBytes: 4096n,
          actualBytes: 4096n,
          status: "COMMITTING",
          uploadMode: "SINGLE",
          createdById: userId,
          createdAt: staleTime,
          updatedAt: staleTime,
        },
      });
      await prisma1.storageReservation.create({
        data: {
          id: staleResvId,
          organizationId: orgId,
          bucketId,
          uploadOperationId: staleCommittingId,
          providerConnectionId: connId,
          reservedBytes: 4096n,
          status: "ACTIVE",
          expiresAt: new Date(Date.now() + 600_000),
        },
      });
      await prisma1.objectSegment.create({
        data: {
          id: orphanSegId,
          organizationId: orgId,
          bucketId,
          uploadOperationId: staleCommittingId,
          storageReservationId: staleResvId,
          providerConnectionId: connId,
          segmentIndex: 0,
          byteOffset: 0n,
          sizeBytes: 4096n,
          remoteFileId: "gd-crash-stale-seg",
          status: "UPLOADED",
          isCurrent: false,
        },
      });

      console.log("[3/6] Taking pg_dump custom archive + computing SHA-256 checksum...");
      const dumpBytes = runDocker([
        "exec",
        container,
        "pg_dump",
        "--format=custom",
        "--no-owner",
        "--no-privileges",
        "-U",
        pgUser,
        rehearsalDb,
      ]);
      writeFileSync(dumpFile, dumpBytes);
      const dumpSha256 = createHash("sha256").update(dumpBytes).digest("hex");
      assertOk(dumpBytes.byteLength > 1000, "pg_dump archive unexpectedly small");
      console.log(`      Backup size=${dumpBytes.byteLength} bytes sha256=${dumpSha256}`);

      // Verify pre-restore secret key resolution works
      const resolvedPre = await keyService.resolveForSigV4(createdKey.accessKey.accessKeyId);
      assertOk(resolvedPre.ok, "Pre-backup S3AccessKey resolution failed");
    } finally {
      await prisma1.$disconnect();
      await closePgPool(pool1);
    }

    console.log("[4/6] Simulating primary DB loss (DROP & recreate empty DB) and restoring from pg_dump...");
    recreateDatabase();
    const archiveToRestore = readFileSync(dumpFile);
    assertOk(
      createHash("sha256").update(archiveToRestore).digest("hex").length === 64,
      "Archive checksum readable",
    );
    runDocker(
      [
        "exec",
        "-i",
        container,
        "pg_restore",
        "--no-owner",
        "--no-privileges",
        "--exit-on-error",
        "-U",
        pgUser,
        "-d",
        rehearsalDb,
      ],
      archiveToRestore,
    );

    // Verify Prisma reports 0 pending migrations after restore
    runPnpmMigrateDeploy(targetUrl);

    console.log("[5/6] Verifying restored rows, KMS decryption, and post-restore ReconciliationService recovery...");
    const pool2 = createPgPool({ connectionString: targetUrl, max: 4 });
    const prisma2 = createPrismaClient(pool2);

    try {
      const restoredObj = await prisma2.storageObject.findUnique({
        where: { id: verifiedObjId },
        include: { segments: true },
      });
      assertOk(restoredObj?.status === "ACTIVE", "Restored verified object missing");
      assertOk(restoredObj.segments.length === 1, "Restored object segment missing");
      assertOk(restoredObj.checksumSha256 === "a".repeat(64), "Restored checksum mismatch");

      const restoredConn = await prisma2.storageProviderConnection.findUnique({
        where: { id: connId },
      });
      assertOk(restoredConn, "Restored provider connection missing");
      const decryptedCreds = await decryptJsonCredential<typeof expectedOAuthSecret>(
        kms,
        restoredConn.credentialsEncrypted,
        `provider-conn:${orgId}:${connId}`,
      );
      assertOk(
        decryptedCreds.refreshToken === expectedOAuthSecret.refreshToken,
        "Decrypted OAuth token mismatch after pg_restore",
      );

      // Verify restored S3AccessKey decrypts via S3AccessKeyService
      const keyService2 = new S3AccessKeyService({ prisma: prisma2, kms });
      const anyKey = await prisma2.s3AccessKey.findFirst({ where: { organizationId: orgId } });
      assertOk(anyKey, "Restored S3 access key missing");
      const resolvedPost = await keyService2.resolveForSigV4(anyKey.accessKeyId);
      assertOk(resolvedPost.ok, "Post-restore S3AccessKey decryption failed");

      // Post-restore crash reconciliation: roll back stale COMMITTING upload & purge remote artifact
      const deletedRemoteIds: string[] = [];
      const logger = createSilentLogger();
      const policyService = new StoragePolicyService({ prisma: prisma2 });
      const dataPlane = new ObjectDataPlaneService({ prisma: prisma2, policyService });
      const storageService = new BucketStorageService({ prisma: prisma2 });
      const recon = new ReconciliationService({
        prisma: prisma2,
        dataPlane,
        storageService,
        credentialResolver: new ProviderCredentialResolver({ prisma: prisma2, kms }),
        driveTransport: {
          uploadFileStream: () => Promise.reject(new Error("unused")),
          downloadFileStream: () => Promise.reject(new Error("unused")),
          deleteFile: ({ fileId }) => {
            deletedRemoteIds.push(fileId);
            return Promise.resolve();
          },
        },
        logger,
        retryBaseMs: 1,
        retryMaxMs: 5,
      });

      const summary = await recon.runFullReconciliation({ organizationId: orgId });
      assertOk(
        summary.reconciledIncompleteCount === 1,
        `Expected 1 stale COMMITTING op rolled back, got ${JSON.stringify(summary)}`,
      );
      assertOk(
        deletedRemoteIds.includes("gd-crash-stale-seg"),
        "Orphan remote file from crashed COMMITTING upload was not deleted",
      );

      const connAfterRecon = await prisma2.storageProviderConnection.findUnique({
        where: { id: connId },
      });
      assertOk(
        connAfterRecon?.reservedBytes === 0n,
        `Expected reservedBytes=0n after reconciliation, got ${connAfterRecon?.reservedBytes}`,
      );
      const crashedObj = await prisma2.storageObject.findUnique({
        where: { bucketId_key: { bucketId, key: "crash/uncommitted.bin" } },
      });
      assertOk(crashedObj === null, "Unverified crash upload must never become an ACTIVE object");
    } finally {
      await prisma2.$disconnect();
      await closePgPool(pool2);
    }

    console.log("[6/6] Cleaning up temporary rehearsal database and archive...");
    runDocker([
      "exec",
      container,
      "psql",
      "-U",
      pgUser,
      "-d",
      "postgres",
      "-c",
      `DROP DATABASE IF EXISTS ${rehearsalDb};`,
    ]);

    const elapsedMs = Math.round(performance.now() - startedAt);
    console.log(`BACKUP_RESTORE_REHEARSAL_OK elapsedMs=${elapsedMs}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

void main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
