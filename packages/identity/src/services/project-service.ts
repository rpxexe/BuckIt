import { PERMISSIONS, type BuckItPrismaClient, type Project } from "@buckit/db";
import { AuditEventRepository } from "../audit.js";
import { ConflictError, NotFoundError } from "../errors.js";
import { MembershipRepository } from "../repositories/membership-repository.js";
import {
  isPrismaRecordNotFound,
  isPrismaUniqueViolation,
  runInTransaction,
} from "../repositories/prisma.js";
import { ProjectRepository } from "../repositories/project-repository.js";
import {
  createProjectInputSchema,
  updateProjectInputSchema,
  uuidSchema,
  validateInput,
} from "../schemas.js";
import { auditActorFields, type AuthenticatedActor } from "./actor.js";
import { requireActiveOrgMembership } from "./auth-context.js";

export interface ProjectServiceDeps {
  prisma: BuckItPrismaClient;
  projectRepo?: ProjectRepository;
  membershipRepo?: MembershipRepository;
  auditRepo?: AuditEventRepository;
}

export class ProjectService {
  private readonly prisma: BuckItPrismaClient;
  private readonly projectRepo: ProjectRepository;
  private readonly membershipRepo: MembershipRepository;
  private readonly auditRepo: AuditEventRepository;

  constructor(deps: ProjectServiceDeps) {
    this.prisma = deps.prisma;
    this.projectRepo = deps.projectRepo ?? new ProjectRepository();
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
  }

  async listProjects(actor: AuthenticatedActor, organizationId: string): Promise<Project[]> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PROJECT_READ,
    );
    return this.projectRepo.listByOrganization(this.prisma, context.organizationId);
  }

  async getProject(
    actor: AuthenticatedActor,
    organizationId: string,
    projectId: string,
  ): Promise<Project> {
    const validProjectId = validateInput(uuidSchema, projectId);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PROJECT_READ,
    );

    const project = await this.projectRepo.findById(
      this.prisma,
      context.organizationId,
      validProjectId,
    );
    if (!project) {
      throw new NotFoundError("Project not found");
    }
    return project;
  }

  async createProject(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<Project> {
    const input = validateInput(createProjectInputSchema, rawInput);

    try {
      return await runInTransaction(this.prisma, async (tx) => {
        const context = await requireActiveOrgMembership(
          tx,
          this.membershipRepo,
          actor,
          organizationId,
          PERMISSIONS.PROJECT_CREATE,
        );

        const project = await this.projectRepo.create(tx, context.organizationId, {
          name: input.name,
          slug: input.slug,
          description: input.description,
          createdById: actor.userId,
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "project.created",
          targetType: "project",
          targetId: project.id,
          metadata: { slug: project.slug, name: project.name },
        });

        return project;
      });
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("Project slug already exists in this organization");
      }
      throw error;
    }
  }

  async updateProject(
    actor: AuthenticatedActor,
    organizationId: string,
    projectId: string,
    rawInput: unknown,
  ): Promise<Project> {
    const validProjectId = validateInput(uuidSchema, projectId);
    const input = validateInput(updateProjectInputSchema, rawInput);

    try {
      return await runInTransaction(this.prisma, async (tx) => {
        const context = await requireActiveOrgMembership(
          tx,
          this.membershipRepo,
          actor,
          organizationId,
          PERMISSIONS.PROJECT_UPDATE,
        );

        const updated = await this.projectRepo.update(tx, context.organizationId, validProjectId, {
          name: input.name,
          description: input.description,
          status: input.status,
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "project.updated",
          targetType: "project",
          targetId: updated.id,
          metadata: {
            name: updated.name,
            status: updated.status,
          },
        });

        return updated;
      });
    } catch (error) {
      if (isPrismaRecordNotFound(error)) {
        throw new NotFoundError("Project not found");
      }
      throw error;
    }
  }

  async deleteProject(
    actor: AuthenticatedActor,
    organizationId: string,
    projectId: string,
  ): Promise<void> {
    const validProjectId = validateInput(uuidSchema, projectId);

    try {
      await runInTransaction(this.prisma, async (tx) => {
        const context = await requireActiveOrgMembership(
          tx,
          this.membershipRepo,
          actor,
          organizationId,
          PERMISSIONS.PROJECT_DELETE,
        );

        const deleted = await this.projectRepo.delete(tx, context.organizationId, validProjectId);

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "project.deleted",
          targetType: "project",
          targetId: deleted.id,
          metadata: { slug: deleted.slug },
        });
      });
    } catch (error) {
      if (isPrismaRecordNotFound(error)) {
        throw new NotFoundError("Project not found");
      }
      throw error;
    }
  }
}
