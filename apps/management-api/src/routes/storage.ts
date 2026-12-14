import type { BuckItPrismaClient } from "@buckit/db";
import type { UsageMeteringService } from "@buckit/metering";
import { BucketStorageService, StoragePolicyService } from "@buckit/storage";
import type { ActorResolver } from "./actor-middleware.js";
import type { ManagementApiInstance } from "./types.js";

export interface RegisterStorageRoutesOptions {
  prisma: BuckItPrismaClient;
  requireActor: ActorResolver;
  metering?: UsageMeteringService | undefined;
}

function headerString(val: string | string[] | undefined): string | undefined {
  if (Array.isArray(val)) return val[0];
  return val;
}

function mergeIdempotencyKey(
  body: unknown,
  idempotencyHeader: string | string[] | undefined,
): Record<string, unknown> {
  const base =
    body && typeof body === "object" && !Array.isArray(body)
      ? { ...(body as Record<string, unknown>) }
      : {};
  const hdr = headerString(idempotencyHeader);
  if (hdr !== undefined && base["idempotencyKey"] === undefined) {
    base["idempotencyKey"] = hdr;
  }
  return base;
}

export function registerStorageRoutes(
  app: ManagementApiInstance,
  options: RegisterStorageRoutesOptions,
): void {
  const policyService = new StoragePolicyService({ prisma: options.prisma });
  const storageService = new BucketStorageService({
    prisma: options.prisma,
    policyService,
    metering: options.metering,
  });

  // ── Storage Policies ──────────────────────────────────────────────────────

  app.get<{ Params: { orgId: string }; Querystring: { projectId?: string } }>(
    "/api/v1/orgs/:orgId/storage-policies",
    async (request) => {
      const actor = await options.requireActor(request);
      const policies = await policyService.listPolicies(
        actor,
        request.params.orgId,
        request.query?.projectId,
      );
      return { policies };
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/storage-policies",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      const policy = await policyService.createPolicy(actor, request.params.orgId, request.body);
      return reply.code(201).send({ policy });
    },
  );

  app.get<{ Params: { orgId: string; policyId: string } }>(
    "/api/v1/orgs/:orgId/storage-policies/:policyId",
    async (request) => {
      const actor = await options.requireActor(request);
      const policy = await policyService.getPolicy(
        actor,
        request.params.orgId,
        request.params.policyId,
      );
      return { policy };
    },
  );

  app.patch<{ Params: { orgId: string; policyId: string } }>(
    "/api/v1/orgs/:orgId/storage-policies/:policyId",
    async (request) => {
      const actor = await options.requireActor(request);
      const policy = await policyService.updatePolicy(
        actor,
        request.params.orgId,
        request.params.policyId,
        request.body,
      );
      return { policy };
    },
  );

  app.delete<{ Params: { orgId: string; policyId: string } }>(
    "/api/v1/orgs/:orgId/storage-policies/:policyId",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      await policyService.deletePolicy(actor, request.params.orgId, request.params.policyId);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { orgId: string; policyId: string } }>(
    "/api/v1/orgs/:orgId/storage-policies/:policyId/members",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      const policy = await policyService.addPolicyMember(
        actor,
        request.params.orgId,
        request.params.policyId,
        request.body,
      );
      return reply.code(201).send({ policy });
    },
  );

  app.patch<{ Params: { orgId: string; policyId: string; connectionId: string } }>(
    "/api/v1/orgs/:orgId/storage-policies/:policyId/members/:connectionId",
    async (request) => {
      const actor = await options.requireActor(request);
      const policy = await policyService.updatePolicyMember(
        actor,
        request.params.orgId,
        request.params.policyId,
        request.params.connectionId,
        request.body,
      );
      return { policy };
    },
  );

  app.delete<{ Params: { orgId: string; policyId: string; connectionId: string } }>(
    "/api/v1/orgs/:orgId/storage-policies/:policyId/members/:connectionId",
    async (request) => {
      const actor = await options.requireActor(request);
      const policy = await policyService.removePolicyMember(
        actor,
        request.params.orgId,
        request.params.policyId,
        request.params.connectionId,
      );
      return { policy };
    },
  );

  // ── Buckets ───────────────────────────────────────────────────────────────

  app.get<{ Params: { orgId: string }; Querystring: { projectId?: string } }>(
    "/api/v1/orgs/:orgId/buckets",
    async (request) => {
      const actor = await options.requireActor(request);
      const buckets = await storageService.listBuckets(
        actor,
        request.params.orgId,
        request.query?.projectId,
      );
      return { buckets };
    },
  );

  app.post<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/buckets", async (request, reply) => {
    const actor = await options.requireActor(request);
    const bucket = await storageService.createBucket(actor, request.params.orgId, request.body);
    return reply.code(201).send({ bucket });
  });

  app.get<{ Params: { orgId: string; bucketId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId",
    async (request) => {
      const actor = await options.requireActor(request);
      const bucket = await storageService.getBucket(
        actor,
        request.params.orgId,
        request.params.bucketId,
      );
      return { bucket };
    },
  );

  app.patch<{ Params: { orgId: string; bucketId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId",
    async (request) => {
      const actor = await options.requireActor(request);
      const bucket = await storageService.updateBucket(
        actor,
        request.params.orgId,
        request.params.bucketId,
        request.body,
      );
      return { bucket };
    },
  );

  app.delete<{ Params: { orgId: string; bucketId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      await storageService.deleteBucket(actor, request.params.orgId, request.params.bucketId);
      return reply.code(204).send();
    },
  );

  // ── Objects ───────────────────────────────────────────────────────────────

  app.get<{
    Params: { orgId: string; bucketId: string };
    Querystring: { prefix?: string; cursor?: string; limit?: string };
  }>("/api/v1/orgs/:orgId/buckets/:bucketId/objects", async (request) => {
    const actor = await options.requireActor(request);
    return storageService.listObjectsPage(
      actor,
      request.params.orgId,
      request.params.bucketId,
      request.query,
    );
  });

  app.get<{ Params: { orgId: string; bucketId: string }; Querystring: { key: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/object",
    async (request) => {
      const actor = await options.requireActor(request);
      const object = await storageService.getObject(
        actor,
        request.params.orgId,
        request.params.bucketId,
        request.query?.key ?? "",
      );
      return { object };
    },
  );

  app.delete<{ Params: { orgId: string; bucketId: string }; Querystring: { key: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/object",
    async (request) => {
      const actor = await options.requireActor(request);
      const object = await storageService.deleteObject(
        actor,
        request.params.orgId,
        request.params.bucketId,
        request.query?.key ?? "",
      );
      return { object };
    },
  );

  // ── Upload Operations & Transactional Placement ───────────────────────────

  app.get<{ Params: { orgId: string; bucketId: string; uploadId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/uploads/:uploadId",
    async (request) => {
      const actor = await options.requireActor(request);
      const upload = await storageService.getUploadOperation(
        actor,
        request.params.orgId,
        request.params.bucketId,
        request.params.uploadId,
      );
      return { upload };
    },
  );

  app.post<{ Params: { orgId: string; bucketId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/uploads",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      const payload = mergeIdempotencyKey(request.body, request.headers["idempotency-key"]);
      const res = await storageService.initiateUpload(
        actor,
        request.params.orgId,
        request.params.bucketId,
        payload,
      );
      return reply.code(res.replayed ? 200 : 201).send(res);
    },
  );

  app.post<{ Params: { orgId: string; bucketId: string; uploadId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/uploads/:uploadId/reserve",
    async (request) => {
      const actor = await options.requireActor(request);
      const payload = mergeIdempotencyKey(request.body, request.headers["idempotency-key"]);
      return storageService.reserveUploadPlacement(
        actor,
        request.params.orgId,
        request.params.bucketId,
        request.params.uploadId,
        payload,
      );
    },
  );

  app.post<{ Params: { orgId: string; bucketId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/uploads/reserve",
    async (request, reply) => {
      const actor = await options.requireActor(request);
      const payload = mergeIdempotencyKey(request.body, request.headers["idempotency-key"]);
      const res = await storageService.initiateAndReserveUpload(
        actor,
        request.params.orgId,
        request.params.bucketId,
        payload,
      );
      return reply.code(res.replayed ? 200 : 201).send(res);
    },
  );

  app.post<{ Params: { orgId: string; bucketId: string; uploadId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/uploads/:uploadId/uploading",
    async (request) => {
      const actor = await options.requireActor(request);
      const upload = await storageService.markUploadUploading(
        actor,
        request.params.orgId,
        request.params.bucketId,
        request.params.uploadId,
      );
      return { upload };
    },
  );

  app.post<{ Params: { orgId: string; bucketId: string; uploadId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/uploads/:uploadId/provider-stored",
    async (request) => {
      const actor = await options.requireActor(request);
      const upload = await storageService.markProviderStored(
        actor,
        request.params.orgId,
        request.params.bucketId,
        request.params.uploadId,
        request.body,
      );
      return { upload };
    },
  );

  app.post<{ Params: { orgId: string; bucketId: string; uploadId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/uploads/:uploadId/commit",
    async (request) => {
      const actor = await options.requireActor(request);
      const payload = mergeIdempotencyKey(request.body, request.headers["idempotency-key"]);
      return storageService.commitUpload(
        actor,
        request.params.orgId,
        request.params.bucketId,
        request.params.uploadId,
        payload,
      );
    },
  );

  app.post<{ Params: { orgId: string; bucketId: string; uploadId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/uploads/:uploadId/rollback",
    async (request) => {
      const actor = await options.requireActor(request);
      const upload = await storageService.failOrRollbackUpload(
        actor,
        request.params.orgId,
        request.params.bucketId,
        request.params.uploadId,
        request.body,
      );
      return { upload };
    },
  );

  app.post<{ Params: { orgId: string; bucketId: string; uploadId: string } }>(
    "/api/v1/orgs/:orgId/buckets/:bucketId/uploads/:uploadId/reconcile",
    async (request) => {
      const actor = await options.requireActor(request);
      return storageService.resolveReconciliation(
        actor,
        request.params.orgId,
        request.params.bucketId,
        request.params.uploadId,
        request.body,
      );
    },
  );
}
