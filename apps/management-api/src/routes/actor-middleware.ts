import type { BuckItPrismaClient } from "@buckit/db";
import {
  ForbiddenError,
  UnauthorizedError,
  resolveActorFromHeaders,
  type AuthenticatedActor,
  type BuckItAuth,
} from "@buckit/identity";
import type { FastifyRequest } from "fastify";

export type ActorResolver = (request: FastifyRequest) => Promise<AuthenticatedActor>;

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function toHeaders(raw: FastifyRequest["headers"]): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function assertTrustedOriginForCookieMutation(
  request: FastifyRequest,
  trustedOrigins: readonly string[],
): void {
  if (!MUTATING_METHODS.has(request.method)) {
    return;
  }
  const hasCookie = typeof request.headers.cookie === "string" && request.headers.cookie.length > 0;
  if (!hasCookie) {
    return;
  }
  const origin = request.headers.origin;
  if (typeof origin === "string" && origin.length > 0 && !trustedOrigins.includes(origin)) {
    throw new ForbiddenError("Untrusted request origin");
  }
}

export function createActorResolver(options: {
  prisma: BuckItPrismaClient;
  auth?: BuckItAuth | undefined;
  resolveActor?: ActorResolver | undefined;
  trustedOrigins?: readonly string[] | undefined;
}): ActorResolver {
  const trustedOrigins = options.trustedOrigins ?? [
    "http://localhost:3000",
    "http://localhost:3001",
  ];

  return async (request) => {
    assertTrustedOriginForCookieMutation(request, trustedOrigins);

    if (options.resolveActor) {
      return options.resolveActor(request);
    }
    if (!options.auth) {
      throw new UnauthorizedError("Authentication provider is not configured");
    }

    const userAgent =
      typeof request.headers["user-agent"] === "string" ? request.headers["user-agent"] : null;

    return resolveActorFromHeaders(options.auth, options.prisma, toHeaders(request.headers), {
      ipAddress: request.ip,
      userAgent,
      requestId: request.id,
    });
  };
}
