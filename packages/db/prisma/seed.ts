import { hashPassword } from "better-auth/crypto";
import {
  SYSTEM_ROLES,
  closePgPool,
  createPgPool,
  createPrismaClient,
  type RoleKey,
} from "../src/index.js";

const DEV_PASSWORD = process.env["SEED_DEV_PASSWORD"] ?? "BuckItDev!1234";

async function seed(): Promise<void> {
  const databaseUrl =
    process.env["DATABASE_URL"] ?? "postgresql://buckit:buckit_dev_password@localhost:5433/buckit";

  const pool = createPgPool({ connectionString: databaseUrl, max: 5 });
  const prisma = createPrismaClient(pool);

  try {
    // 1. Seed system roles idempotently
    const roleIds = {} as Record<RoleKey, string>;
    for (const roleDef of SYSTEM_ROLES) {
      const role = await prisma.role.upsert({
        where: { key: roleDef.key },
        update: {
          name: roleDef.name,
          description: roleDef.description,
          rank: roleDef.rank,
          permissions: [...roleDef.permissions],
          isSystem: true,
        },
        create: {
          key: roleDef.key,
          name: roleDef.name,
          description: roleDef.description,
          rank: roleDef.rank,
          permissions: [...roleDef.permissions],
          isSystem: true,
        },
      });
      roleIds[roleDef.key] = role.id;
    }

    // 2. Seed local dev organizations
    const acmeOrg = await prisma.organization.upsert({
      where: { slug: "acme-storage" },
      update: { name: "Acme Storage", status: "ACTIVE" },
      create: { name: "Acme Storage", slug: "acme-storage", status: "ACTIVE" },
    });

    const globexOrg = await prisma.organization.upsert({
      where: { slug: "globex-media" },
      update: { name: "Globex Media", status: "ACTIVE" },
      create: { name: "Globex Media", slug: "globex-media", status: "ACTIVE" },
    });

    // 3. Seed local dev users + credential accounts + memberships
    const passwordHash = await hashPassword(DEV_PASSWORD);

    const seedUsers: Array<{
      email: string;
      name: string;
      orgId: string;
      roleKey: RoleKey;
      isPlatformAdmin?: boolean;
    }> = [
      {
        email: "owner@acme.buckit.local",
        name: "Acme Owner",
        orgId: acmeOrg.id,
        roleKey: "OWNER",
        isPlatformAdmin: true,
      },
      {
        email: "admin@acme.buckit.local",
        name: "Acme Admin",
        orgId: acmeOrg.id,
        roleKey: "ADMIN",
      },
      {
        email: "member@acme.buckit.local",
        name: "Acme Member",
        orgId: acmeOrg.id,
        roleKey: "MEMBER",
      },
      {
        email: "readonly@acme.buckit.local",
        name: "Acme Readonly",
        orgId: acmeOrg.id,
        roleKey: "READONLY",
      },
      {
        email: "owner@globex.buckit.local",
        name: "Globex Owner",
        orgId: globexOrg.id,
        roleKey: "OWNER",
      },
    ];

    const userIdsByEmail = new Map<string, string>();
    for (const item of seedUsers) {
      const user = await prisma.user.upsert({
        where: { email: item.email },
        update: {
          name: item.name,
          emailVerified: true,
          status: "ACTIVE",
          ...(item.isPlatformAdmin ? { isPlatformAdmin: true } : {}),
        },
        create: {
          email: item.email,
          name: item.name,
          emailVerified: true,
          status: "ACTIVE",
          isPlatformAdmin: item.isPlatformAdmin ?? false,
        },
      });
      userIdsByEmail.set(item.email, user.id);

      await prisma.account.upsert({
        where: {
          providerId_accountId: {
            providerId: "credential",
            accountId: user.id,
          },
        },
        update: { password: passwordHash, userId: user.id },
        create: {
          providerId: "credential",
          accountId: user.id,
          userId: user.id,
          password: passwordHash,
        },
      });

      await prisma.membership.upsert({
        where: {
          organizationId_userId: {
            organizationId: item.orgId,
            userId: user.id,
          },
        },
        update: {
          roleId: roleIds[item.roleKey],
          status: "ACTIVE",
        },
        create: {
          organizationId: item.orgId,
          userId: user.id,
          roleId: roleIds[item.roleKey],
          status: "ACTIVE",
        },
      });
    }

    // 4. Seed sample tenant-scoped projects
    const acmeOwnerId = userIdsByEmail.get("owner@acme.buckit.local") ?? null;
    const globexOwnerId = userIdsByEmail.get("owner@globex.buckit.local") ?? null;

    await prisma.project.upsert({
      where: {
        organizationId_slug: { organizationId: acmeOrg.id, slug: "core-assets" },
      },
      update: { name: "Core Assets", status: "ACTIVE" },
      create: {
        organizationId: acmeOrg.id,
        name: "Core Assets",
        slug: "core-assets",
        description: "Primary production assets project for Acme Storage",
        status: "ACTIVE",
        createdById: acmeOwnerId,
      },
    });

    await prisma.project.upsert({
      where: {
        organizationId_slug: { organizationId: acmeOrg.id, slug: "analytics-logs" },
      },
      update: { name: "Analytics Logs", status: "ACTIVE" },
      create: {
        organizationId: acmeOrg.id,
        name: "Analytics Logs",
        slug: "analytics-logs",
        description: "Event log archive project for Acme Storage",
        status: "ACTIVE",
        createdById: acmeOwnerId,
      },
    });

    await prisma.project.upsert({
      where: {
        organizationId_slug: { organizationId: globexOrg.id, slug: "cdn-origins" },
      },
      update: { name: "CDN Origins", status: "ACTIVE" },
      create: {
        organizationId: globexOrg.id,
        name: "CDN Origins",
        slug: "cdn-origins",
        description: "Media origin project for Globex Media",
        status: "ACTIVE",
        createdById: globexOwnerId,
      },
    });

    // 5. Seed default SaaS plans & assign defaults to seeded organizations
    const freePlan = await prisma.plan.upsert({
      where: { slug: "free" },
      update: { name: "Free", isActive: true, isDefault: true, isPublic: true },
      create: {
        slug: "free",
        name: "Free",
        description: "Starter tier for personal pools and small testing buckets.",
        isActive: true,
        isDefault: true,
        isPublic: true,
        maxStorageBytes: 5n * 1024n * 1024n * 1024n, // 5 GiB
        maxMonthlyIngressBytes: 25n * 1024n * 1024n * 1024n,
        maxMonthlyEgressBytes: 50n * 1024n * 1024n * 1024n,
        maxMonthlyRequests: 100_000n,
        maxBuckets: 5,
        maxProviderConnections: 5,
        maxAccessKeys: 5,
        hardQuotaEnforcement: true,
      },
    });

    await prisma.plan.upsert({
      where: { slug: "pro" },
      update: { name: "Pro", isActive: true, isPublic: true },
      create: {
        slug: "pro",
        name: "Pro",
        description:
          "Production multi-cloud pools, preferred fallback groups, and expanded quotas.",
        isActive: true,
        isDefault: false,
        isPublic: true,
        maxStorageBytes: 500n * 1024n * 1024n * 1024n, // 500 GiB
        maxMonthlyIngressBytes: 2n * 1024n * 1024n * 1024n * 1024n,
        maxMonthlyEgressBytes: 5n * 1024n * 1024n * 1024n * 1024n,
        maxMonthlyRequests: 10_000_000n,
        maxBuckets: 100,
        maxProviderConnections: 50,
        maxAccessKeys: 50,
        hardQuotaEnforcement: true,
      },
    });

    await prisma.plan.upsert({
      where: { slug: "enterprise" },
      update: { name: "Enterprise", isActive: true, isPublic: false },
      create: {
        slug: "enterprise",
        name: "Enterprise",
        description: "Custom unmetered enterprise capacity with dedicated provider policies.",
        isActive: true,
        isDefault: false,
        isPublic: false,
        maxStorageBytes: null,
        maxMonthlyIngressBytes: null,
        maxMonthlyEgressBytes: null,
        maxMonthlyRequests: null,
        maxBuckets: null,
        maxProviderConnections: null,
        maxAccessKeys: null,
        hardQuotaEnforcement: false,
      },
    });

    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);

    for (const org of [acmeOrg, globexOrg]) {
      await prisma.organizationPlanAssignment.upsert({
        where: { organizationId: org.id },
        update: {},
        create: {
          organizationId: org.id,
          planId: freePlan.id,
          billingAdapterKey: "none",
          billingState: "ACTIVE",
        },
      });
      await prisma.organizationUsageState.upsert({
        where: { organizationId: org.id },
        update: {},
        create: {
          organizationId: org.id,
          monthPeriodStart: monthStart,
        },
      });
    }

    // 6. Record seed audit marker once per org if empty
    const existingSeedAudit = await prisma.auditEvent.findFirst({
      where: { organizationId: acmeOrg.id, action: "organization.seeded" },
    });
    if (!existingSeedAudit) {
      await prisma.auditEvent.createMany({
        data: [
          {
            organizationId: acmeOrg.id,
            actorUserId: acmeOwnerId,
            action: "organization.seeded",
            targetType: "organization",
            targetId: acmeOrg.id,
            metadata: { slug: acmeOrg.slug },
          },
          {
            organizationId: globexOrg.id,
            actorUserId: globexOwnerId,
            action: "organization.seeded",
            targetType: "organization",
            targetId: globexOrg.id,
            metadata: { slug: globexOrg.slug },
          },
        ],
      });
    }
  } finally {
    await prisma.$disconnect();
    await closePgPool(pool);
  }
}

void seed().catch((error: unknown) => {
  process.stderr.write(`Seed failed: ${String(error)}\n`);
  process.exit(1);
});
