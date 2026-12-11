import type { Organization, OrganizationStatus, RoleKey } from "@buckit/db";
import type { DbClient } from "./prisma.js";

export interface OrganizationWithRole {
  organization: Organization;
  roleKey: RoleKey;
  membershipStatus: "ACTIVE" | "INVITED" | "SUSPENDED";
}

export class OrganizationRepository {
  async create(
    db: DbClient,
    data: { name: string; slug: string; status?: OrganizationStatus },
  ): Promise<Organization> {
    return db.organization.create({
      data: {
        name: data.name,
        slug: data.slug,
        status: data.status ?? "ACTIVE",
      },
    });
  }

  async findById(db: DbClient, organizationId: string): Promise<Organization | null> {
    return db.organization.findUnique({
      where: { id: organizationId },
    });
  }

  async findBySlug(db: DbClient, slug: string): Promise<Organization | null> {
    return db.organization.findUnique({
      where: { slug },
    });
  }

  async listForUser(db: DbClient, userId: string): Promise<OrganizationWithRole[]> {
    const memberships = await db.membership.findMany({
      where: {
        userId,
        status: "ACTIVE",
        organization: { status: "ACTIVE" },
      },
      include: {
        organization: true,
        role: true,
      },
      orderBy: {
        organization: { createdAt: "asc" },
      },
    });

    return memberships.map((membership) => ({
      organization: membership.organization,
      roleKey: membership.role.key,
      membershipStatus: membership.status,
    }));
  }

  async updateById(
    db: DbClient,
    organizationId: string,
    data: { name?: string | undefined },
  ): Promise<Organization> {
    return db.organization.update({
      where: { id: organizationId },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
      },
    });
  }
}
