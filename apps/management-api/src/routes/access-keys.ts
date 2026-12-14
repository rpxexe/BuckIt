import type { KeyManagementProvider } from "@buckit/crypto";
import { PERMISSIONS, type BuckItPrismaClient } from "@buckit/db";
import {
  MembershipRepository,
  S3AccessKeyService,
  requireActiveOrgMembership,
} from "@buckit/identity";
import type { UsageMeteringService } from "@buckit/metering";
import type { ActorResolver } from "./actor-middleware.js";
import type { ManagementApiInstance } from "./types.js";

export interface RegisterAccessKeyRoutesOptions {
  prisma: BuckItPrismaClient;
  kms: KeyManagementProvider;
  requireActor: ActorResolver;
  metering?: UsageMeteringService | undefined;
}

export function registerAccessKeyRoutes(
  app: ManagementApiInstance,
  options: RegisterAccessKeyRoutesOptions,
): void {
  const membershipRepo = new MembershipRepository();
  const accessKeyService = new S3AccessKeyService({
    prisma: options.prisma,
    kms: options.kms,
    membershipRepo,
  });

  app.get<{ Params: { orgId: string }; Querystring: { projectId?: string } }>(
    "/api/v1/orgs/:orgId/access-keys",
    async (request) => {
      const actor = await options.requireActor(request);
      const accessKeys = await accessKeyService.listAccessKeys(
        actor,
        request.params.orgId,
        request.query?.projectId,
      );
      return { accessKeys };
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/access-keys",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      if (options.metering) {
        const context = await requireActiveOrgMembership(
          options.prisma,
          membershipRepo,
          actor,
          request.params.orgId,
          PERMISSIONS.ACCESS_KEY_CREATE,
        );
        await options.metering.enforceResourceCountLimit({
          organizationId: context.organizationId,
          resource: "MAX_ACCESS_KEYS",
        });
      }
      const issued = await accessKeyService.createAccessKey(
        actor,
        request.params.orgId,
        request.body,
      );
      return reply.code(201).send(issued);
    },
  );

  app.get<{ Params: { orgId: string; keyId: string } }>(
    "/api/v1/orgs/:orgId/access-keys/:keyId",
    async (request) => {
      const actor = await options.requireActor(request);
      const accessKey = await accessKeyService.getAccessKey(
        actor,
        request.params.orgId,
        request.params.keyId,
      );
      return { accessKey };
    },
  );

  app.delete<{ Params: { orgId: string; keyId: string } }>(
    "/api/v1/orgs/:orgId/access-keys/:keyId",
    async (request) => {
      const actor = await options.requireActor(request);
      const accessKey = await accessKeyService.revokeAccessKey(
        actor,
        request.params.orgId,
        request.params.keyId,
      );
      return { accessKey };
    },
  );

  app.post<{ Params: { orgId: string; keyId: string } }>(
    "/api/v1/orgs/:orgId/access-keys/:keyId/rotate-key",
    async (request) => {
      const actor = await options.requireActor(request);
      const accessKey = await accessKeyService.rotateAccessKeyEncryption(
        actor,
        request.params.orgId,
        request.params.keyId,
      );
      return { accessKey };
    },
  );
}
