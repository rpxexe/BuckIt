import { randomUUID } from "node:crypto";
import { ForbiddenError, NotFoundError } from "@buckit/identity";
import { describe, expect, it } from "vitest";
import { PlacementError } from "./errors.js";
import { StoragePolicyService } from "./placement-service.js";
import { BucketStorageService } from "./storage-service.js";
import {
  createDriveConnection,
  createS3Connection,
  createStorageMockDb,
  createTestActor,
} from "./test-helpers.js";

describe("@buckit/storage policies & transactional placement", () => {
  it("enforces PINNED_PROVIDER without falling back when pinned provider is unavailable", async () => {
    const orgId = randomUUID();
    const projectId = randomUUID();
    const userId = randomUUID();
    const now = new Date("2026-12-11T10:00:00Z");

    const s3Id = randomUUID();
    const driveId = randomUUID();

    const mock = createStorageMockDb({
      orgs: [
        { id: orgId, name: "Org", slug: "org", status: "ACTIVE", createdAt: now, updatedAt: now },
      ],
      memberships: [
        {
          id: randomUUID(),
          organizationId: orgId,
          userId,
          roleId: "role-ADMIN",
          status: "ACTIVE",
          createdAt: now,
          updatedAt: now,
        },
      ],
      projects: [
        {
          id: projectId,
          organizationId: orgId,
          name: "Core",
          slug: "core",
          description: null,
          status: "ACTIVE",
          createdById: userId,
          createdAt: now,
          updatedAt: now,
        },
      ],
      connections: [
        createS3Connection({ id: s3Id, organizationId: orgId, name: "pinned-s3" }),
        createDriveConnection({
          id: driveId,
          organizationId: orgId,
          name: "small-drive",
          totalBytes: 1000n,
          usedBytes: 800n, // 200 available
        }),
      ],
      nowFn: () => now,
    });

    const actor = createTestActor(userId);
    const policyService = new StoragePolicyService({ prisma: mock.prisma });
    const storageService = new BucketStorageService({ prisma: mock.prisma, policyService });

    const s3PinnedPolicy = await policyService.createPolicy(actor, orgId, {
      name: "Pin to S3",
      mode: "PINNED_PROVIDER",
      pinnedProviderConnectionId: s3Id,
    });
    const drivePinnedPolicy = await policyService.createPolicy(actor, orgId, {
      name: "Pin to Drive",
      mode: "PINNED_PROVIDER",
      pinnedProviderConnectionId: driveId,
    });

    const bucket = await storageService.createBucket(actor, orgId, {
      name: "pinned-bucket",
      projectId,
      defaultStoragePolicyId: s3PinnedPolicy.id,
    });

    const s3Res = await storageService.initiateAndReserveUpload(
      actor,
      orgId,
      bucket.id,
      { key: "video.mp4", expectedBytes: 5000 },
      now,
    );
    expect(s3Res.selectedConnection.id).toBe(s3Id);
    expect(s3Res.upload.status).toBe("RESERVED");
    expect(mock.getConnection(s3Id)?.reservedBytes).toBe(5000n);

    // Request 500 bytes pinned to small-drive (only 200 available) -> fails cleanly instead of falling back to S3
    await expect(
      storageService.initiateAndReserveUpload(
        actor,
        orgId,
        bucket.id,
        {
          key: "too-big.bin",
          expectedBytes: 500,
          storagePolicyId: drivePinnedPolicy.id,
        },
        now,
      ),
    ).rejects.toBeInstanceOf(PlacementError);
    expect(mock.getConnection(driveId)?.reservedBytes).toBe(0n);
  });

  it("prefers PREFERRED_PROVIDER_GROUP primary members and falls back across allocation policies", async () => {
    const orgId = randomUUID();
    const projectId = randomUUID();
    const userId = randomUUID();
    const now = new Date("2026-12-11T10:00:00Z");

    const prefAId = randomUUID();
    const prefBId = randomUUID();
    const fallbackCId = randomUUID();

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
          name: "Core",
          slug: "core",
          description: null,
          status: "ACTIVE",
          createdById: userId,
          createdAt: now,
          updatedAt: now,
        },
      ],
      connections: [
        createDriveConnection({
          id: prefAId,
          organizationId: orgId,
          name: "pref-a",
          totalBytes: 2000n,
          usedBytes: 1500n, // 500 free
          quotaSyncedAt: now,
        }),
        createDriveConnection({
          id: prefBId,
          organizationId: orgId,
          name: "pref-b",
          totalBytes: 2000n,
          usedBytes: 1000n, // 1000 free
          quotaSyncedAt: now,
        }),
        createDriveConnection({
          id: fallbackCId,
          organizationId: orgId,
          name: "fallback-c",
          totalBytes: 10000n,
          usedBytes: 0n, // 10000 free, secondary group!
          quotaSyncedAt: now,
        }),
      ],
      nowFn: () => now,
    });

    const actor = createTestActor(userId);
    const policyService = new StoragePolicyService({ prisma: mock.prisma });
    const storageService = new BucketStorageService({ prisma: mock.prisma, policyService });

    const groupPolicy = await policyService.createPolicy(actor, orgId, {
      name: "Tiered Drive Group",
      isDefault: true,
      mode: "PREFERRED_PROVIDER_GROUP",
      allocationPolicy: "MOST_AVAILABLE",
      members: [
        { providerConnectionId: prefAId, priority: 1, isPreferred: true },
        { providerConnectionId: prefBId, priority: 2, isPreferred: true },
        { providerConnectionId: fallbackCId, priority: 1, isPreferred: false },
      ],
    });

    const bucket = await storageService.createBucket(actor, orgId, {
      name: "group-bucket",
      projectId,
    });

    // 1. MOST_AVAILABLE chooses prefB (1000 free) over fallbackC (10000 free) because prefB is in preferred tier!
    const pick1 = await storageService.initiateAndReserveUpload(
      actor,
      orgId,
      bucket.id,
      { key: "k1", expectedBytes: 600 },
      now,
    );
    expect(pick1.selectedConnection.id).toBe(prefBId);
    expect(pick1.isCapacityGuaranteed).toBe(false);
    expect(pick1.disclaimer).toContain("do not guarantee commercial storage capacity");

    // 2. Next 600 bytes: prefB has 400 left, prefA has 500 left -> both preferred members are < 600 -> falls back to fallbackC!
    const pick2 = await storageService.initiateAndReserveUpload(
      actor,
      orgId,
      bucket.id,
      { key: "k2", expectedBytes: 600 },
      now,
    );
    expect(pick2.selectedConnection.id).toBe(fallbackCId);

    // 3. Switch to PRIORITY for 300-byte allocations -> picks prefA (priority 1, 500 free) before prefB (priority 2, 400 free)
    await policyService.updatePolicy(actor, orgId, groupPolicy.id, {
      allocationPolicy: "PRIORITY",
    });
    const pick3 = await storageService.initiateAndReserveUpload(
      actor,
      orgId,
      bucket.id,
      { key: "k3", expectedBytes: 300 },
      now,
    );
    expect(pick3.selectedConnection.id).toBe(prefAId);

    // 4. Switch to ROUND_ROBIN for 100-byte allocations -> cycles across preferred tier [prefA, prefB]
    await policyService.updatePolicy(actor, orgId, groupPolicy.id, {
      allocationPolicy: "ROUND_ROBIN",
    });
    const rr1 = await storageService.initiateAndReserveUpload(
      actor,
      orgId,
      bucket.id,
      { key: "rr1", expectedBytes: 100 },
      now,
    );
    const rr2 = await storageService.initiateAndReserveUpload(
      actor,
      orgId,
      bucket.id,
      { key: "rr2", expectedBytes: 100 },
      now,
    );
    expect([rr1.selectedConnection.id, rr2.selectedConnection.id].sort()).toEqual(
      [prefAId, prefBId].sort(),
    );
  });

  it("routes through PREFERRED_POOL and enforces cross-organization isolation", async () => {
    const orgAId = randomUUID();
    const orgBId = randomUUID();
    const projAId = randomUUID();
    const poolId = randomUUID();
    const driveA1 = randomUUID();
    const driveA2 = randomUUID();
    const userAId = randomUUID();
    const userBId = randomUUID();
    const now = new Date("2026-12-11T10:00:00Z");

    const mock = createStorageMockDb({
      orgs: [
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
      memberships: [
        {
          id: randomUUID(),
          organizationId: orgAId,
          userId: userAId,
          roleId: "role-ADMIN",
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
      projects: [
        {
          id: projAId,
          organizationId: orgAId,
          name: "Proj A",
          slug: "proj-a",
          description: null,
          status: "ACTIVE",
          createdById: userAId,
          createdAt: now,
          updatedAt: now,
        },
      ],
      connections: [
        createDriveConnection({
          id: driveA1,
          organizationId: orgAId,
          name: "a1",
          totalBytes: 5000n,
          usedBytes: 4900n, // stale test!
          quotaSyncedAt: new Date(now.getTime() - 7200_000), // 2h ago
        }),
        createDriveConnection({
          id: driveA2,
          organizationId: orgAId,
          name: "a2",
          totalBytes: 5000n,
          usedBytes: 1000n, // 4000 free fresh
          quotaSyncedAt: now,
        }),
      ],
      pools: [
        {
          id: poolId,
          organizationId: orgAId,
          projectId: projAId,
          name: "Pool A",
          allocationPolicy: "PRIORITY",
          status: "ACTIVE",
          quotaStaleAfterSeconds: 3600,
          minFreeReserveBytes: 0n,
          roundRobinCursor: 0,
          createdById: userAId,
          createdAt: now,
          updatedAt: now,
        },
      ],
      poolMembers: [
        {
          id: randomUUID(),
          organizationId: orgAId,
          poolId,
          providerConnectionId: driveA1,
          priority: 1,
          weight: 1,
          status: "ACTIVE",
          lastAllocatedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: randomUUID(),
          organizationId: orgAId,
          poolId,
          providerConnectionId: driveA2,
          priority: 2,
          weight: 1,
          status: "ACTIVE",
          lastAllocatedAt: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      nowFn: () => now,
    });

    const actorA = createTestActor(userAId, "a@org-a.test");
    const actorB = createTestActor(userBId, "b@org-b.test");
    const policyService = new StoragePolicyService({ prisma: mock.prisma });
    const storageService = new BucketStorageService({ prisma: mock.prisma, policyService });

    const poolPolicy = await policyService.createPolicy(actorA, orgAId, {
      name: "Use Pool A",
      mode: "PREFERRED_POOL",
      preferredPoolId: poolId,
      allocationPolicy: "PRIORITY",
    });

    const bucketA = await storageService.createBucket(actorA, orgAId, {
      name: "bucket-a",
      projectId: projAId,
      defaultStoragePolicyId: poolPolicy.id,
    });

    // driveA1 (priority 1) is stale -> skips to driveA2 (priority 2, fresh)
    const placement = await storageService.initiateAndReserveUpload(
      actorA,
      orgAId,
      bucketA.id,
      { key: "doc.pdf", expectedBytes: 500 },
      now,
    );
    expect(placement.selectedConnection.id).toBe(driveA2);

    // Cross-org access rejected
    await expect(policyService.getPolicy(actorB, orgAId, poolPolicy.id)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(storageService.getBucket(actorA, orgBId, bucketA.id)).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    await expect(policyService.getPolicy(actorB, orgBId, poolPolicy.id)).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("enforces health-aware allocation, explicit FAIL_FAST vs FALLBACK_TO_SECONDARY, and PINNED_PROVIDER guardrails for AWS_S3 / CLOUDFLARE_R2 / MINIO", async () => {
    const orgId = randomUUID();
    const projectId = randomUUID();
    const userId = randomUUID();
    const now = new Date("2026-12-13T10:00:00Z");

    const awsId = randomUUID();
    const r2Id = randomUUID();
    const minioSecondaryId = randomUUID();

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
        createS3Connection({
          id: awsId,
          organizationId: orgId,
          name: "aws-primary",
          providerType: "AWS_S3",
          consecutiveFailures: 2, // degraded health history compared to r2
        }),
        createS3Connection({
          id: r2Id,
          organizationId: orgId,
          name: "r2-primary",
          providerType: "CLOUDFLARE_R2",
          consecutiveFailures: 0,
        }),
        createS3Connection({
          id: minioSecondaryId,
          organizationId: orgId,
          name: "minio-secondary",
          providerType: "MINIO",
          consecutiveFailures: 0,
        }),
      ],
      nowFn: () => now,
    });

    const actor = createTestActor(userId);
    const policyService = new StoragePolicyService({ prisma: mock.prisma });
    const storageService = new BucketStorageService({ prisma: mock.prisma, policyService });

    // PINNED_PROVIDER rejects FALLBACK_TO_SECONDARY on create or update
    await expect(
      policyService.createPolicy(actor, orgId, {
        name: "Invalid Pinned R2",
        mode: "PINNED_PROVIDER",
        pinnedProviderConnectionId: r2Id,
        failurePolicy: "FALLBACK_TO_SECONDARY",
      }),
    ).rejects.toThrow();

    const pinnedAwsPolicy = await policyService.createPolicy(actor, orgId, {
      name: "Pinned AWS",
      mode: "PINNED_PROVIDER",
      pinnedProviderConnectionId: awsId,
    });
    expect(pinnedAwsPolicy.failurePolicy).toBe("FAIL_FAST");

    // Health-aware PREFERRED_PROVIDER_GROUP prefers r2 (0 failures) over aws (2 failures) even if aws has higher priority
    const groupPolicy = await policyService.createPolicy(actor, orgId, {
      name: "Multi-Cloud Tiered",
      isDefault: true,
      mode: "PREFERRED_PROVIDER_GROUP",
      allocationPolicy: "PRIORITY",
      failurePolicy: "FAIL_FAST",
      members: [
        { providerConnectionId: awsId, priority: 1, isPreferred: true },
        { providerConnectionId: r2Id, priority: 2, isPreferred: true },
        { providerConnectionId: minioSecondaryId, priority: 1, isPreferred: false },
      ],
    });
    expect(groupPolicy.failurePolicy).toBe("FAIL_FAST");

    const bucket = await storageService.createBucket(actor, orgId, {
      name: "phase9-multi-cloud",
      projectId,
    });

    const pickHealthy = await storageService.initiateAndReserveUpload(
      actor,
      orgId,
      bucket.id,
      { key: "obj-r2.bin", expectedBytes: 512 },
      now,
    );
    expect(pickHealthy.selectedConnection.id).toBe(r2Id);
    expect(pickHealthy.selectedConnection.providerType).toBe("CLOUDFLARE_R2");
    expect(pickHealthy.usedFallback).toBe(false);

    // Commit object on R2 through valid upload state transitions
    await storageService.markUploadUploading(actor, orgId, bucket.id, pickHealthy.upload.id);
    await storageService.markProviderStored(actor, orgId, bucket.id, pickHealthy.upload.id, {
      remoteFileId: "r2-obj-key",
      remoteEtag: '"etag-r2-1"',
      actualBytes: 512,
    });
    await storageService.markCommitting(actor, orgId, bucket.id, pickHealthy.upload.id);
    await storageService.commitUpload(
      actor,
      orgId,
      bucket.id,
      pickHealthy.upload.id,
      {
        actualBytes: 512,
        etag: '"etag-r2-1"',
      },
      now,
    );

    // Simulate both preferred providers becoming unhealthy/rate-limited
    await mock.prisma.storageProviderConnection.update({
      where: { id_organizationId: { id: awsId, organizationId: orgId } },
      data: { status: "ERROR", lastErrorCode: "NetworkTimeout" },
    });
    await mock.prisma.storageProviderConnection.update({
      where: { id_organizationId: { id: r2Id, organizationId: orgId } },
      data: { rateLimitedUntil: new Date(now.getTime() + 60_000), status: "DEGRADED" },
    });

    // Under FAIL_FAST, refuse fallback onto minioSecondaryId
    await expect(
      storageService.initiateAndReserveUpload(
        actor,
        orgId,
        bucket.id,
        { key: "blocked-during-outage.bin", expectedBytes: 256 },
        now,
      ),
    ).rejects.toBeInstanceOf(PlacementError);

    // Switch failurePolicy to FALLBACK_TO_SECONDARY -> falls back to minioSecondaryId without migrating prior R2 object
    await policyService.updatePolicy(actor, orgId, groupPolicy.id, {
      failurePolicy: "FALLBACK_TO_SECONDARY",
    });

    const pickFallback = await storageService.initiateAndReserveUpload(
      actor,
      orgId,
      bucket.id,
      { key: "obj-minio-fallback.bin", expectedBytes: 256 },
      now,
    );
    expect(pickFallback.selectedConnection.id).toBe(minioSecondaryId);
    expect(pickFallback.selectedConnection.providerType).toBe("MINIO");
    expect(pickFallback.usedFallback).toBe(true);

    // Commit fallback object on MinIO
    await storageService.markUploadUploading(actor, orgId, bucket.id, pickFallback.upload.id);
    await storageService.markProviderStored(actor, orgId, bucket.id, pickFallback.upload.id, {
      remoteFileId: "minio-obj-key",
      remoteEtag: '"etag-minio-1"',
      actualBytes: 256,
    });
    await storageService.markCommitting(actor, orgId, bucket.id, pickFallback.upload.id);
    await storageService.commitUpload(
      actor,
      orgId,
      bucket.id,
      pickFallback.upload.id,
      {
        actualBytes: 256,
        etag: '"etag-minio-1"',
      },
      now,
    );

    // Switch bucket default policy to PINNED MINIO; prior R2 object's manifest still points to r2Id untouched!
    const pinnedMinioPolicy = await policyService.createPolicy(actor, orgId, {
      name: "Pinned MinIO",
      mode: "PINNED_PROVIDER",
      pinnedProviderConnectionId: minioSecondaryId,
    });
    await storageService.updateBucket(actor, orgId, bucket.id, {
      defaultStoragePolicyId: pinnedMinioPolicy.id,
    });

    const r2Manifest = await storageService.getObject(actor, orgId, bucket.id, "obj-r2.bin");
    expect(r2Manifest.segments).toHaveLength(1);
    expect(r2Manifest.segments![0]!.providerConnectionId).toBe(r2Id);
    expect(r2Manifest.segments![0]!.remoteFileId).toBe("r2-obj-key");
  });
});
