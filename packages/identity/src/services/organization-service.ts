import { PERMISSIONS, type BuckItPrismaClient, type Organization, type RoleKey } from "@buckit/db";
import { AuditEventRepository } from "../audit.js";
import { ConflictError, NotFoundError } from "../errors.js";
import { MembershipRepository } from "../repositories/membership-repository.js";
import {
  OrganizationRepository,
  type OrganizationWithRole,
} from "../repositories/organization-repository.js";
import { isPrismaUniqueViolation, runInTransaction } from "../repositories/prisma.js";
import { SessionRepository } from "../repositories/session-repository.js";
import {
  createOrganizationInputSchema,
  updateOrganizationInputSchema,
  validateInput,
} from "../schemas.js";
import { auditActorFields, type AuthenticatedActor } from "./actor.js";
import { requireActiveOrgMembership } from "./auth-context.js";

export interface OrganizationServiceDeps {
  prisma: BuckItPrismaClient;
  orgRepo?: OrganizationRepository;
  membershipRepo?: MembershipRepository;
  sessionRepo?: SessionRepository;
  auditRepo?: AuditEventRepository;
}

export class OrganizationService {
  private readonly prisma: BuckItPrismaClient;
  private readonly orgRepo: OrganizationRepository;
  private readonly membershipRepo: MembershipRepository;
  private readonly sessionRepo: SessionRepository;
  private readonly auditRepo: AuditEventRepository;

  constructor(deps: OrganizationServiceDeps) {
    this.prisma = deps.prisma;
    this.orgRepo = deps.orgRepo ?? new OrganizationRepository();
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.sessionRepo = deps.sessionRepo ?? new SessionRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
  }

  async listMyOrganizations(actor: AuthenticatedActor): Promise<OrganizationWithRole[]> {
    return this.orgRepo.listForUser(this.prisma, actor.userId);
  }

  async getOrganization(
    actor: AuthenticatedActor,
    organizationId: string,
  ): Promise<{ organization: Organization; roleKey: RoleKey }> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.ORG_READ,
    );
    return {
      organization: context.organization,
      roleKey: context.role.key,
    };
  }

  async createOrganization(
    actor: AuthenticatedActor,
    rawInput: unknown,
  ): Promise<{ organization: Organization; roleKey: RoleKey }> {
    const input = validateInput(createOrganizationInputSchema, rawInput);

    try {
      return await runInTransaction(this.prisma, async (tx) => {
        const ownerRole = await this.membershipRepo.findRoleByKey(tx, "OWNER");
        if (!ownerRole) {
          throw new NotFoundError("System OWNER role is not initialized; run database seed");
        }

        const organization = await this.orgRepo.create(tx, {
          name: input.name,
          slug: input.slug,
        });

        await this.membershipRepo.create(tx, {
          organizationId: organization.id,
          userId: actor.userId,
          roleId: ownerRole.id,
        });

        await this.sessionRepo.setActiveOrganization(
          tx,
          actor.userId,
          actor.sessionId,
          organization.id,
        );

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: organization.id,
          action: "organization.created",
          targetType: "organization",
          targetId: organization.id,
          metadata: { slug: organization.slug, name: organization.name },
        });

        return { organization, roleKey: "OWNER" as const };
      });
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("Organization slug already exists");
      }
      throw error;
    }
  }

  async updateOrganization(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<Organization> {
    const input = validateInput(updateOrganizationInputSchema, rawInput);

    return runInTransaction(this.prisma, async (tx) => {
      const context = await requireActiveOrgMembership(
        tx,
        this.membershipRepo,
        actor,
        organizationId,
        PERMISSIONS.ORG_UPDATE,
      );

      const updated = await this.orgRepo.updateById(tx, context.organizationId, {
        name: input.name,
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "organization.updated",
        targetType: "organization",
        targetId: context.organizationId,
        metadata: { name: updated.name },
      });

      return updated;
    });
  }

  async switchActiveOrganization(
    actor: AuthenticatedActor,
    organizationId: string,
  ): Promise<{ activeOrganizationId: string; roleKey: RoleKey }> {
    return runInTransaction(this.prisma, async (tx) => {
      const context = await requireActiveOrgMembership(
        tx,
        this.membershipRepo,
        actor,
        organizationId,
        PERMISSIONS.ORG_READ,
      );

      const updatedCount = await this.sessionRepo.setActiveOrganization(
        tx,
        actor.userId,
        actor.sessionId,
        context.organizationId,
      );
      if (updatedCount === 0) {
        throw new NotFoundError("Active session not found");
      }

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "session.organization_switched",
        targetType: "session",
        targetId: actor.sessionId,
        metadata: { organizationId: context.organizationId },
      });

      return {
        activeOrganizationId: context.organizationId,
        roleKey: context.role.key,
      };
    });
  }
}
