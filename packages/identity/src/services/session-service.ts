import { PERMISSIONS, type AuditEvent, type BuckItPrismaClient } from "@buckit/db";
import { AuditEventRepository } from "../audit.js";
import { NotFoundError } from "../errors.js";
import { MembershipRepository } from "../repositories/membership-repository.js";
import { runInTransaction } from "../repositories/prisma.js";
import { SessionRepository, type SafeSessionSummary } from "../repositories/session-repository.js";
import { listAuditEventsQuerySchema, uuidSchema, validateInput } from "../schemas.js";
import { auditActorFields, type AuthenticatedActor } from "./actor.js";
import { requireActiveOrgMembership } from "./auth-context.js";

export interface SessionAndAuditServiceDeps {
  prisma: BuckItPrismaClient;
  sessionRepo?: SessionRepository;
  membershipRepo?: MembershipRepository;
  auditRepo?: AuditEventRepository;
}

export class SessionService {
  private readonly prisma: BuckItPrismaClient;
  private readonly sessionRepo: SessionRepository;
  private readonly auditRepo: AuditEventRepository;

  constructor(deps: SessionAndAuditServiceDeps) {
    this.prisma = deps.prisma;
    this.sessionRepo = deps.sessionRepo ?? new SessionRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
  }

  async listMySessions(actor: AuthenticatedActor): Promise<SafeSessionSummary[]> {
    return this.sessionRepo.listActiveForUser(this.prisma, actor.userId);
  }

  async revokeMySession(actor: AuthenticatedActor, sessionId: string): Promise<void> {
    const validSessionId = validateInput(uuidSchema, sessionId);

    await runInTransaction(this.prisma, async (tx) => {
      const deletedCount = await this.sessionRepo.revokeForUser(tx, actor.userId, validSessionId);
      if (deletedCount === 0) {
        throw new NotFoundError("Session not found");
      }

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: actor.activeOrganizationId ?? null,
        action: "session.revoked",
        targetType: "session",
        targetId: validSessionId,
        metadata: { selfRevokedCurrent: validSessionId === actor.sessionId },
      });
    });
  }

  async revokeOtherSessions(actor: AuthenticatedActor): Promise<{ revokedCount: number }> {
    return runInTransaction(this.prisma, async (tx) => {
      const revokedCount = await this.sessionRepo.revokeOthersForUser(
        tx,
        actor.userId,
        actor.sessionId,
      );

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: actor.activeOrganizationId ?? null,
        action: "session.revoked_others",
        targetType: "user",
        targetId: actor.userId,
        metadata: { revokedCount },
      });

      return { revokedCount };
    });
  }
}

export class AuditService {
  private readonly prisma: BuckItPrismaClient;
  private readonly membershipRepo: MembershipRepository;
  private readonly auditRepo: AuditEventRepository;

  constructor(deps: SessionAndAuditServiceDeps) {
    this.prisma = deps.prisma;
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
  }

  async listOrganizationAuditEvents(
    actor: AuthenticatedActor,
    organizationId: string,
    rawQuery: unknown,
  ): Promise<AuditEvent[]> {
    const query = validateInput(listAuditEventsQuerySchema, rawQuery);
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.AUDIT_READ,
    );

    return this.auditRepo.listByOrganization(this.prisma, context.organizationId, {
      limit: query.limit,
      action: query.action,
    });
  }
}
