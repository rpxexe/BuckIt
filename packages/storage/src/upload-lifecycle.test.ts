import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  IdempotencyConflictError,
  InvalidUploadStateTransitionError,
  ObjectPreconditionFailedError,
  PlacementError,
} from "./errors.js";
import { StoragePolicyService } from "./placement-service.js";
import { BucketStorageService } from "./storage-service.js";
import { createDriveConnection, createStorageMockDb, createTestActor } from "./test-helpers.js";

describe("@buckit/storage upload state machine, overwrite safety & rollback", () => {
  it("executes INITIATED -> RESERVED -> UPLOADING -> PROVIDER_STORED -> COMMITTING -> COMPLETED with safe overwrite & rollback", async () => {
    const orgId = randomUUID();
    const projectId = randomUUID();
    const ownerId = randomUUID();
    const memberId = randomUUID();
    const driveId = randomUUID();
    const currentTime = new Date("2026-12-11T10:00:00Z");

    const mock = createStorageMockDb({
      orgs: [
        {
          id: orgId,
          name: "Org",
          slug: "org",
          status: "ACTIVE",
          createdAt: currentTime,
          updatedAt: currentTime,
        },
      ],
      memberships: [
        {
          id: randomUUID(),
          organizationId: orgId,
          userId: ownerId,
          roleId: "role-OWNER",
          status: "ACTIVE",
          createdAt: currentTime,
          updatedAt: currentTime,
        },
        {
          id: randomUUID(),
          organizationId: orgId,
          userId: memberId,
          roleId: "role-MEMBER",
          status: "ACTIVE",
          createdAt: currentTime,
          updatedAt: currentTime,
        },
      ],
      projects: [
        {
          id: projectId,
          organizationId: orgId,
          name: "Proj",
          slug: "proj",
          description: null,
          status: "ACTIVE",
          createdById: ownerId,
          createdAt: currentTime,
          updatedAt: currentTime,
        },
      ],
      connections: [
        createDriveConnection({
          id: driveId,
          organizationId: orgId,
          name: "main-drive",
          totalBytes: 5000n,
          usedBytes: 1000n, // 4000 free
          quotaSyncedAt: currentTime,
        }),
      ],
      nowFn: () => currentTime,
    });

    const owner = createTestActor(ownerId, "owner@org.test");
    const member = createTestActor(memberId, "member@org.test");
    const policyService = new StoragePolicyService({ prisma: mock.prisma });
    const storageService = new BucketStorageService({ prisma: mock.prisma, policyService });

    const policy = await policyService.createPolicy(owner, orgId, {
      name: "Drive Pin",
      mode: "PINNED_PROVIDER",
      pinnedProviderConnectionId: driveId,
    });
    const bucket = await storageService.createBucket(member, orgId, {
      name: "app-assets",
      projectId,
      defaultStoragePolicyId: policy.id,
    });

    // ── Version 1: full explicit state machine ──
    const initV1 = await storageService.initiateUpload(member, orgId, bucket.id, {
      key: "config/settings.json",
      expectedBytes: 1000,
      contentType: "application/json",
      idempotencyKey: "init-v1",
    });
    expect(initV1.upload.status).toBe("INITIATED");
    expect(initV1.replayed).toBe(false);

    // Idempotent replay
    const initV1Replay = await storageService.initiateUpload(member, orgId, bucket.id, {
      key: "config/settings.json",
      expectedBytes: 1000,
      contentType: "application/json",
      idempotencyKey: "init-v1",
    });
    expect(initV1Replay.replayed).toBe(true);
    expect(initV1Replay.upload.id).toBe(initV1.upload.id);

    // Idempotency mismatch (different expectedBytes with same key) -> 409
    await expect(
      storageService.initiateUpload(member, orgId, bucket.id, {
        key: "config/settings.json",
        expectedBytes: 2000,
        contentType: "application/json",
        idempotencyKey: "init-v1",
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    // Illegal transition INITIATED -> UPLOADING before reservation
    await expect(
      storageService.markUploadUploading(member, orgId, bucket.id, initV1.upload.id),
    ).rejects.toBeInstanceOf(InvalidUploadStateTransitionError);

    const reservedV1 = await storageService.reserveUploadPlacement(
      member,
      orgId,
      bucket.id,
      initV1.upload.id,
      {},
      currentTime,
    );
    expect(reservedV1.upload.status).toBe("RESERVED");
    expect(reservedV1.reservation.status).toBe("ACTIVE");
    expect(mock.getConnection(driveId)?.reservedBytes).toBe(1000n);

    const uploadingV1 = await storageService.markUploadUploading(
      member,
      orgId,
      bucket.id,
      initV1.upload.id,
    );
    expect(uploadingV1.status).toBe("UPLOADING");

    const storedV1 = await storageService.markProviderStored(
      member,
      orgId,
      bucket.id,
      initV1.upload.id,
      {
        remoteFileId: "drive-file-v1",
        remoteEtag: '"etag-v1"',
        actualBytes: 950,
      },
    );
    expect(storedV1.status).toBe("PROVIDER_STORED");

    const committingV1 = await storageService.markCommitting(
      member,
      orgId,
      bucket.id,
      initV1.upload.id,
    );
    expect(committingV1.status).toBe("COMMITTING");

    const committedV1 = await storageService.commitUpload(
      member,
      orgId,
      bucket.id,
      initV1.upload.id,
      { actualBytes: 950, etag: '"etag-v1"', idempotencyKey: "commit-v1" },
      currentTime,
    );
    expect(committedV1.upload.status).toBe("COMPLETED");
    expect(committedV1.upload.targetVersion).toBe("1");
    expect(committedV1.object.currentVersion).toBe("1");
    expect(committedV1.object.sizeBytes).toBe("950");
    expect(committedV1.object.segments?.[0]?.remoteFileId).toBe("drive-file-v1");
    expect(committedV1.object.segments?.[0]?.isCurrent).toBe(true);
    expect(mock.getConnection(driveId)?.reservedBytes).toBe(0n);
    expect(mock.getConnection(driveId)?.quotaAvailableBytes).toBe(3050n); // 4000 - 950

    // Commit idempotency replay
    const commitReplay = await storageService.commitUpload(
      member,
      orgId,
      bucket.id,
      initV1.upload.id,
      { actualBytes: 950, etag: '"etag-v1"', idempotencyKey: "commit-v1" },
      currentTime,
    );
    expect(commitReplay.replayed).toBe(true);

    // ── Safe Overwrite + Rollback before commit ──
    const abortedOverwrite = await storageService.initiateAndReserveUpload(
      member,
      orgId,
      bucket.id,
      { key: "config/settings.json", expectedBytes: 800 },
      currentTime,
    );
    expect(mock.getConnection(driveId)?.reservedBytes).toBe(800n);

    // V1 must STILL be readable cleanly while V2 is in flight!
    const currentDuringOverwrite = await storageService.getObject(
      member,
      orgId,
      bucket.id,
      "config/settings.json",
    );
    expect(currentDuringOverwrite.currentVersion).toBe("1");

    // Roll back V2 -> FAILED, reservation RELEASED, V1 preserved
    const rolledBack = await storageService.failOrRollbackUpload(
      member,
      orgId,
      bucket.id,
      abortedOverwrite.upload.id,
      { reasonCode: "CLIENT_ABORTED", reasonMessage: "User cancelled" },
      currentTime,
    );
    expect(rolledBack.status).toBe("FAILED");
    expect(rolledBack.reservations?.[0]?.status).toBe("RELEASED");
    expect(mock.getConnection(driveId)?.reservedBytes).toBe(0n);

    // ── Precondition Failure at PROVIDER_STORED -> RECONCILIATION_REQUIRED & safe V1 preservation ──
    const ifNoneMatchUpload = await storageService.initiateAndReserveUpload(
      member,
      orgId,
      bucket.id,
      { key: "config/settings.json", expectedBytes: 600, ifNoneMatch: true },
      currentTime,
    );
    await storageService.markUploadUploading(member, orgId, bucket.id, ifNoneMatchUpload.upload.id);
    await storageService.markProviderStored(member, orgId, bucket.id, ifNoneMatchUpload.upload.id, {
      remoteFileId: "drive-orphan-v2",
    });

    await expect(
      storageService.commitUpload(
        member,
        orgId,
        bucket.id,
        ifNoneMatchUpload.upload.id,
        {},
        currentTime,
      ),
    ).rejects.toBeInstanceOf(ObjectPreconditionFailedError);

    const reconUpload = await storageService.getUploadOperation(
      member,
      orgId,
      bucket.id,
      ifNoneMatchUpload.upload.id,
    );
    expect(reconUpload.status).toBe("RECONCILIATION_REQUIRED");
    expect(reconUpload.segments?.[0]?.status).toBe("ORPHANED");
    // Reservation stays held until reconciliation confirms cleanup
    expect(mock.getConnection(driveId)?.reservedBytes).toBe(600n);

    // Reconcile cleanup -> FAILED & frees reservation cleanly
    const reconciled = await storageService.resolveReconciliation(
      member,
      orgId,
      bucket.id,
      ifNoneMatchUpload.upload.id,
      { resolution: "CLEANUP_CONFIRMED" },
      currentTime,
    );
    expect(reconciled.upload.status).toBe("FAILED");
    expect(mock.getConnection(driveId)?.reservedBytes).toBe(0n);

    // ── Successful Safe Overwrite (Version 2) ──
    const overwriteV2 = await storageService.initiateAndReserveUpload(
      member,
      orgId,
      bucket.id,
      { key: "config/settings.json", expectedBytes: 1200, expectedVersion: 1 },
      currentTime,
    );
    await storageService.markUploadUploading(member, orgId, bucket.id, overwriteV2.upload.id);
    await storageService.markProviderStored(member, orgId, bucket.id, overwriteV2.upload.id, {
      remoteFileId: "drive-file-v2",
      remoteEtag: '"etag-v2"',
      actualBytes: 1100,
    });
    const committedV2 = await storageService.commitUpload(
      member,
      orgId,
      bucket.id,
      overwriteV2.upload.id,
      {},
      currentTime,
    );
    expect(committedV2.object.currentVersion).toBe("2");
    expect(committedV2.object.segments?.[0]?.remoteFileId).toBe("drive-file-v2");
    expect(mock.getAllObjects()).toHaveLength(1); // unique (bucketId, key) row preserved!

    const allSegs = mock.getAllSegments();
    const v1Seg = allSegs.find((s) => s.remoteFileId === "drive-file-v1");
    expect(v1Seg?.status).toBe("SUPERSEDED");
    expect(v1Seg?.isCurrent).toBe(false);
  });

  it("handles concurrent capacity exhaustion and expired reservation reclamation", async () => {
    const orgId = randomUUID();
    const projectId = randomUUID();
    const ownerId = randomUUID();
    const driveId = randomUUID();
    const startTime = new Date("2026-12-11T10:00:00Z");

    const mock = createStorageMockDb({
      orgs: [
        {
          id: orgId,
          name: "Org",
          slug: "org",
          status: "ACTIVE",
          createdAt: startTime,
          updatedAt: startTime,
        },
      ],
      memberships: [
        {
          id: randomUUID(),
          organizationId: orgId,
          userId: ownerId,
          roleId: "role-OWNER",
          status: "ACTIVE",
          createdAt: startTime,
          updatedAt: startTime,
        },
      ],
      projects: [
        {
          id: projectId,
          organizationId: orgId,
          name: "Proj",
          slug: "proj",
          description: null,
          status: "ACTIVE",
          createdById: ownerId,
          createdAt: startTime,
          updatedAt: startTime,
        },
      ],
      connections: [
        createDriveConnection({
          id: driveId,
          organizationId: orgId,
          name: "tiny-drive",
          totalBytes: 1000n,
          usedBytes: 0n,
          quotaSyncedAt: startTime,
        }),
      ],
      nowFn: () => startTime,
    });

    const owner = createTestActor(ownerId);
    const policyService = new StoragePolicyService({ prisma: mock.prisma });
    const storageService = new BucketStorageService({ prisma: mock.prisma, policyService });

    const policy = await policyService.createPolicy(owner, orgId, {
      name: "Pin Tiny",
      mode: "PINNED_PROVIDER",
      pinnedProviderConnectionId: driveId,
    });
    const bucket = await storageService.createBucket(owner, orgId, {
      name: "race-bucket",
      projectId,
      defaultStoragePolicyId: policy.id,
    });

    const outcomes = await Promise.allSettled([
      storageService.initiateAndReserveUpload(
        owner,
        orgId,
        bucket.id,
        { key: "file-a", expectedBytes: 600 },
        startTime,
      ),
      storageService.initiateAndReserveUpload(
        owner,
        orgId,
        bucket.id,
        { key: "file-b", expectedBytes: 600 },
        startTime,
      ),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(PlacementError);
    expect(mock.getConnection(driveId)?.reservedBytes).toBe(600n);

    // Advance past 900s reservation TTL -> reclaim frees reservedBytes and marks upload FAILED
    const expiredAt = new Date(startTime.getTime() + 1000_000);
    const reclaimed = await storageService.reclaimExpiredStorageReservations(expiredAt);
    expect(reclaimed.reclaimedCount).toBe(1);
    expect(mock.getConnection(driveId)?.reservedBytes).toBe(0n);

    const winnerId = (fulfilled[0] as PromiseFulfilledResult<{ upload: { id: string } }>).value
      .upload.id;
    const expiredUpload = await storageService.getUploadOperation(
      owner,
      orgId,
      bucket.id,
      winnerId,
    );
    expect(expiredUpload.status).toBe("FAILED");
    expect(expiredUpload.failureCode).toBe("RESERVATION_EXPIRED");
  });

  it("supports keyset cursor pagination and prefix filtering in listObjectsPage", async () => {
    const orgId = randomUUID();
    const projectId = randomUUID();
    const userId = randomUUID();
    const driveId = randomUUID();
    const now = new Date("2026-12-13T10:00:00Z");

    const mock = createStorageMockDb({
      orgs: [
        { id: orgId, name: "Org", slug: "org", status: "ACTIVE", createdAt: now, updatedAt: now },
      ],
      memberships: [
        {
          id: randomUUID(),
          organizationId: orgId,
          userId,
          roleId: "role-OWNER",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      projects: [
        {
          id: projectId,
          organizationId: orgId,
          name: "Proj",
          slug: "proj",
          description: null,
          status: "ACTIVE",
          createdById: userId,
          createdAt: now,
          updatedAt: now,
        },
      ],
      connections: [
        createDriveConnection({
          id: driveId,
          organizationId: orgId,
          name: "drive-1",
          totalBytes: 100_000n,
          usedBytes: 0n,
          quotaSyncedAt: now,
        }),
      ],
      nowFn: () => now,
    });

    const actor = createTestActor(userId);
    const policyService = new StoragePolicyService({ prisma: mock.prisma });
    const storageService = new BucketStorageService({ prisma: mock.prisma, policyService });

    await policyService.createPolicy(actor, orgId, {
      name: "Pinned",
      isDefault: true,
      mode: "PINNED_PROVIDER",
      pinnedProviderConnectionId: driveId,
    });
    const bucket = await storageService.createBucket(actor, orgId, {
      name: "paginated-bkt",
      projectId,
    });

    for (const key of ["logs/a.txt", "logs/b.txt", "logs/c.txt", "media/x.png"]) {
      const init = await storageService.initiateAndReserveUpload(
        actor,
        orgId,
        bucket.id,
        { key, expectedBytes: 100 },
        now,
      );
      await storageService.markUploadUploading(actor, orgId, bucket.id, init.upload.id);
      await storageService.markProviderStored(actor, orgId, bucket.id, init.upload.id, {
        remoteFileId: `f-${key}`,
        actualBytes: 100,
      });
      await storageService.markCommitting(actor, orgId, bucket.id, init.upload.id);
      await storageService.commitUpload(actor, orgId, bucket.id, init.upload.id, {
        actualBytes: 100,
      });
    }

    const page1 = await storageService.listObjectsPage(actor, orgId, bucket.id, {
      prefix: "logs/",
      limit: 2,
    });
    expect(page1.objects.map((o) => o.key)).toEqual(["logs/a.txt", "logs/b.txt"]);
    expect(page1.isTruncated).toBe(true);
    expect(page1.nextCursor).toBe("logs/b.txt");

    const page2 = await storageService.listObjectsPage(actor, orgId, bucket.id, {
      prefix: "logs/",
      cursor: page1.nextCursor!,
      limit: 2,
    });
    expect(page2.objects.map((o) => o.key)).toEqual(["logs/c.txt"]);
    expect(page2.isTruncated).toBe(false);
    expect(page2.nextCursor).toBeNull();
  });
});
