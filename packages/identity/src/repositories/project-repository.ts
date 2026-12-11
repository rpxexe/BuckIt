import type { Project, ProjectStatus } from "@buckit/db";
import type { DbClient } from "./prisma.js";

/**
 * Repository for tenant-scoped projects.
 * Every read and write requires organizationId to prevent cross-tenant access.
 */
export class ProjectRepository {
  async listByOrganization(db: DbClient, organizationId: string): Promise<Project[]> {
    return db.project.findMany({
      where: { organizationId },
      orderBy: { createdAt: "asc" },
    });
  }

  async findById(db: DbClient, organizationId: string, projectId: string): Promise<Project | null> {
    return db.project.findUnique({
      where: {
        id_organizationId: { id: projectId, organizationId },
      },
    });
  }

  async create(
    db: DbClient,
    organizationId: string,
    data: {
      name: string;
      slug: string;
      description?: string | null | undefined;
      createdById: string;
    },
  ): Promise<Project> {
    return db.project.create({
      data: {
        organizationId,
        name: data.name,
        slug: data.slug,
        description: data.description ?? null,
        createdById: data.createdById,
      },
    });
  }

  async update(
    db: DbClient,
    organizationId: string,
    projectId: string,
    data: {
      name?: string | undefined;
      description?: string | null | undefined;
      status?: ProjectStatus | undefined;
    },
  ): Promise<Project> {
    return db.project.update({
      where: {
        id_organizationId: { id: projectId, organizationId },
      },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.description !== undefined ? { description: data.description } : {}),
        ...(data.status !== undefined ? { status: data.status } : {}),
      },
    });
  }

  async delete(db: DbClient, organizationId: string, projectId: string): Promise<Project> {
    return db.project.delete({
      where: {
        id_organizationId: { id: projectId, organizationId },
      },
    });
  }
}
