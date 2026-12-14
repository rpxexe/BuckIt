import { randomUUID } from "node:crypto";
import {
  Prisma,
  SYSTEM_ROLES,
  type AuditEvent,
  type BuckItPrismaClient,
  type Membership,
  type Organization,
  type Project,
  type Role,
  type RoleKey,
  type Session,
  type User,
} from "@buckit/db";
import { describe, expect, it } from "vitest";
import { ConflictError, ForbiddenError, NotFoundError } from "./errors.js";
import type { AuthenticatedActor } from "./services/actor.js";
import { MembershipService } from "./services/membership-service.js";
import { OrganizationService } from "./services/organization-service.js";
import { ProjectService } from "./services/project-service.js";
import { AuditService, SessionService } from "./services/session-service.js";

function makePrismaError(code: string): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError("Mock constraint error", {
    code,
    clientVersion: "7.10.1",
  });
}

function createInMemoryPrismaHarness() {
  const now = () => new Date();
  const users = new Map<string, User>();
  const sessions = new Map<string, Session>();
  const organizations = new Map<string, Organization>();
  const roles = new Map<RoleKey, Role>();
  const memberships = new Map<string, Membership>();
  const projects = new Map<string, Project>();
  const auditEvents: AuditEvent[] = [];

  for (const def of SYSTEM_ROLES) {
    roles.set(def.key, {
      id: randomUUID(),
      key: def.key,
      name: def.name,
      description: def.description,
      permissions: [...def.permissions],
      rank: def.rank,
      isSystem: true,
      createdAt: now(),
      updatedAt: now(),
    });
  }

  const findRoleById = (id: string): Role => {
    const role = [...roles.values()].find((r) => r.id === id);
    if (!role) throw new Error(`Missing role ${id}`);
    return role;
  };

  const db = {
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
    user: {
      findUnique: ({ where }: { where: { email?: string; id?: string } }) => {
        if (where.id) return Promise.resolve(users.get(where.id) ?? null);
        if (where.email) {
          return Promise.resolve([...users.values()].find((u) => u.email === where.email) ?? null);
        }
        return Promise.resolve(null);
      },
    },
    role: {
      findUnique: ({ where }: { where: { key: RoleKey } }) =>
        Promise.resolve(roles.get(where.key) ?? null),
    },
    organization: {
      create: ({
        data,
      }: {
        data: { name: string; slug: string; status: "ACTIVE" | "SUSPENDED" };
      }) => {
        if ([...organizations.values()].some((o) => o.slug === data.slug)) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const org: Organization = {
          id: randomUUID(),
          name: data.name,
          slug: data.slug,
          status: data.status,
          createdAt: now(),
          updatedAt: now(),
        };
        organizations.set(org.id, org);
        return Promise.resolve(org);
      },
      findUnique: ({ where }: { where: { id?: string; slug?: string } }) => {
        if (where.id) return Promise.resolve(organizations.get(where.id) ?? null);
        if (where.slug) {
          return Promise.resolve(
            [...organizations.values()].find((o) => o.slug === where.slug) ?? null,
          );
        }
        return Promise.resolve(null);
      },
      update: ({ where, data }: { where: { id: string }; data: { name?: string } }) => {
        const org = organizations.get(where.id);
        if (!org) return Promise.reject(makePrismaError("P2025"));
        const updated: Organization = {
          ...org,
          ...(data.name !== undefined ? { name: data.name } : {}),
          updatedAt: now(),
        };
        organizations.set(org.id, updated);
        return Promise.resolve(updated);
      },
    },
    membership: {
      findFirst: ({
        where,
      }: {
        where: { organizationId: string; userId: string; status: string };
      }) => {
        const m = [...memberships.values()].find(
          (entry) =>
            entry.organizationId === where.organizationId &&
            entry.userId === where.userId &&
            entry.status === where.status,
        );
        if (!m) return Promise.resolve(null);
        const org = organizations.get(m.organizationId);
        if (!org || org.status !== "ACTIVE") return Promise.resolve(null);
        return Promise.resolve({
          ...m,
          role: findRoleById(m.roleId),
          organization: org,
        });
      },
      findUnique: ({
        where,
      }: {
        where: { organizationId_userId: { organizationId: string; userId: string } };
      }) => {
        const m = [...memberships.values()].find(
          (entry) =>
            entry.organizationId === where.organizationId_userId.organizationId &&
            entry.userId === where.organizationId_userId.userId,
        );
        if (!m) return Promise.resolve(null);
        const user = users.get(m.userId)!;
        return Promise.resolve({
          ...m,
          role: findRoleById(m.roleId),
          user: { id: user.id, name: user.name, email: user.email, status: user.status },
        });
      },
      findMany: ({
        where,
      }: {
        where: { userId?: string; organizationId?: string; status?: string };
      }) => {
        const list = [...memberships.values()].filter((m) => {
          if (where.userId && m.userId !== where.userId) return false;
          if (where.organizationId && m.organizationId !== where.organizationId) return false;
          if (where.status && m.status !== where.status) return false;
          return true;
        });
        return Promise.resolve(
          list.map((m) => {
            const user = users.get(m.userId)!;
            return {
              ...m,
              role: findRoleById(m.roleId),
              organization: organizations.get(m.organizationId)!,
              user: { id: user.id, name: user.name, email: user.email, status: user.status },
            };
          }),
        );
      },
      count: ({
        where,
      }: {
        where: { organizationId: string; status: string; role: { key: RoleKey } };
      }) => {
        const count = [...memberships.values()].filter(
          (m) =>
            m.organizationId === where.organizationId &&
            m.status === where.status &&
            findRoleById(m.roleId).key === where.role.key,
        ).length;
        return Promise.resolve(count);
      },
      create: ({
        data,
      }: {
        data: { organizationId: string; userId: string; roleId: string; status: "ACTIVE" };
      }) => {
        if (
          [...memberships.values()].some(
            (m) => m.organizationId === data.organizationId && m.userId === data.userId,
          )
        ) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const m: Membership = {
          id: randomUUID(),
          organizationId: data.organizationId,
          userId: data.userId,
          roleId: data.roleId,
          status: data.status,
          createdAt: now(),
          updatedAt: now(),
        };
        memberships.set(m.id, m);
        const user = users.get(m.userId)!;
        return Promise.resolve({
          ...m,
          role: findRoleById(m.roleId),
          user: { id: user.id, name: user.name, email: user.email, status: user.status },
        });
      },
      update: ({
        where,
        data,
      }: {
        where: { organizationId_userId: { organizationId: string; userId: string } };
        data: { roleId: string };
      }) => {
        const m = [...memberships.values()].find(
          (entry) =>
            entry.organizationId === where.organizationId_userId.organizationId &&
            entry.userId === where.organizationId_userId.userId,
        );
        if (!m) return Promise.reject(makePrismaError("P2025"));
        const updated: Membership = { ...m, roleId: data.roleId, updatedAt: now() };
        memberships.set(m.id, updated);
        const user = users.get(updated.userId)!;
        return Promise.resolve({
          ...updated,
          role: findRoleById(updated.roleId),
          user: { id: user.id, name: user.name, email: user.email, status: user.status },
        });
      },
      delete: ({
        where,
      }: {
        where: { organizationId_userId: { organizationId: string; userId: string } };
      }) => {
        const m = [...memberships.values()].find(
          (entry) =>
            entry.organizationId === where.organizationId_userId.organizationId &&
            entry.userId === where.organizationId_userId.userId,
        );
        if (!m) return Promise.reject(makePrismaError("P2025"));
        memberships.delete(m.id);
        return Promise.resolve(m);
      },
    },
    project: {
      findMany: ({ where }: { where: { organizationId: string } }) =>
        Promise.resolve(
          [...projects.values()].filter((p) => p.organizationId === where.organizationId),
        ),
      findUnique: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const p = projects.get(where.id_organizationId.id);
        if (!p || p.organizationId !== where.id_organizationId.organizationId) {
          return Promise.resolve(null);
        }
        return Promise.resolve(p);
      },
      create: ({
        data,
      }: {
        data: {
          organizationId: string;
          name: string;
          slug: string;
          description: string | null;
          createdById: string;
        };
      }) => {
        if (
          [...projects.values()].some(
            (p) => p.organizationId === data.organizationId && p.slug === data.slug,
          )
        ) {
          return Promise.reject(makePrismaError("P2002"));
        }
        const p: Project = {
          id: randomUUID(),
          organizationId: data.organizationId,
          name: data.name,
          slug: data.slug,
          description: data.description,
          status: "ACTIVE",
          createdById: data.createdById,
          createdAt: now(),
          updatedAt: now(),
        };
        projects.set(p.id, p);
        return Promise.resolve(p);
      },
      update: ({
        where,
        data,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
        data: { name?: string; description?: string | null; status?: "ACTIVE" | "ARCHIVED" };
      }) => {
        const p = projects.get(where.id_organizationId.id);
        if (!p || p.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        const updated: Project = {
          ...p,
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.description !== undefined ? { description: data.description } : {}),
          ...(data.status !== undefined ? { status: data.status } : {}),
          updatedAt: now(),
        };
        projects.set(p.id, updated);
        return Promise.resolve(updated);
      },
      delete: ({
        where,
      }: {
        where: { id_organizationId: { id: string; organizationId: string } };
      }) => {
        const p = projects.get(where.id_organizationId.id);
        if (!p || p.organizationId !== where.id_organizationId.organizationId) {
          return Promise.reject(makePrismaError("P2025"));
        }
        projects.delete(p.id);
        return Promise.resolve(p);
      },
    },
    session: {
      findMany: ({ where }: { where: { userId: string; expiresAt: { gt: Date } } }) =>
        Promise.resolve(
          [...sessions.values()].filter(
            (s) => s.userId === where.userId && s.expiresAt > where.expiresAt.gt,
          ),
        ),
      findFirst: ({ where }: { where: { id: string; userId: string } }) =>
        Promise.resolve(
          [...sessions.values()].find((s) => s.id === where.id && s.userId === where.userId) ??
            null,
        ),
      updateMany: ({
        where,
        data,
      }: {
        where: { id?: string; userId: string; activeOrganizationId?: string };
        data: { activeOrganizationId: string | null };
      }) => {
        let count = 0;
        for (const [id, s] of sessions.entries()) {
          if (where.id && s.id !== where.id) continue;
          if (s.userId !== where.userId) continue;
          if (
            where.activeOrganizationId !== undefined &&
            s.activeOrganizationId !== where.activeOrganizationId
          ) {
            continue;
          }
          sessions.set(id, { ...s, activeOrganizationId: data.activeOrganizationId });
          count++;
        }
        return Promise.resolve({ count });
      },
      deleteMany: ({ where }: { where: { id?: string | { not: string }; userId: string } }) => {
        let count = 0;
        for (const [id, s] of sessions.entries()) {
          if (s.userId !== where.userId) continue;
          if (typeof where.id === "string" && s.id !== where.id) continue;
          if (typeof where.id === "object" && "not" in where.id && s.id === where.id.not) {
            continue;
          }
          sessions.delete(id);
          count++;
        }
        return Promise.resolve({ count });
      },
    },
    auditEvent: {
      create: ({ data }: { data: Omit<AuditEvent, "id" | "createdAt"> }) => {
        const event: AuditEvent = {
          id: randomUUID(),
          organizationId: data.organizationId ?? null,
          actorUserId: data.actorUserId ?? null,
          actorSessionId: data.actorSessionId ?? null,
          action: data.action,
          targetType: data.targetType,
          targetId: data.targetId,
          metadata: data.metadata ?? {},
          ipAddress: data.ipAddress ?? null,
          userAgent: data.userAgent ?? null,
          requestId: data.requestId ?? null,
          createdAt: now(),
        };
        auditEvents.push(event);
        return Promise.resolve(event);
      },
      findMany: ({
        where,
        take,
      }: {
        where: { organizationId?: string; action?: string };
        take: number;
      }) =>
        Promise.resolve(
          auditEvents
            .filter((e) => {
              if (where.organizationId && e.organizationId !== where.organizationId) return false;
              if (where.action && e.action !== where.action) return false;
              return true;
            })
            .slice(-take)
            .reverse(),
        ),
    },
  };

  function seedUserAndSession(email: string, name: string): AuthenticatedActor {
    const user: User = {
      id: randomUUID(),
      email,
      name,
      emailVerified: true,
      image: null,
      status: "ACTIVE",
      isPlatformAdmin: false,
      createdAt: now(),
      updatedAt: now(),
    };
    users.set(user.id, user);

    const session: Session = {
      id: randomUUID(),
      token: randomUUID(),
      userId: user.id,
      expiresAt: new Date(Date.now() + 3600_000),
      ipAddress: "127.0.0.1",
      userAgent: "vitest",
      activeOrganizationId: null,
      createdAt: now(),
      updatedAt: now(),
    };
    sessions.set(session.id, session);

    return {
      userId: user.id,
      sessionId: session.id,
      email: user.email,
      name: user.name,
      requestId: "test-req-1",
    };
  }

  return {
    prisma: db as unknown as BuckItPrismaClient,
    seedUserAndSession,
    sessions,
    auditEvents,
  };
}

