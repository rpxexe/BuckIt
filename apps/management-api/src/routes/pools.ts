import type { KeyManagementProvider } from "@buckit/crypto";
import type { BuckItPrismaClient } from "@buckit/db";
import { driveRefreshRequestedEvent, type BuckItInngestClient } from "@buckit/inngest-events";
import type { BuckItLogger } from "@buckit/logger";
import {
  ProviderConnectionService,
  StoragePoolService,
  type GoogleDriveTransport,
  type GoogleOAuthConfig,
} from "@buckit/providers";
import type { ActorResolver } from "./actor-middleware.js";
import type { ManagementApiInstance } from "./types.js";

export interface RegisterPoolRoutesOptions {
  prisma: BuckItPrismaClient;
  kms: KeyManagementProvider;
  logger: BuckItLogger;
  requireActor: ActorResolver;
  googleOAuthConfig?: GoogleOAuthConfig | undefined;
  googleTransport?: GoogleDriveTransport | undefined;
  inngest?: BuckItInngestClient | undefined;
}

export function registerPoolRoutes(
  app: ManagementApiInstance,
  options: RegisterPoolRoutesOptions,
): void {
  const poolService = new StoragePoolService({ prisma: options.prisma });
  const providerService = new ProviderConnectionService({
    prisma: options.prisma,
    kms: options.kms,
    logger: options.logger,
    googleOAuthConfig: options.googleOAuthConfig,
    googleTransport: options.googleTransport,
  });

  app.get<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/pools", async (request) => {
    const actor = await options.requireActor(request);
    const pools = await poolService.listPools(actor, request.params.orgId);
    return { pools };
  });

  app.post<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/pools", async (request, reply) => {
    const actor = await options.requireActor(request);
    const pool = await poolService.createPool(actor, request.params.orgId, request.body);
    return reply.code(201).send({ pool });
  });

  app.get<{ Params: { orgId: string; poolId: string } }>(
    "/api/v1/orgs/:orgId/pools/:poolId",
    async (request) => {
      const actor = await options.requireActor(request);
      const pool = await poolService.getPool(actor, request.params.orgId, request.params.poolId);
      return { pool };
    },
  );

  app.patch<{ Params: { orgId: string; poolId: string } }>(
    "/api/v1/orgs/:orgId/pools/:poolId",
    async (request) => {
      const actor = await options.requireActor(request);
      const pool = await poolService.updatePool(
        actor,
        request.params.orgId,
        request.params.poolId,
        request.body,
      );
      return { pool };
    },
  );

  app.delete<{ Params: { orgId: string; poolId: string } }>(
    "/api/v1/orgs/:orgId/pools/:poolId",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      await poolService.deletePool(actor, request.params.orgId, request.params.poolId);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { orgId: string; poolId: string } }>(
    "/api/v1/orgs/:orgId/pools/:poolId/members",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      const pool = await poolService.addMember(
        actor,
        request.params.orgId,
        request.params.poolId,
        request.body,
      );
      return reply.code(201).send({ pool });
    },
  );

  app.patch<{ Params: { orgId: string; poolId: string; connectionId: string } }>(
    "/api/v1/orgs/:orgId/pools/:poolId/members/:connectionId",
    async (request) => {
      const actor = await options.requireActor(request);
      const pool = await poolService.updateMember(
        actor,
        request.params.orgId,
        request.params.poolId,
        request.params.connectionId,
        request.body,
      );
      return { pool };
    },
  );

  app.delete<{ Params: { orgId: string; poolId: string; connectionId: string } }>(
    "/api/v1/orgs/:orgId/pools/:poolId/members/:connectionId",
    async (request) => {
      const actor = await options.requireActor(request);
      const pool = await poolService.removeMember(
        actor,
        request.params.orgId,
        request.params.poolId,
        request.params.connectionId,
      );
      return { pool };
    },
  );

  app.post<{ Params: { orgId: string; poolId: string }; Body: { mode?: "sync" | "async" } }>(
    "/api/v1/orgs/:orgId/pools/:poolId/refresh",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      const pool = await poolService.getPool(actor, request.params.orgId, request.params.poolId);
      const mode = request.body?.mode ?? (options.inngest ? "async" : "sync");

      if (mode === "async" && options.inngest) {
        const activeMembers = pool.members.filter(
          (m) => m.connection.status !== "DISCONNECTED" && m.connection.status !== "PENDING_OAUTH",
        );
        if (activeMembers.length > 0) {
          await options.inngest.send(
            activeMembers.map((m) =>
              driveRefreshRequestedEvent.create({
                organizationId: pool.organizationId,
                connectionId: m.providerConnectionId,
                reason: "pool_refresh",
              }),
            ),
          );
        }
        return reply.code(202).send({
          queuedCount: activeMembers.length,
          mode: "async",
          poolId: pool.id,
        });
      }

      const results: Array<{
        connectionId: string;
        healthy: boolean;
        errorCode?: string | undefined;
      }> = [];
      for (const member of pool.members) {
        if (
          member.connection.status === "DISCONNECTED" ||
          member.connection.status === "PENDING_OAUTH"
        ) {
          continue;
        }
        try {
          const check = await providerService.checkProviderHealth(
            actor,
            pool.organizationId,
            member.providerConnectionId,
          );
          results.push({
            connectionId: member.providerConnectionId,
            healthy: check.healthy,
            ...(check.connection.lastErrorCode
              ? { errorCode: check.connection.lastErrorCode }
              : {}),
          });
        } catch (error) {
          results.push({
            connectionId: member.providerConnectionId,
            healthy: false,
            errorCode:
              error &&
              typeof error === "object" &&
              "code" in error &&
              typeof error.code === "string"
                ? error.code
                : "REFRESH_FAILED",
          });
        }
      }

      const refreshedPool = await poolService.getPool(
        actor,
        request.params.orgId,
        request.params.poolId,
      );
      return { mode: "sync", results, pool: refreshedPool };
    },
  );

  app.post<{ Params: { orgId: string; poolId: string } }>(
    "/api/v1/orgs/:orgId/pools/:poolId/allocate",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      const decision = await poolService.allocate(
        actor,
        request.params.orgId,
        request.params.poolId,
        request.body,
      );
      return reply.code(201).send(decision);
    },
  );

  app.post<{ Params: { orgId: string; poolId: string; reservationId: string } }>(
    "/api/v1/orgs/:orgId/pools/:poolId/reservations/:reservationId/release",
    async (request) => {
      const actor = await options.requireActor(request);
      const reservation = await poolService.releaseReservation(
        actor,
        request.params.orgId,
        request.params.poolId,
        request.params.reservationId,
      );
      return { reservation };
    },
  );
}
