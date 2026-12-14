import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BucketLifecycleService } from "./lifecycle-service.js";
import { ObjectDataPlaneService } from "./object-data-plane-service.js";
import { StoragePolicyService } from "./placement-service.js";
import { createS3Connection, createStorageMockDb, createTestActor } from "./test-helpers.js";

describe("BucketLifecycleService", () => {
  it("evaluates Expiration, NoncurrentVersionExpiration, ExpiredObjectDeleteMarker, and AbortIncompleteMultipartUpload", async () => {
    const orgId = randomUUID();
    const projectId = randomUUID();
    const userId = randomUUID();
    const conn = createS3Connection({
      id: randomUUID(),
      organizationId: orgId,
      name: "lifecycle-s3",
    });

    let currentNow = new Date("2026-12-01T00:00:00Z");
    const { prisma, state } = createStorageMockDb({
      orgs: [{ id: orgId, name: "Acme", slug: "acme", status: "ACTIVE", createdAt: currentNow, updatedAt: currentNow }],
      projects: [
        {
          id: projectId,
          organizationId: orgId,
          name: "Core",
          slug: "core",
          description: null,
          status: "ACTIVE",
          createdById: userId,
          createdAt: currentNow,
          updatedAt: currentNow,
        },
      ],
      memberships: [
        {
          id: randomUUID(),
          organizationId: orgId,
          userId,
          roleId: "role-OWNER",
          status: "ACTIVE",
          createdAt: currentNow,
          updatedAt: currentNow,
        },
      ],
      connections: [conn],
      nowFn: () => currentNow,
    });

    const actor = createTestActor(userId);
    const policyService = new StoragePolicyService({ prisma });
    const policy = await policyService.createPolicy(actor, orgId, {
      name: "pinned-s3",
      mode: "PINNED_PROVIDER",
      pinnedProviderConnectionId: conn.id,
      isDefault: true,
    });
    const dataPlane = new ObjectDataPlaneService({ prisma, policyService });
    const lifecycleService = new BucketLifecycleService({ prisma, dataPlane });

    const bucket = await prisma.bucket.create({
      data: {
        organizationId: orgId,
        projectId,
        name: "lifecycle-bkt",
        defaultStoragePolicyId: policy.id,
        status: "ACTIVE",
        versioningStatus: "ENABLED",
        lifecycleRules: [
          {
            id: "expire-tmp",
            status: "Enabled",
            filter: { prefix: "tmp/", tags: [{ key: "ttl", value: "short" }] },
            expiration: { days: 5 },
          },
          {
            id: "prune-old-versions",
            status: "Enabled",
            filter: { prefix: "docs/" },
            noncurrentVersionExpiration: { noncurrentDays: 7, newerNoncurrentVersions: 1 },
          },
          {
            id: "clean-markers",
            status: "Enabled",
            filter: { prefix: "markers/" },
            expiration: { expiredObjectDeleteMarker: true },
          },
          {
            id: "abort-stale-mp",
            status: "Enabled",
            filter: { prefix: "uploads/" },
            abortIncompleteMultipartUpload: { daysAfterInitiation: 2 },
          },
        ],
      },
    });

    // Helper to commit a small streaming upload
    const putObj = async (key: string, tags: Record<string, string>) => {
      const init = await dataPlane.initiateStreamingUpload(
        {
          organizationId: orgId,
          bucketId: bucket.id,
          key,
          initialReserveBytes: 100n,
          expectedBytes: 100n,
          contentType: "text/plain",
          metadata: {},
          accessKeyId: "BKIA_TEST",
        },
        currentNow,
      );
      await dataPlane.recordVerifiedSegmentUpload({
        organizationId: orgId,
        uploadOperationId: init.upload.id,
        segmentId: init.segment.id,
        reservationId: init.reservation.id,
        providerConnectionId: conn.id,
        actualBytes: 100n,
        remoteObjectKey: `remote/${init.upload.id}`,
        remoteEtag: "e1",
        checksumSha256: "a".repeat(64),
      });
      return dataPlane.verifyAndCommitStreamingUpload(
        {
          organizationId: orgId,
          bucketId: bucket.id,
          uploadOperationId: init.upload.id,
          actualTotalBytes: 100n,
          etag: "e1",
          checksumSha256: "a".repeat(64),
          tags,
          accessKeyId: "BKIA_TEST",
        },
        currentNow,
      );
    };

    // 1. Tag-filtered expiration
    await putObj("tmp/expire-me.txt", { ttl: "short" });
    await putObj("tmp/keep-me.txt", { ttl: "long" });

    // 2. Three versions of docs/readme.md (v1, v2, v3)
    await putObj("docs/readme.md", {});
    currentNow = new Date("2026-12-02T00:00:00Z");
    await putObj("docs/readme.md", {});
    currentNow = new Date("2026-12-03T00:00:00Z");
    await putObj("docs/readme.md", {});

    // 3. Standalone delete marker under markers/
    await dataPlane.deleteObjectWithManifest(
      {
        organizationId: orgId,
        bucketId: bucket.id,
        key: "markers/orphan.txt",
        accessKeyId: "BKIA_TEST",
      },
      currentNow,
    );

    // 4. Incomplete multipart upload initiated on Dec 1
    currentNow = new Date("2026-12-01T00:00:00Z");
    await dataPlane.initiateMultipartUpload({
      organizationId: orgId,
      bucketId: bucket.id,
      key: "uploads/stale.bin",
      contentType: "application/octet-stream",
      metadata: {},
      accessKeyId: "BKIA_TEST",
    });
    // Manually stamp createdAt to Dec 1
    for (const up of state.uploads.values()) {
      if (up.key === "uploads/stale.bin") {
        up.createdAt = new Date("2026-12-01T00:00:00Z");
      }
    }

    // Evaluate on Dec 12 (11 days later)
    const evalTime = new Date("2026-12-12T00:00:00Z");
    const summary = await lifecycleService.evaluateBucketLifecycle({
      organizationId: orgId,
      bucketId: bucket.id,
      now: evalTime,
    });

    expect(summary.expiredCurrentCount).toBe(1); // tmp/expire-me.txt (delete marker inserted)
    expect(summary.expiredNoncurrentCount).toBe(1); // v1 expired; v2 kept by newerNoncurrentVersions=1; v3 is latest
    expect(summary.expiredDeleteMarkersCount).toBe(1); // markers/orphan.txt cleaned
    expect(summary.abortedMultipartCount).toBe(1); // uploads/stale.bin aborted

    const keepManifest = await dataPlane.getObjectManifestForRead(
      orgId,
      bucket.id,
      "tmp/keep-me.txt",
    );
    expect(keepManifest).not.toBeNull();

    const docVersions = await dataPlane.listObjectVersions({
      organizationId: orgId,
      bucketId: bucket.id,
      prefix: "docs/",
    });
    expect(docVersions).toHaveLength(2);
  });
});
