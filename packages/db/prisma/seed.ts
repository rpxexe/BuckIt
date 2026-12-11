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
    }> = [
      {
        email: "owner@acme.buckit.local",
        name: "Acme Owner",
        orgId: acmeOrg.id,
        roleKey: "OWNER",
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
        update: { name: item.name, emailVerified: true, status: "ACTIVE" },
        create: {
          email: item.email,
          name: item.name,
          emailVerified: true,
          status: "ACTIVE",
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

    // 5. Record seed audit marker once per org if empty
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
