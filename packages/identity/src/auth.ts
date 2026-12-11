import { randomUUID } from "node:crypto";
import type { BuckItPrismaClient } from "@buckit/db";
import type { BuckItLogger } from "@buckit/logger";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { AuditEventRepository } from "./audit.js";
import { ForbiddenError, UnauthorizedError } from "./errors.js";
import type { AuthenticatedActor } from "./services/actor.js";

export interface CreateBuckItAuthOptions {
  prisma: BuckItPrismaClient;
  secret: string;
  baseURL: string;
  trustedOrigins: string[];
  isProduction: boolean;
  logger: BuckItLogger;
}

export function createBuckItAuth(options: CreateBuckItAuthOptions) {
  const auditRepo = new AuditEventRepository();

  return betterAuth({
    appName: "BuckIt",
    baseURL: options.baseURL,
    basePath: "/api/auth",
    secret: options.secret,
    trustedOrigins: options.trustedOrigins,
    database: prismaAdapter(options.prisma, {
      provider: "postgresql",
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 10,
      maxPasswordLength: 128,
      autoSignIn: true,
    },
    user: {
      additionalFields: {
        status: {
          type: "string",
          required: false,
          defaultValue: "ACTIVE",
          input: false,
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
      cookieCache: {
        enabled: false,
      },
      additionalFields: {
        activeOrganizationId: {
          type: "string",
          required: false,
          input: false,
        },
      },
    },
    advanced: {
      useSecureCookies: options.isProduction,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
      },
      database: {
        generateId: () => randomUUID(),
      },
    },
    databaseHooks: {
      user: {
        create: {
          after: async (user) => {
            try {
              await auditRepo.record(options.prisma, {
                actorUserId: user.id,
                action: "user.registered",
                targetType: "user",
                targetId: user.id,
                metadata: { email: user.email },
              });
            } catch (error) {
              options.logger.error({ err: error }, "failed to record user.registered audit event");
            }
          },
        },
      },
      session: {
        create: {
          before: async (session) => {
            const dbUser = await options.prisma.user.findUnique({
              where: { id: session.userId },
              select: { status: true },
            });
            if (!dbUser || dbUser.status !== "ACTIVE") {
              throw new APIError("FORBIDDEN", { message: "Account is suspended" });
            }
          },
          after: async (session) => {
            try {
              await auditRepo.record(options.prisma, {
                actorUserId: session.userId,
                actorSessionId: session.id,
                action: "auth.session_created",
                targetType: "session",
                targetId: session.id,
                ipAddress: session.ipAddress ?? null,
                userAgent: session.userAgent ?? null,
              });
            } catch (error) {
              options.logger.error(
                { err: error },
                "failed to record auth.session_created audit event",
              );
            }
          },
        },
        delete: {
          after: async (session) => {
            try {
              await auditRepo.record(options.prisma, {
                actorUserId: session.userId,
                actorSessionId: session.id,
                action: "auth.session_deleted",
                targetType: "session",
                targetId: session.id,
              });
            } catch (error) {
              options.logger.error(
                { err: error },
                "failed to record auth.session_deleted audit event",
              );
            }
          },
        },
      },
    },
  });
}

export type BuckItAuth = ReturnType<typeof createBuckItAuth>;

export interface RequestMetadata {
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
  requestId?: string | null | undefined;
}

/**
 * Resolves and validates the authenticated actor from request headers using better-auth.
 * Enforces active user status server-side even if a session cookie still exists.
 */
export async function resolveActorFromHeaders(
  auth: BuckItAuth,
  prisma: BuckItPrismaClient,
  headers: Headers,
  meta: RequestMetadata = {},
): Promise<AuthenticatedActor> {
  const result = await auth.api.getSession({ headers });
  if (!result || !result.session || !result.user) {
    throw new UnauthorizedError("Authentication required");
  }

  const dbUser = await prisma.user.findUnique({
    where: { id: result.user.id },
    select: { id: true, email: true, name: true, status: true },
  });
  if (!dbUser || dbUser.status !== "ACTIVE") {
    throw new ForbiddenError("Account is suspended or inactive");
  }

  const dbSession = await prisma.session.findUnique({
    where: { id: result.session.id },
    select: { id: true, expiresAt: true, activeOrganizationId: true },
  });
  if (!dbSession || dbSession.expiresAt <= new Date()) {
    throw new UnauthorizedError("Session expired or revoked");
  }

  return {
    userId: dbUser.id,
    sessionId: dbSession.id,
    email: dbUser.email,
    name: dbUser.name,
    activeOrganizationId: dbSession.activeOrganizationId,
    ipAddress: meta.ipAddress ?? null,
    userAgent: meta.userAgent ?? null,
    requestId: meta.requestId ?? null,
  };
}
