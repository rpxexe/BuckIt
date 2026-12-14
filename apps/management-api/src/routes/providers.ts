import type { KeyManagementProvider } from "@buckit/crypto";
import { PERMISSIONS, type BuckItPrismaClient } from "@buckit/db";
import {
  MembershipRepository,
  requireActiveOrgMembership,
  type AuthenticatedActor,
} from "@buckit/identity";
import type { BuckItLogger } from "@buckit/logger";
import type { UsageMeteringService } from "@buckit/metering";
import {
  PROVIDER_CAPABILITIES,
  ProviderConnectionService,
  type GoogleDriveTransport,
  type GoogleOAuthConfig,
  type S3HealthTransport,
} from "@buckit/providers";
import { getS3CompatibilityMatrix } from "@buckit/s3-protocol";
import type { AlertService, TelemetryRegistry } from "@buckit/telemetry";
import type { ActorResolver } from "./actor-middleware.js";
import type { ManagementApiInstance } from "./types.js";

export interface RegisterProviderRoutesOptions {
  prisma: BuckItPrismaClient;
  kms: KeyManagementProvider;
  logger: BuckItLogger;
  requireActor: ActorResolver;
  metering?: UsageMeteringService | undefined;
  trustedOrigins?: readonly string[] | undefined;
  googleOAuthConfig?: GoogleOAuthConfig | undefined;
  googleTransport?: GoogleDriveTransport | undefined;
  s3Transport?: S3HealthTransport | undefined;
  allowPrivateEndpoints?: boolean | undefined;
  alerts?: AlertService | undefined;
  metrics?: TelemetryRegistry | undefined;
}

function acceptsHtml(acceptHeader: string | undefined): boolean {
  return typeof acceptHeader === "string" && acceptHeader.toLowerCase().includes("text/html");
}

function resolveDashboardOrigin(
  trustedOrigins: readonly string[] | undefined,
  requestHost: string | undefined,
): string {
  const candidates = (trustedOrigins ?? ["http://localhost:3000"])
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter((origin) => origin.length > 0);
  if (candidates.length === 0) {
    return "http://localhost:3000";
  }
  if (requestHost) {
    const nonApiOrigin = candidates.find((origin) => {
      try {
        return new URL(origin).host !== requestHost;
      } catch {
        return false;
      }
    });
    if (nonApiOrigin) {
      return nonApiOrigin;
    }
  }
  return candidates[0]!;
}

export function registerProviderRoutes(
  app: ManagementApiInstance,
  options: RegisterProviderRoutesOptions,
): void {
  const membershipRepo = new MembershipRepository();
  const service = new ProviderConnectionService({
    prisma: options.prisma,
    kms: options.kms,
    logger: options.logger,
    membershipRepo,
    googleOAuthConfig: options.googleOAuthConfig,
    googleTransport: options.googleTransport,
    s3Transport: options.s3Transport,
    allowPrivateEndpoints: options.allowPrivateEndpoints,
    alerts: options.alerts,
    metrics: options.metrics,
  });

  const enforceProviderQuota = async (actor: AuthenticatedActor, orgId: string): Promise<void> => {
    if (!options.metering) return;
    const context = await requireActiveOrgMembership(
      options.prisma,
      membershipRepo,
      actor,
      orgId,
      PERMISSIONS.PROVIDER_CREATE,
    );
    await options.metering.enforceResourceCountLimit({
      organizationId: context.organizationId,
      resource: "MAX_PROVIDER_CONNECTIONS",
    });
  };

  app.get("/api/v1/providers/capabilities", async (request) => {
    await options.requireActor(request);
    return { capabilities: PROVIDER_CAPABILITIES };
  });

  app.get("/api/v1/s3/compatibility", () => {
    return getS3CompatibilityMatrix();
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
      await enforceProviderQuota(actor, request.params.orgId);
      const provider = await service.createS3Connection(actor, request.params.orgId, request.body);
      return reply.code(201).send({ provider });
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/providers/aws-s3",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      await enforceProviderQuota(actor, request.params.orgId);
      const provider = await service.createAwsS3Connection(
        actor,
        request.params.orgId,
        request.body,
      );
      return reply.code(201).send({ provider });
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/providers/cloudflare-r2",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      await enforceProviderQuota(actor, request.params.orgId);
      const provider = await service.createCloudflareR2Connection(
        actor,
        request.params.orgId,
        request.body,
      );
      return reply.code(201).send({ provider });
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/providers/minio",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      await enforceProviderQuota(actor, request.params.orgId);
      const provider = await service.createMinioConnection(
        actor,
        request.params.orgId,
        request.body,
      );
      return reply.code(201).send({ provider });
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/providers/google-drive/oauth/start",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      await enforceProviderQuota(actor, request.params.orgId);
      const result = await service.startGoogleDriveOAuth(actor, request.params.orgId, request.body);
      return reply.code(201).send(result);
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/providers/google-drive/oauth/callback",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      await enforceProviderQuota(actor, request.params.orgId);
      const provider = await service.completeGoogleDriveOAuth(
        actor,
        request.body,
        request.params.orgId,
      );
      return reply.code(201).send({ provider });
    },
  );

  app.get("/api/v1/providers/google-drive/oauth/callback", async (request, reply) => {
    const isBrowser = acceptsHtml(request.headers.accept);
    if (!isBrowser) {
      const actor = await options.requireActor(request);
      const provider = await service.completeGoogleDriveOAuth(actor, request.query);
      return { provider };
    }

    const dashboardOrigin = resolveDashboardOrigin(
      options.trustedOrigins,
      request.headers.host,
    );
    const query = (request.query ?? {}) as Record<string, unknown>;
    const oauthError = typeof query["error"] === "string" ? query["error"] : undefined;
    if (oauthError) {
      const description =
        typeof query["error_description"] === "string" && query["error_description"].length > 0
          ? query["error_description"]
          : `Google authorization failed (${oauthError})`;
      return reply.redirect(
        `${dashboardOrigin}/providers?oauth=error&message=${encodeURIComponent(description)}`,
      );
    }

    try {
      const actor = await options.requireActor(request);
      const provider = await service.completeGoogleDriveOAuth(actor, request.query);
      return reply.redirect(
        `${dashboardOrigin}/providers?oauth=success&provider=${encodeURIComponent(provider.name)}`,
      );
    } catch (error) {
      const message =
        error instanceof Error && error.message.length > 0
          ? error.message
          : "Failed to complete Google Drive authorization";
      return reply.redirect(
        `${dashboardOrigin}/providers?oauth=error&message=${encodeURIComponent(message)}`,
      );
    }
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
