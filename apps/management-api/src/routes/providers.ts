import type { KeyManagementProvider } from "@buckit/crypto";
import type { BuckItPrismaClient } from "@buckit/db";
import type { BuckItLogger } from "@buckit/logger";
import {
  PROVIDER_CAPABILITIES,
  ProviderConnectionService,
  type GoogleDriveTransport,
  type GoogleOAuthConfig,
  type S3HealthTransport,
} from "@buckit/providers";
import type { ActorResolver } from "./actor-middleware.js";
import type { ManagementApiInstance } from "./types.js";

export interface RegisterProviderRoutesOptions {
  prisma: BuckItPrismaClient;
  kms: KeyManagementProvider;
  logger: BuckItLogger;
  requireActor: ActorResolver;
  googleOAuthConfig?: GoogleOAuthConfig | undefined;
  googleTransport?: GoogleDriveTransport | undefined;
  s3Transport?: S3HealthTransport | undefined;
}

export function registerProviderRoutes(
  app: ManagementApiInstance,
  options: RegisterProviderRoutesOptions,
): void {
  const service = new ProviderConnectionService({
    prisma: options.prisma,
    kms: options.kms,
    logger: options.logger,
    googleOAuthConfig: options.googleOAuthConfig,
    googleTransport: options.googleTransport,
    s3Transport: options.s3Transport,
  });

  app.get("/api/v1/providers/capabilities", async (request) => {
    await options.requireActor(request);
    return { capabilities: PROVIDER_CAPABILITIES };
  });

  app.get<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/providers", async (request) => {
    const actor = await options.requireActor(request);
    const providers = await service.listConnections(actor, request.params.orgId);
    return { providers };
  });

  app.get<{ Params: { orgId: string; providerId: string } }>(
    "/api/v1/orgs/:orgId/providers/:providerId",
    async (request) => {
      const actor = await options.requireActor(request);
      const provider = await service.getConnection(
        actor,
        request.params.orgId,
        request.params.providerId,
      );
      return { provider };
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/providers/s3",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      const provider = await service.createS3Connection(actor, request.params.orgId, request.body);
      return reply.code(201).send({ provider });
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/providers/google-drive/oauth/start",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      const result = await service.startGoogleDriveOAuth(actor, request.params.orgId, request.body);
      return reply.code(201).send(result);
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/providers/google-drive/oauth/callback",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      const provider = await service.completeGoogleDriveOAuth(
        actor,
        request.body,
        request.params.orgId,
      );
      return reply.code(201).send({ provider });
    },
  );

  app.get("/api/v1/providers/google-drive/oauth/callback", async (request) => {
    const actor = await options.requireActor(request);
    const provider = await service.completeGoogleDriveOAuth(actor, request.query);
    return { provider };
  });

  app.post<{ Params: { orgId: string; providerId: string } }>(
    "/api/v1/orgs/:orgId/providers/:providerId/health-check",
    async (request) => {
      const actor = await options.requireActor(request);
      return service.checkProviderHealth(actor, request.params.orgId, request.params.providerId);
    },
  );

  app.post<{ Params: { orgId: string; providerId: string } }>(
    "/api/v1/orgs/:orgId/providers/:providerId/refresh-token",
    async (request) => {
      const actor = await options.requireActor(request);
      const provider = await service.refreshGoogleDriveToken(
        actor,
        request.params.orgId,
        request.params.providerId,
      );
      return { provider };
    },
  );

  app.post<{ Params: { orgId: string; providerId: string } }>(
    "/api/v1/orgs/:orgId/providers/:providerId/rotate-key",
    async (request) => {
      const actor = await options.requireActor(request);
      const provider = await service.rotateConnectionKey(
        actor,
        request.params.orgId,
        request.params.providerId,
      );
      return { provider };
    },
  );

  app.delete<{ Params: { orgId: string; providerId: string } }>(
    "/api/v1/orgs/:orgId/providers/:providerId",
    async (request) => {
      const actor = await options.requireActor(request);
      const provider = await service.disconnectConnection(
        actor,
        request.params.orgId,
        request.params.providerId,
      );
      return { provider };
    },
  );
}
