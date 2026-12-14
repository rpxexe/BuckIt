import { randomUUID } from "node:crypto";
import { SYSTEM_ROLES, closePgPool, createPgPool, createPrismaClient } from "@buckit/db";
import { ForbiddenError, type AuthenticatedActor } from "@buckit/identity";
import { describe, expect, it, afterAll, beforeAll } from "vitest";
import {
  BillingAdapterRegistry,
  PlanQuotaExceededError,
  PlanService,
  UsageMeteringService,
  classifyS3Operation,
  getUtcPeriodBounds,
  type BillingAdapter,
} from "./index.js";

const testDatabaseUrl = process.env["TEST_DATABASE_URL"];

describe("@buckit/metering unit foundations", () => {
  it("registers vendor-agnostic billing adapters without hardcoding a vendor SDK", async () => {
    const customEvents: Array<{ orgId: string; idempotencyKey: string; egressBytes: bigint }> = [];
    const customAdapter: BillingAdapter = {
      providerKey: "stripe-stub",
      displayName: "Stripe Stub (Test)",
      ensureCustomer(input) {
        return Promise.resolve({
          adapterKey: "stripe-stub",
          externalCustomerRef: `cus_test_${input.organizationSlug}`,
        });
      },
      syncSubscription(input) {
        return Promise.resolve({
          adapterKey: "stripe-stub",
          state: "ACTIVE",
          externalCustomerRef: input.externalCustomerRef ?? "cus_test",
          externalSubscriptionRef: `sub_test_${input.planSlug}`,
          currentPeriodStart: new Date("2026-12-01T00:00:00Z"),
          currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
        });
      },
      reportUsage(input) {
        customEvents.push({
          orgId: input.organizationId,
          idempotencyKey: input.idempotencyKey,
          egressBytes: input.egressBytes,
        });
        return Promise.resolve({
          adapterKey: "stripe-stub",
          accepted: true,
          externalRecordId: `evt_${input.idempotencyKey}`,
          recordedAt: new Date("2026-12-14T00:00:00Z"),
        });
      },
    };

    const registry = new BillingAdapterRegistry([customAdapter]);

    expect(registry.list().map((a) => a.providerKey)).toEqual(["none", "manual", "stripe-stub"]);

    const disabled = registry.get("none")!;
    const manual = registry.get("manual")!;
    const stub = registry.get("stripe-stub")!;

    await expect(
      disabled.syncSubscription({ organizationId: "org-1", planSlug: "free", planName: "Free" }),
    ).resolves.toMatchObject({ adapterKey: "none", state: "ACTIVE" });

    await expect(
      manual.reportUsage({
        organizationId: "org-1",
        logicalStoredBytes: 1024n,
        ingressBytes: 512n,
        egressBytes: 0n,
        requestCount: 1n,
        periodStart: new Date("2026-12-01T00:00:00Z"),
        periodEnd: new Date("2027-01-01T00:00:00Z"),
        idempotencyKey: "k1",
      }),
    ).resolves.toMatchObject({ accepted: true, externalRecordId: "manual-usage:k1" });

    const res = await stub.reportUsage({
      organizationId: "org-1",
      logicalStoredBytes: 0n,
      ingressBytes: 0n,
      egressBytes: 4096n,
      requestCount: 5n,
      periodStart: new Date("2026-12-01T00:00:00Z"),
      periodEnd: new Date("2027-01-01T00:00:00Z"),
      idempotencyKey: "egress-1",
    });
    expect(res).toMatchObject({ accepted: true, externalRecordId: "evt_egress-1" });
    expect(customEvents).toHaveLength(1);
  });

  it("computes UTC period bounds and classifies S3 operations cleanly", () => {
    const sample = new Date("2026-12-14T15:37:22.456Z");
    const h = getUtcPeriodBounds("HOURLY", sample);
    expect(h.periodStart.toISOString()).toBe("2026-12-14T15:00:00.000Z");
    expect(h.periodEnd.toISOString()).toBe("2026-12-14T16:00:00.000Z");

    const d = getUtcPeriodBounds("DAILY", sample);
    expect(d.periodStart.toISOString()).toBe("2026-12-14T00:00:00.000Z");
    expect(d.periodEnd.toISOString()).toBe("2026-12-15T00:00:00.000Z");

    const m = getUtcPeriodBounds("MONTHLY", sample);
    expect(m.periodStart.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(m.periodEnd.toISOString()).toBe("2027-01-01T00:00:00.000Z");

    expect(classifyS3Operation("GetObject")).toBe("READ");
    expect(classifyS3Operation("HeadObject")).toBe("READ");
    expect(classifyS3Operation("PutObject")).toBe("WRITE");
    expect(classifyS3Operation("CompleteMultipartUpload")).toBe("WRITE");
    expect(classifyS3Operation("ListObjectsV2")).toBe("LIST");
    expect(classifyS3Operation("DeleteObject")).toBe("DELETE");
    expect(classifyS3Operation("UnknownOp")).toBe("OTHER");
  });

  it("maps PlanQuotaExceededError HTTP statuses properly", () => {
    const storageErr = new PlanQuotaExceededError({
      resourceType: "STORAGE_BYTES",
      limit: 100n,
      current: 80n,
      requested: 30n,
    });
    expect(storageErr.httpStatus).toBe(507);
    expect(storageErr.code).toBe("PLAN_QUOTA_EXCEEDED");

    const reqErr = new PlanQuotaExceededError({
      resourceType: "MONTHLY_REQUESTS",
      limit: 10n,
      current: 10n,
      requested: 1n,
    });
    expect(reqErr.httpStatus).toBe(403);
  });
});

describe.skipIf(!testDatabaseUrl)(
  "@buckit/metering PostgreSQL integration & reconciliation",
  () => {
    const pool = createPgPool({ connectionString: testDatabaseUrl ?? "", max: 5 });
    const prisma = createPrismaClient(pool);
    const billingRegistry = new BillingAdapterRegistry();
    const planService = new PlanService({ prisma, billingRegistry });
    const metering = new UsageMeteringService({ prisma, planService });

    let platformAdminActor: AuthenticatedActor;
    let orgOwnerActor: AuthenticatedActor;
    let orgId = "";
    let projectId = "";
    let bucketId = "";
    let driveConnId = "";
    let r2ConnId = "";
    let ownerUserId = "";
    let adminUserId = "";
    const runSuffix = randomUUID().slice(0, 8);

    beforeAll(async () => {
      for (const r of SYSTEM_ROLES) {
        await prisma.role.upsert({
          where: { key: r.key },
          update: {
            name: r.name,
            description: r.description,
            permissions: [...r.permissions],
            rank: r.rank,
          },
          create: {
            key: r.key,
            name: r.name,
            description: r.description,
            permissions: [...r.permissions],
            rank: r.rank,
            isSystem: true,
          },
        });
      }

      const adminUser = await prisma.user.create({
        data: {
          email: `platform-admin-${runSuffix}@buckit.test`,
          name: "Platform Admin",
          emailVerified: true,
          isPlatformAdmin: true,
          status: "ACTIVE",
        },
      });
      adminUserId = adminUser.id;
      platformAdminActor = {
        userId: adminUser.id,
        email: adminUser.email,
        name: adminUser.name,
        sessionId: `sess-${randomUUID()}`,
      };

      const ownerUser = await prisma.user.create({
        data: {
          email: `org-owner-${runSuffix}@buckit.test`,
          name: "Org Owner",
          emailVerified: true,
          isPlatformAdmin: false,
          status: "ACTIVE",
        },
      });
      ownerUserId = ownerUser.id;
      orgOwnerActor = {
        userId: ownerUser.id,
        email: ownerUser.email,
        name: ownerUser.name,
        sessionId: `sess-${randomUUID()}`,
      };

      const org = await prisma.organization.create({
        data: {
          name: `Metering Test Org ${runSuffix}`,
          slug: `metering-test-${runSuffix}`,
        },
      });
      orgId = org.id;

      const ownerRole = await prisma.role.findUniqueOrThrow({ where: { key: "OWNER" } });
      await prisma.membership.create({
        data: {
          organizationId: org.id,
          userId: ownerUser.id,
          roleId: ownerRole.id,
          status: "ACTIVE",
        },
      });

      const project = await prisma.project.create({
        data: {
          organizationId: org.id,
          name: "Default Project",
          slug: `default-${runSuffix}`,
          createdById: ownerUser.id,
        },
      });
      projectId = project.id;

      const bucket = await prisma.bucket.create({
        data: {
          organizationId: org.id,
          projectId: project.id,
          name: `meter-bucket-${runSuffix}`,
          createdById: ownerUser.id,
        },
      });
      bucketId = bucket.id;

      const driveConn = await prisma.storageProviderConnection.create({
        data: {
          organizationId: org.id,
          name: `Drive Pool ${runSuffix}`,
          providerType: "GOOGLE_DRIVE",
          status: "CONNECTED",
          quotaConfidence: "HIGH",
          quotaTotalBytes: 100_000n,
          quotaUsedBytes: 0n,
          quotaAvailableBytes: 100_000n,
          reservedBytes: 0n,
          publicConfig: { accountEmail: `drive-${runSuffix}@gmail.com` },
          encryptionKeyId: "k1",
        },
      });
      driveConnId = driveConn.id;

      const r2Conn = await prisma.storageProviderConnection.create({
        data: {
          organizationId: org.id,
          name: `R2 Pool ${runSuffix}`,
          providerType: "CLOUDFLARE_R2",
          status: "CONNECTED",
          quotaConfidence: "UNKNOWN",
          publicConfig: {
            endpointUrl: "https://example.r2.cloudflarestorage.com",
            region: "auto",
            bucketName: "r2-test",
          },
          encryptionKeyId: "k1",
        },
      });
      r2ConnId = r2Conn.id;
    });

    afterAll(async () => {
      if (orgId) {
        await prisma.organization.deleteMany({ where: { id: orgId } });
      }
      await prisma.plan.deleteMany({ where: { slug: { startsWith: `test-plan-${runSuffix}` } } });
      await prisma.user.deleteMany({
        where: { id: { in: [ownerUserId, adminUserId].filter(Boolean) } },
      });
      await prisma.$disconnect();
      await closePgPool(pool);
    });

    it("enforces admin plan CRUD, overrides, quota reservations, idempotent rollups, and reconciliation", async () => {
      // 1. Non-platform-admin rejected on admin plan creation
      await expect(
        planService.createPlanAdmin(orgOwnerActor, {
          slug: `test-plan-${runSuffix}-unauth`,
          name: "Blocked",
        }),
      ).rejects.toBeInstanceOf(ForbiddenError);

      // 2. Platform admin creates tight starter & private custom plans
      const starterPlan = await planService.createPlanAdmin(platformAdminActor, {
        slug: `test-plan-${runSuffix}-starter`,
        name: "Starter Test",
        isPublic: true,
        maxStorageBytes: "1000",
        maxMonthlyIngressBytes: "2000",
        maxMonthlyEgressBytes: "1500",
        maxMonthlyRequests: "20",
        maxBuckets: 2,
        maxProviderConnections: 2,
        maxAccessKeys: 2,
        hardQuotaEnforcement: true,
      });

      const enterprisePlan = await planService.createPlanAdmin(platformAdminActor, {
        slug: `test-plan-${runSuffix}-ent`,
        name: "Enterprise Test",
        isPublic: false,
        maxStorageBytes: "5000",
        maxBuckets: 10,
        hardQuotaEnforcement: true,
      });

      // Org self-service cannot pick non-public enterprise plan
      await expect(
        planService.selectOrganizationPlan(orgOwnerActor, orgId, { planId: enterprisePlan.id }),
      ).rejects.toBeTruthy();

      // Org owner selects starter plan -> uses default "none" billing adapter cleanly
      const selected = await planService.selectOrganizationPlan(orgOwnerActor, orgId, {
        planId: starterPlan.id,
      });
      expect(selected.planSlug).toBe(starterPlan.slug);
      expect(selected.maxStorageBytes).toBe("1000");

      // 3. Enforce upload reservation BEFORE accepting data
      await expect(
        prisma.$transaction((tx) =>
          metering.enforceAndReserveUploadQuotaInTx(tx, {
            organizationId: orgId,
            requiredBytes: 1001n,
          }),
        ),
      ).rejects.toMatchObject({ code: "PLAN_QUOTA_EXCEEDED", resourceType: "STORAGE_BYTES" });

      // Reserve 600 bytes concurrently check: first succeeds, second (500 bytes) fails because 600 + 500 > 1000!
      const results = await Promise.allSettled([
        prisma.$transaction((tx) =>
          metering.enforceAndReserveUploadQuotaInTx(tx, {
            organizationId: orgId,
            requiredBytes: 600n,
          }),
        ),
        prisma.$transaction((tx) =>
          metering.enforceAndReserveUploadQuotaInTx(tx, {
            organizationId: orgId,
            requiredBytes: 500n,
          }),
        ),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      // Release whichever reserved in previous step to reset clean state
      const afterRaceState = await prisma.organizationUsageState.findUniqueOrThrow({
        where: { organizationId: orgId },
      });
      await prisma.$transaction((tx) =>
        metering.adjustReservationBytesInTx(tx, orgId, -afterRaceState.reservedBytes),
      );

      // 4. Create real manifest records + upload events across Drive (350B) + R2 (250B) = 600B logical object
      const t1 = new Date("2026-12-14T10:15:00Z");
      const uploadOp1 = await prisma.uploadOperation.create({
        data: {
          organizationId: orgId,
          bucketId,
          key: "multi-seg.bin",
          expectedBytes: 600n,
          actualBytes: 600n,
          status: "COMPLETED",
        },
      });

      await prisma.$transaction(async (tx) => {
        await metering.enforceAndReserveUploadQuotaInTx(tx, {
          organizationId: orgId,
          requiredBytes: 600n,
          now: t1,
        });

        const obj1 = await tx.storageObject.create({
          data: {
            organizationId: orgId,
            bucketId,
            key: "multi-seg.bin",
            currentVersion: 1n,
            sizeBytes: 600n,
            status: "ACTIVE",
            latestUploadOperationId: uploadOp1.id,
          },
        });

        await tx.objectSegment.createMany({
          data: [
            {
              organizationId: orgId,
              bucketId,
              objectId: obj1.id,
              uploadOperationId: uploadOp1.id,
              providerConnectionId: driveConnId,
              segmentIndex: 0,
              byteOffset: 0n,
              sizeBytes: 350n,
              version: 1n,
              isCurrent: true,
              status: "COMMITTED",
            },
            {
              organizationId: orgId,
              bucketId,
              objectId: obj1.id,
              uploadOperationId: uploadOp1.id,
              providerConnectionId: r2ConnId,
              segmentIndex: 1,
              byteOffset: 350n,
              sizeBytes: 250n,
              version: 1n,
              isCurrent: true,
              status: "COMMITTED",
            },
          ],
        });

        await metering.commitStorageUploadInTx(tx, {
          organizationId: orgId,
          bucketId,
          uploadOperationId: uploadOp1.id,
          operation: "PutObject",
          actualBytes: 600n,
          replacedObjectBytes: 0n,
          reservedBytesToRelease: 600n,
          committedSegments: [
            { providerConnectionId: driveConnId, providerType: "GOOGLE_DRIVE", sizeBytes: 350n },
            { providerConnectionId: r2ConnId, providerType: "CLOUDFLARE_R2", sizeBytes: 250n },
          ],
          occurredAt: t1,
        });
      });

      // Record idempotent duplicate request + egress events -> duplicate idempotencyKey must be ignored!
      const egressInputs = [
        {
          organizationId: orgId,
          bucketId,
          eventType: "REQUEST" as const,
          requestClass: "WRITE" as const,
          operation: "PutObject",
          quantity: 1n,
          idempotencyKey: `req-dup-${runSuffix}`,
          occurredAt: t1,
        },
        {
          organizationId: orgId,
          bucketId,
          eventType: "EGRESS_BYTES" as const,
          operation: "GetObject",
          quantity: 120n,
          idempotencyKey: `egress-dup-${runSuffix}`,
          occurredAt: t1,
        },
        {
          organizationId: orgId,
          bucketId,
          providerConnectionId: driveConnId,
          providerType: "GOOGLE_DRIVE" as const,
          eventType: "PROVIDER_EGRESS_BYTES" as const,
          operation: "GetObject",
          quantity: 120n,
          idempotencyKey: `pegress-dup-${runSuffix}`,
          occurredAt: t1,
        },
      ];
      expect(await metering.recordEvents(egressInputs)).toBe(3);
      expect(await metering.recordEvents(egressInputs)).toBe(0); // Idempotent replay!

      // 5. Aggregate events twice -> marker guarantees zero double-counting!
      const agg1 = await metering.aggregatePendingEvents({ organizationId: orgId });
      expect(agg1.processedEvents).toBeGreaterThanOrEqual(8);
      const agg2 = await metering.aggregatePendingEvents({ organizationId: orgId });
      expect(agg2.processedEvents).toBe(0);

      // Verify reconciliation matches manifest === events === aggregates === state!
      const report1 = await metering.reconcileOrganization(orgOwnerActor, orgId, {
        granularity: "DAILY",
        autoRepair: false,
      });
      expect(report1.healthy).toBe(true);
      expect(report1.manifestLogicalStoredBytes).toBe("600");
      expect(report1.eventsLogicalStoredBytes).toBe("600");
      expect(report1.aggregateLogicalStoredBytes).toBe("600");
      expect(report1.stateLogicalStoredBytes).toBe("600");
      expect(report1.providerComparisons).toHaveLength(2);
      expect(report1.providerComparisons).toEqual(
        expect.arrayContaining([
          {
            providerConnectionId: driveConnId,
            providerType: "GOOGLE_DRIVE",
            manifestStoredBytes: "350",
            eventsStoredBytes: "350",
            aggregateStoredBytes: "350",
          },
          {
            providerConnectionId: r2ConnId,
            providerType: "CLOUDFLARE_R2",
            manifestStoredBytes: "250",
            eventsStoredBytes: "250",
            aggregateStoredBytes: "250",
          },
        ]),
      );

      // 6. Induce artificial drift on OrganizationUsageState -> reconcile detects drift and repairs!
      await prisma.organizationUsageState.update({
        where: { organizationId: orgId },
        data: { logicalStoredBytes: 999n, reservedBytes: 50n },
      });
      const driftReport = await metering.reconcileOrganization(orgOwnerActor, orgId, {
        granularity: "MONTHLY",
        autoRepair: false,
      });
      expect(driftReport.healthy).toBe(false);
      expect(driftReport.drifts.length).toBeGreaterThanOrEqual(2);

      const repairedReport = await metering.reconcileOrganization(orgOwnerActor, orgId, {
        granularity: "MONTHLY",
        autoRepair: true,
      });
      expect(repairedReport.repaired).toBe(true);
      expect(repairedReport.healthy).toBe(true);
      expect(repairedReport.stateLogicalStoredBytes).toBe("600");
      expect(repairedReport.stateReservedBytes).toBe("0");

      // 7. Admin overrides + manual billing adapter + soft quota mode
      const overridden = await planService.assignOrganizationPlanAdmin(platformAdminActor, orgId, {
        planId: enterprisePlan.id,
        billingAdapterKey: "manual",
        customMaxStorageBytes: "550",
        customHardQuotaEnforcement: false,
      });
      expect(overridden.billingAdapterKey).toBe("manual");
      expect(overridden.hardQuotaEnforcement).toBe(false);
      const savedAssignment = await prisma.organizationPlanAssignment.findUniqueOrThrow({
        where: { organizationId: orgId },
      });
      expect(savedAssignment.externalCustomerRef).toContain("manual-acct-");

      // With hardQuotaEnforcement = false, reservation succeeds even when 600 + 200 > 550!
      await expect(
        prisma.$transaction((tx) =>
          metering.enforceAndReserveUploadQuotaInTx(tx, {
            organizationId: orgId,
            requiredBytes: 200n,
            now: t1,
          }),
        ),
      ).resolves.toBeUndefined();

      // Summary shows active reservation + projectId counts
      const summary = await metering.getOrganizationUsageSummary(orgOwnerActor, orgId, t1);
      expect(summary.usageState.reservedBytes).toBe("200");
      expect(summary.usageState.monthEgressBytes).toBe("120");
      expect(summary.counts.buckets).toBe(1);
      expect(summary.counts.providerConnections).toBe(2);

      // Clean unused local var reference check
      expect(projectId).toBeTruthy();
    });
  },
);
