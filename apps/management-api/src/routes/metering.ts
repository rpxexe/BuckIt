import type { BuckItPrismaClient } from "@buckit/db";
import { BillingAdapterRegistry, PlanService, UsageMeteringService } from "@buckit/metering";
import type { ActorResolver } from "./actor-middleware.js";
import type { ManagementApiInstance } from "./types.js";

export interface RegisterMeteringRoutesOptions {
  prisma: BuckItPrismaClient;
  requireActor: ActorResolver;
  planService?: PlanService | undefined;
  meteringService?: UsageMeteringService | undefined;
  billingRegistry?: BillingAdapterRegistry | undefined;
}

export function registerMeteringRoutes(
  app: ManagementApiInstance,
  options: RegisterMeteringRoutesOptions,
): void {
  const billingRegistry = options.billingRegistry ?? new BillingAdapterRegistry();
  const planService =
    options.planService ??
    new PlanService({
      prisma: options.prisma,
      billingRegistry,
    });
  const metering =
    options.meteringService ??
    new UsageMeteringService({
      prisma: options.prisma,
      planService,
    });

  // ── Public Plan Catalog & Vendor-Agnostic Billing Adapters ──────────────────

  app.get("/api/v1/plans", async (request) => {
    await options.requireActor(request);
    const plans = await planService.listPublicPlans();
    return { plans };
  });

  app.get("/api/v1/billing/adapters", async (request) => {
    await options.requireActor(request);
    return {
      adapters: billingRegistry.list().map((adapter) => ({
        providerKey: adapter.providerKey,
        displayName: adapter.displayName,
      })),
    };
  });

  // ── Organization Plan & Usage Views ─────────────────────────────────────────

  app.get<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/plan", async (request) => {
    const actor = await options.requireActor(request);
    const plan = await planService.getOrganizationPlan(actor, request.params.orgId);
    return { plan };
  });

  app.post<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/plan", async (request) => {
    const actor = await options.requireActor(request);
    const plan = await planService.selectOrganizationPlan(
      actor,
      request.params.orgId,
      request.body,
    );
    return { plan };
  });

  app.get<{ Params: { orgId: string } }>("/api/v1/orgs/:orgId/usage", async (request) => {
    const actor = await options.requireActor(request);
    return metering.getOrganizationUsageSummary(actor, request.params.orgId);
  });

  app.get<{
    Params: { orgId: string };
    Querystring: { eventType?: string; providerConnectionId?: string; limit?: string };
  }>("/api/v1/orgs/:orgId/usage/events", async (request) => {
    const actor = await options.requireActor(request);
    const events = await metering.listOrganizationUsageEvents(actor, request.params.orgId, {
      ...(request.query?.eventType ? { eventType: request.query.eventType } : {}),
      ...(request.query?.providerConnectionId
        ? { providerConnectionId: request.query.providerConnectionId }
        : {}),
      ...(request.query?.limit ? { limit: request.query.limit } : {}),
    });
    return { events };
  });

  app.get<{
    Params: { orgId: string };
    Querystring: { granularity?: string; limit?: string };
  }>("/api/v1/orgs/:orgId/usage/aggregates", async (request) => {
    const actor = await options.requireActor(request);
    return metering.listOrganizationUsageAggregates(actor, request.params.orgId, {
      ...(request.query?.granularity ? { granularity: request.query.granularity } : {}),
      ...(request.query?.limit ? { limit: request.query.limit } : {}),
    });
  });

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/usage/reconcile",
    async (request) => {
      const actor = await options.requireActor(request);
      const report = await metering.reconcileOrganization(
        actor,
        request.params.orgId,
        request.body,
      );
      return { report };
    },
  );

  // ── Platform Admin Plan & Custom Limit Routes ───────────────────────────────

  app.get("/api/v1/admin/plans", async (request) => {
    const actor = await options.requireActor(request);
    const plans = await planService.listAllPlansAdmin(actor);
    return { plans };
  });

  app.post("/api/v1/admin/plans", async (request, reply) => {
    const actor = await options.requireActor(request);
    const plan = await planService.createPlanAdmin(actor, request.body);
    return reply.code(201).send({ plan });
  });

  app.patch<{ Params: { planId: string } }>("/api/v1/admin/plans/:planId", async (request) => {
    const actor = await options.requireActor(request);
    const plan = await planService.updatePlanAdmin(actor, request.params.planId, request.body);
    return { plan };
  });

  app.put<{ Params: { orgId: string } }>("/api/v1/admin/orgs/:orgId/plan", async (request) => {
    const actor = await options.requireActor(request);
    const plan = await planService.assignOrganizationPlanAdmin(
      actor,
      request.params.orgId,
      request.body,
    );
    return { plan };
  });
}
