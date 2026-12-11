import type { Membership, Organization, Role, RoleKey, User } from "@buckit/db";
import type { DbClient } from "./prisma.js";

export interface MembershipWithDetails extends Membership {
  role: Role;
  user: Pick<User, "id" | "name" | "email" | "status">;
}

export interface ActiveMembershipContext extends Membership {
  role: Role;
  organization: Organization;
}

export class MembershipRepository {
  async findRoleByKey(db: DbClient, roleKey: RoleKey): Promise<Role | null> {
    return db.role.findUnique({
      where: { key: roleKey },
    });
  }

  async findUserByEmail(db: DbClient, email: string): Promise<User | null> {
    return db.user.findUnique({
      where: { email },
    });
  }

  async findActiveMembership(
    db: DbClient,
    organizationId: string,
    userId: string,
  ): Promise<ActiveMembershipContext | null> {
    return db.membership.findFirst({
      where: {
        organizationId,
        userId,
        status: "ACTIVE",
        organization: { status: "ACTIVE" },
      },
      include: {
        role: true,
        organization: true,
      },
    });
  }

  async findByOrgAndUser(
    db: DbClient,
    organizationId: string,
    userId: string,
  ): Promise<MembershipWithDetails | null> {
    return db.membership.findUnique({
      where: {
        organizationId_userId: { organizationId, userId },
      },
      include: {
        role: true,
        user: {
          select: { id: true, name: true, email: true, status: true },
        },
      },
    });
  }

  async listByOrganization(db: DbClient, organizationId: string): Promise<MembershipWithDetails[]> {
    return db.membership.findMany({
      where: { organizationId },
      include: {
        role: true,
        user: {
          select: { id: true, name: true, email: true, status: true },
        },
      },
      orderBy: [{ role: { rank: "desc" } }, { createdAt: "asc" }],
    });
  }

  async countActiveOwners(db: DbClient, organizationId: string): Promise<number> {
    return db.membership.count({
      where: {
        organizationId,
        status: "ACTIVE",
        role: { key: "OWNER" },
      },
    });
  }

  async create(
    db: DbClient,
    data: { organizationId: string; userId: string; roleId: string },
  ): Promise<MembershipWithDetails> {
    return db.membership.create({
      data: {
        organizationId: data.organizationId,
        userId: data.userId,
        roleId: data.roleId,
        status: "ACTIVE",
      },
      include: {
        role: true,
        user: {
          select: { id: true, name: true, email: true, status: true },
        },
      },
    });
  }

  async updateRole(
    db: DbClient,
    organizationId: string,
    userId: string,
    roleId: string,
  ): Promise<MembershipWithDetails> {
    return db.membership.update({
      where: {
        organizationId_userId: { organizationId, userId },
      },
      data: { roleId },
      include: {
        role: true,
        user: {
          select: { id: true, name: true, email: true, status: true },
        },
      },
    });
  }

  async deleteByOrgAndUser(
    db: DbClient,
    organizationId: string,
    userId: string,
  ): Promise<Membership> {
    return db.membership.delete({
      where: {
        organizationId_userId: { organizationId, userId },
      },
    });
  }
}
