import type { BuckItPrismaClient } from "@buckit/db";
import {
  AuditService,
  MembershipService,
  OrganizationService,
  ProjectService,
  SessionService,
} from "@buckit/identity";
import type { ActorResolver } from "./actor-middleware.js";
import type { ManagementApiInstance } from "./types.js";

export interface RegisterV1RoutesOptions {
  prisma: BuckItPrismaClient;
  requireActor: ActorResolver;
}

export function registerV1Routes(
  app: ManagementApiInstance,
  options: RegisterV1RoutesOptions,
): void {
  const orgService = new OrganizationService({ prisma: options.prisma });
  const membershipService = new MembershipService({ prisma: options.prisma });
  const projectService = new ProjectService({ prisma: options.prisma });
  const sessionService = new SessionService({ prisma: options.prisma });
  const auditService = new AuditService({ prisma: options.prisma });
  const requireActor = options.requireActor;

  app.get("/api/v1/me", async (request) => {
    const actor = await requireActor(request);
    const organizations = await orgService.listMyOrganizations(actor);
    return {
      user: {
        id: actor.userId,
        email: actor.email,
        name: actor.name,
      },
      session: {
        id: actor.sessionId,
        activeOrganizationId: actor.activeOrganizationId ?? null,
      },
      organizations: organizations.map((entry) => ({
        id: entry.organization.id,
        name: entry.organization.name,
        slug: entry.organization.slug,
        status: entry.organization.status,
        roleKey: entry.roleKey,
      })),
    };
  });

  app.get("/api/v1/sessions", async (request) => {
    const actor = await requireActor(request);
    const sessions = await sessionService.listMySessions(actor);
    return { sessions };
  });

  app.delete("/api/v1/sessions/others", async (request) => {
    const actor = await requireActor(request);
    return sessionService.revokeOtherSessions(actor);
  });

  app.delete<{ Params: { sessionId: string } }>(
    "/api/v1/sessions/:sessionId",
    async (request, reply) => {
      const actor = await requireActor(request);
      await sessionService.revokeMySession(actor, request.params.sessionId);
      return reply.code(204).send();
    },
  );

  app.get("/api/v1/orgs", async (request) => {
    const actor = await requireActor(request);
    const organizations = await orgService.listMyOrganizations(actor);
    return {
      organizations: organizations.map((entry) => ({
        ...entry.organization,
        roleKey: entry.roleKey,
      })),
    };
  });

  app.post("/api/v1/orgs", async (request, reply) => {
    const actor = await requireActor(request);
    const created = await orgService.createOrganization(actor, request.body);
    return reply.code(201).send(created);
  });

  app.get<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId", async (request) => {
    const actor = await requireActor(request);
    return orgService.getOrganization(actor, request.params.orgId);
  });

  app.patch<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId", async (request) => {
    const actor = await requireActor(request);
    const organization = await orgService.updateOrganization(
      actor,
      request.params.orgId,
      request.body,
    );
    return { organization };
  });

  app.post<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/switch", async (request) => {
    const actor = await requireActor(request);
    return orgService.switchActiveOrganization(actor, request.params.orgId);
  });

  app.get<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/members", async (request) => {
    const actor = await requireActor(request);
    const members = await membershipService.listMembers(actor, request.params.orgId);
    return { members };
  });

  app.post<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/members", async (request, reply) => {
    const actor = await requireActor(request);
    const member = await membershipService.addMember(actor, request.params.orgId, request.body);
    return reply.code(201).send({ member });
  });

  app.patch<{ Params: { orgId: string; userId: string } }>(
    "/api/v1/orgs/:orgId/members/:userId",
    async (request) => {
      const actor = await requireActor(request);
      const member = await membershipService.updateMemberRole(
        actor,
        request.params.orgId,
        request.params.userId,
        request.body,
      );
      return { member };
    },
  );

  app.delete<{ Params: { orgId: string; userId: string } }>(
    "/api/v1/orgs/:orgId/members/:userId",
    async (request, reply) => {
      const actor = await requireActor(request);
      await membershipService.removeMember(actor, request.params.orgId, request.params.userId);
      return reply.code(204).send();
    },
  );

  app.get<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/projects", async (request) => {
    const actor = await requireActor(request);
    const projects = await projectService.listProjects(actor, request.params.orgId);
    return { projects };
  });

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/projects",
    async (request, reply) => {
      const actor = await requireActor(request);
      const project = await projectService.createProject(actor, request.params.orgId, request.body);
      return reply.code(201).send({ project });
    },
  );

  app.get<{ Params: { orgId: string; projectId: string } }>(
    "/api/v1/orgs/:orgId/projects/:projectId",
    async (request) => {
      const actor = await requireActor(request);
      const project = await projectService.getProject(
        actor,
        request.params.orgId,
        request.params.projectId,
      );
      return { project };
    },
  );

  app.patch<{ Params: { orgId: string; projectId: string } }>(
    "/api/v1/orgs/:orgId/projects/:projectId",
    async (request) => {
      const actor = await requireActor(request);
      const project = await projectService.updateProject(
        actor,
        request.params.orgId,
        request.params.projectId,
        request.body,
      );
      return { project };
    },
  );

  app.delete<{ Params: { orgId: string; projectId: string } }>(
    "/api/v1/orgs/:orgId/projects/:projectId",
    async (request, reply) => {
      const actor = await requireActor(request);
      await projectService.deleteProject(actor, request.params.orgId, request.params.projectId);
      return reply.code(204).send();
    },
  );

  app.get<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/audit-events", async (request) => {
    const actor = await requireActor(request);
    const events = await auditService.listOrganizationAuditEvents(
      actor,
      request.params.orgId,
      request.query,
    );
    return { events };
  });
}