describe("@buckit/identity tenant isolation & RBAC services", () => {
  it("isolates organizations, projects, memberships, and audit events across tenants", async () => {
    const harness = createInMemoryPrismaHarness();
    const orgService = new OrganizationService({ prisma: harness.prisma });
    const membershipService = new MembershipService({ prisma: harness.prisma });
    const projectService = new ProjectService({ prisma: harness.prisma });
    const auditService = new AuditService({ prisma: harness.prisma });

    const acmeOwner = harness.seedUserAndSession("owner@acme.test", "Acme Owner");
    const globexOwner = harness.seedUserAndSession("owner@globex.test", "Globex Owner");

    const { organization: acme } = await orgService.createOrganization(acmeOwner, {
      name: "Acme Storage",
      slug: "acme-storage",
    });
    const { organization: globex } = await orgService.createOrganization(globexOwner, {
      name: "Globex Media",
      slug: "globex-media",
    });

    const acmeProject = await projectService.createProject(acmeOwner, acme.id, {
      name: "Acme Core",
      slug: "acme-core",
    });
    const globexProject = await projectService.createProject(globexOwner, globex.id, {
      name: "Globex Secret",
      slug: "globex-secret",
    });

    // Negative cross-organization tests: Acme OWNER cannot read/modify/delete Globex resources
    await expect(orgService.getOrganization(acmeOwner, globex.id)).rejects.toThrow(ForbiddenError);
    await expect(
      orgService.updateOrganization(acmeOwner, globex.id, { name: "Hijacked" }),
    ).rejects.toThrow(ForbiddenError);
    await expect(orgService.switchActiveOrganization(acmeOwner, globex.id)).rejects.toThrow(
      ForbiddenError,
    );
    await expect(membershipService.listMembers(acmeOwner, globex.id)).rejects.toThrow(
      ForbiddenError,
    );
    await expect(
      membershipService.addMember(acmeOwner, globex.id, {
        email: acmeOwner.email,
        roleKey: "OWNER",
      }),
    ).rejects.toThrow(ForbiddenError);
    await expect(projectService.listProjects(acmeOwner, globex.id)).rejects.toThrow(ForbiddenError);
    await expect(projectService.getProject(acmeOwner, globex.id, globexProject.id)).rejects.toThrow(
      ForbiddenError,
    );
    await expect(
      projectService.createProject(acmeOwner, globex.id, { name: "Evil", slug: "evil" }),
    ).rejects.toThrow(ForbiddenError);
    await expect(
      projectService.updateProject(acmeOwner, globex.id, globexProject.id, { name: "Evil" }),
    ).rejects.toThrow(ForbiddenError);
    await expect(
      projectService.deleteProject(acmeOwner, globex.id, globexProject.id),
    ).rejects.toThrow(ForbiddenError);
    await expect(
      auditService.listOrganizationAuditEvents(acmeOwner, globex.id, {}),
    ).rejects.toThrow(ForbiddenError);

    // Cross-tenant project ID passed under own organizationId must return NotFoundError
    await expect(projectService.getProject(acmeOwner, acme.id, globexProject.id)).rejects.toThrow(
      NotFoundError,
    );
    await expect(
      projectService.updateProject(acmeOwner, acme.id, globexProject.id, { name: "Tamper" }),
    ).rejects.toThrow(NotFoundError);
    await expect(
      projectService.deleteProject(acmeOwner, acme.id, globexProject.id),
    ).rejects.toThrow(NotFoundError);

    // Positive check: Acme owner still sees Acme project and audit log
    const acmeProjects = await projectService.listProjects(acmeOwner, acme.id);
    expect(acmeProjects.map((p) => p.id)).toEqual([acmeProject.id]);
  });

  it("enforces RBAC, last-owner protection, member removal session cleanup, and session ownership", async () => {
    const harness = createInMemoryPrismaHarness();
    const orgService = new OrganizationService({ prisma: harness.prisma });
    const membershipService = new MembershipService({ prisma: harness.prisma });
    const projectService = new ProjectService({ prisma: harness.prisma });
    const auditService = new AuditService({ prisma: harness.prisma });
    const sessionService = new SessionService({ prisma: harness.prisma });

    const owner = harness.seedUserAndSession("owner@org.test", "Owner");
    const admin = harness.seedUserAndSession("admin@org.test", "Admin");
    const member = harness.seedUserAndSession("member@org.test", "Member");
    const readonly = harness.seedUserAndSession("readonly@org.test", "Readonly");

    const { organization } = await orgService.createOrganization(owner, {
      name: "Test Org",
      slug: "test-org",
    });

    await membershipService.addMember(owner, organization.id, {
      email: admin.email,
      roleKey: "ADMIN",
    });
    await membershipService.addMember(admin, organization.id, {
      email: member.email,
      roleKey: "MEMBER",
    });
    await membershipService.addMember(admin, organization.id, {
      email: readonly.email,
      roleKey: "READONLY",
    });

    // READONLY cannot mutate projects or read audits
    await expect(
      projectService.createProject(readonly, organization.id, { name: "Blocked", slug: "blocked" }),
    ).rejects.toThrow(ForbiddenError);
    await expect(
      auditService.listOrganizationAuditEvents(readonly, organization.id, {}),
    ).rejects.toThrow(ForbiddenError);

    // MEMBER can create project, cannot delete project or manage members
    const proj = await projectService.createProject(member, organization.id, {
      name: "App",
      slug: "app-one",
    });
    await expect(projectService.deleteProject(member, organization.id, proj.id)).rejects.toThrow(
      ForbiddenError,
    );
    await expect(
      membershipService.updateMemberRole(member, organization.id, readonly.userId, {
        roleKey: "ADMIN",
      }),
    ).rejects.toThrow(ForbiddenError);

    // ADMIN cannot promote self to OWNER or demote OWNER
    await expect(
      membershipService.updateMemberRole(admin, organization.id, admin.userId, {
        roleKey: "OWNER",
      }),
    ).rejects.toThrow(ForbiddenError);
    await expect(
      membershipService.updateMemberRole(admin, organization.id, owner.userId, {
        roleKey: "ADMIN",
      }),
    ).rejects.toThrow(ForbiddenError);

    // Last-owner protection
    await expect(
      membershipService.updateMemberRole(owner, organization.id, owner.userId, {
        roleKey: "ADMIN",
      }),
    ).rejects.toThrow(ConflictError);
    await expect(
      membershipService.removeMember(owner, organization.id, owner.userId),
    ).rejects.toThrow(ConflictError);

    // Removing a member clears their activeOrganizationId and revokes access immediately
    await orgService.switchActiveOrganization(member, organization.id);
    expect(harness.sessions.get(member.sessionId)?.activeOrganizationId).toBe(organization.id);
    await membershipService.removeMember(owner, organization.id, member.userId);
    expect(harness.sessions.get(member.sessionId)?.activeOrganizationId).toBeNull();
    await expect(projectService.listProjects(member, organization.id)).rejects.toThrow(
      ForbiddenError,
    );

    // User cannot revoke another user's session
    await expect(sessionService.revokeMySession(admin, owner.sessionId)).rejects.toThrow(
      NotFoundError,
    );

    // Audit trail captured sensitive actions
    const audits = await auditService.listOrganizationAuditEvents(owner, organization.id, {});
    const actions = audits.map((a) => a.action);
    expect(actions).toContain("organization.created");
    expect(actions).toContain("membership.added");
    expect(actions).toContain("project.created");
    expect(actions).toContain("membership.removed");
  });
});
