import { PERMISSIONS, type BuckItPrismaClient } from "@buckit/db";
import { AuditEventRepository } from "../audit.js";
import { ConflictError, NotFoundError } from "../errors.js";
import { assertCanManageRole } from "../rbac.js";
import {
  MembershipRepository,
  type MembershipWithDetails,
} from "../repositories/membership-repository.js";
import { isPrismaUniqueViolation, runInTransaction } from "../repositories/prisma.js";
import { SessionRepository } from "../repositories/session-repository.js";
import {
  addMemberInputSchema,
  updateMemberRoleInputSchema,
  uuidSchema,
  validateInput,
} from "../schemas.js";
import { auditActorFields, type AuthenticatedActor } from "./actor.js";
import { requireActiveOrgMembership } from "./auth-context.js";

export interface MembershipServiceDeps {
  prisma: BuckItPrismaClient;
  membershipRepo?: MembershipRepository;
  sessionRepo?: SessionRepository;
  auditRepo?: AuditEventRepository;
}

export class MembershipService {
  private readonly prisma: BuckItPrismaClient;
  private readonly membershipRepo: MembershipRepository;
  private readonly sessionRepo: SessionRepository;
  private readonly auditRepo: AuditEventRepository;

  constructor(deps: MembershipServiceDeps) {
    this.prisma = deps.prisma;
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.sessionRepo = deps.sessionRepo ?? new SessionRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
  }

  async listMembers(
    actor: AuthenticatedActor,
    organizationId: string,
  ): Promise<MembershipWithDetails[]> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.MEMBER_READ,
    );
    return this.membershipRepo.listByOrganization(this.prisma, context.organizationId);
  }

  async addMember(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<MembershipWithDetails> {
    const input = validateInput(addMemberInputSchema, rawInput);

    try {
      return await runInTransaction(this.prisma, async (tx) => {
        const context = await requireActiveOrgMembership(
          tx,
          this.membershipRepo,
          actor,
          organizationId,
          PERMISSIONS.MEMBER_INVITE,
        );

        assertCanManageRole({
          actorRoleKey: context.role.key,
          nextRoleKey: input.roleKey,
        });

        const targetUser = await this.membershipRepo.findUserByEmail(tx, input.email);
        if (!targetUser || targetUser.status !== "ACTIVE") {
          throw new NotFoundError("Active user with the specified email was not found");
        }

        const role = await this.membershipRepo.findRoleByKey(tx, input.roleKey);
        if (!role) {
          throw new NotFoundError(`Role ${input.roleKey} is not initialized`);
        }

        const created = await this.membershipRepo.create(tx, {
          organizationId: context.organizationId,
          userId: targetUser.id,
          roleId: role.id,
        });

        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          organizationId: context.organizationId,
          action: "membership.added",
          targetType: "membership",
          targetId: created.id,
          metadata: {
            targetUserId: targetUser.id,
            roleKey: input.roleKey,
          },
        });

        return created;
      });
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError("User is already a member of this organization");
      }
      throw error;
    }
  }

  async updateMemberRole(
    actor: AuthenticatedActor,
    organizationId: string,
    targetUserId: string,
    rawInput: unknown,
  ): Promise<MembershipWithDetails> {
    const validTargetUserId = validateInput(uuidSchema, targetUserId);
    const input = validateInput(updateMemberRoleInputSchema, rawInput);

    return runInTransaction(this.prisma, async (tx) => {
      const context = await requireActiveOrgMembership(
        tx,
        this.membershipRepo,
        actor,
        organizationId,
        PERMISSIONS.MEMBER_UPDATE_ROLE,
      );

      const targetMembership = await this.membershipRepo.findByOrgAndUser(
        tx,
        context.organizationId,
        validTargetUserId,
      );
      if (!targetMembership) {
        throw new NotFoundError("Membership not found in organization");
      }

      assertCanManageRole({
        actorRoleKey: context.role.key,
        targetCurrentRoleKey: targetMembership.role.key,
        nextRoleKey: input.roleKey,
      });

      if (targetMembership.role.key === "OWNER" && input.roleKey !== "OWNER") {
        const ownerCount = await this.membershipRepo.countActiveOwners(tx, context.organizationId);
        if (ownerCount <= 1) {
          throw new ConflictError("Cannot demote the last active organization owner");
        }
      }

      const nextRole = await this.membershipRepo.findRoleByKey(tx, input.roleKey);
      if (!nextRole) {
        throw new NotFoundError(`Role ${input.roleKey} is not initialized`);
      }

      const updated = await this.membershipRepo.updateRole(
        tx,
        context.organizationId,
        validTargetUserId,
        nextRole.id,
      );

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "membership.role_updated",
        targetType: "membership",
        targetId: updated.id,
        metadata: {
          targetUserId: validTargetUserId,
          previousRoleKey: targetMembership.role.key,
          nextRoleKey: input.roleKey,
        },
      });

      return updated;
    });
  }

  async removeMember(
    actor: AuthenticatedActor,
    organizationId: string,
    targetUserId: string,
  ): Promise<void> {
    const validTargetUserId = validateInput(uuidSchema, targetUserId);

    await runInTransaction(this.prisma, async (tx) => {
      const context = await requireActiveOrgMembership(
        tx,
        this.membershipRepo,
        actor,
        organizationId,
        PERMISSIONS.MEMBER_REMOVE,
      );

      const targetMembership = await this.membershipRepo.findByOrgAndUser(
        tx,
        context.organizationId,
        validTargetUserId,
      );
      if (!targetMembership) {
        throw new NotFoundError("Membership not found in organization");
      }

      assertCanManageRole({
        actorRoleKey: context.role.key,
        targetCurrentRoleKey: targetMembership.role.key,
      });

      if (targetMembership.role.key === "OWNER") {
        const ownerCount = await this.membershipRepo.countActiveOwners(tx, context.organizationId);
        if (ownerCount <= 1) {
          throw new ConflictError("Cannot remove the last active organization owner");
        }
      }

      await this.membershipRepo.deleteByOrgAndUser(tx, context.organizationId, validTargetUserId);

      await this.sessionRepo.clearActiveOrganizationForMember(
        tx,
        context.organizationId,
        validTargetUserId,
      );

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "membership.removed",
        targetType: "membership",
        targetId: targetMembership.id,
        metadata: {
          targetUserId: validTargetUserId,
          removedRoleKey: targetMembership.role.key,
        },
      });
    });
  }
}
