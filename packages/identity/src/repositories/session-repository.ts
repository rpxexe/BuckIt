import type { Session } from "@buckit/db";
import type { DbClient } from "./prisma.js";

export type SafeSessionSummary = Pick<
  Session,
  "id" | "userId" | "activeOrganizationId" | "ipAddress" | "userAgent" | "expiresAt" | "createdAt"
>;

export class SessionRepository {
  async listActiveForUser(
    db: DbClient,
    userId: string,
    now = new Date(),
  ): Promise<SafeSessionSummary[]> {
    return db.session.findMany({
      where: {
        userId,
        expiresAt: { gt: now },
      },
      select: {
        id: true,
        userId: true,
        activeOrganizationId: true,
        ipAddress: true,
        userAgent: true,
        expiresAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: "desc" },
    });
  }

  async findForUser(
    db: DbClient,
    userId: string,
    sessionId: string,
  ): Promise<SafeSessionSummary | null> {
    return db.session.findFirst({
      where: { id: sessionId, userId },
      select: {
        id: true,
        userId: true,
        activeOrganizationId: true,
        ipAddress: true,
        userAgent: true,
        expiresAt: true,
        createdAt: true,
      },
    });
  }

  async setActiveOrganization(
    db: DbClient,
    userId: string,
    sessionId: string,
    organizationId: string | null,
  ): Promise<number> {
    const result = await db.session.updateMany({
      where: { id: sessionId, userId },
      data: { activeOrganizationId: organizationId },
    });
    return result.count;
  }

  async clearActiveOrganizationForMember(
    db: DbClient,
    organizationId: string,
    userId: string,
  ): Promise<number> {
    const result = await db.session.updateMany({
      where: { userId, activeOrganizationId: organizationId },
      data: { activeOrganizationId: null },
    });
    return result.count;
  }

  async revokeForUser(db: DbClient, userId: string, sessionId: string): Promise<number> {
    const result = await db.session.deleteMany({
      where: { id: sessionId, userId },
    });
    return result.count;
  }

  async revokeOthersForUser(
    db: DbClient,
    userId: string,
    currentSessionId: string,
  ): Promise<number> {
    const result = await db.session.deleteMany({
      where: {
        userId,
        id: { not: currentSessionId },
      },
    });
    return result.count;
  }
}
