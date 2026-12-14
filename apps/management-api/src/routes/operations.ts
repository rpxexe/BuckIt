import { PERMISSIONS, type BuckItPrismaClient } from "@buckit/db";
import {
  MembershipRepository,
  NotFoundError,
  requireActiveOrgMembership,
  validateInput,
} from "@buckit/identity";
import {
  reconciliationRunRequestedEvent,
  type BuckItInngestClient,
} from "@buckit/inngest-events";
import type { ReconciliationService } from "@buckit/storage";
import type { AlertService } from "@buckit/telemetry";
import { z } from "zod";
import type { ActorResolver } from "./actor-middleware.js";
import type { ManagementApiInstance } from "./types.js";

const deadLetterResolveBodySchema = z.object({
  action: z.enum(["RETRY", "MARK_RESOLVED", "DISMISS"]),
  note: z.string().trim().max(500).optional(),
});

const runReconciliationBodySchema = z.object({
  scope: z
    .enum([
      "all",
      "incomplete_uploads",
      "orphans",
      "abandoned_multiparts",
      "dead_letters",
      "reservations",
    ])
    .default("all"),
  async: z.boolean().default(false),
});

const acknowledgeAlertBodySchema = z.object({
  status: z.enum(["ACKNOWLEDGED", "RESOLVED"]).default("ACKNOWLEDGED"),
});

export interface RegisterOperationsRoutesOptions {
  prisma: BuckItPrismaClient;
  requireActor: ActorResolver;
  reconciliationService?: ReconciliationService | undefined;
  alerts?: AlertService | undefined;
  inngest?: BuckItInngestClient | undefined;
}

export function registerOperationsRoutes(
  app: ManagementApiInstance,
  options: RegisterOperationsRoutesOptions,
): void {
  const membershipRepo = new MembershipRepository();

  app.get<{
    Params: { orgId: string };
    Querystring: { status?: string; limit?: string };
  }>("/api/v1/orgs/:orgId/reconciliation/dead-letters", async (request) => {
    const actor = await options.requireActor(request);
    const context = await requireActiveOrgMembership(
      options.prisma,
      membershipRepo,
      actor,
      request.params.orgId,
      PERMISSIONS.AUDIT_READ,
    );
    if (!options.reconciliationService) {
      return { deadLetters: [] };
    }
    const rawStatus = request.query.status?.trim();
    const status =
      rawStatus === "RETRYING" ||
      rawStatus === "PENDING_REVIEW" ||
      rawStatus === "RESOLVED" ||
      rawStatus === "DISMISSED"
        ? (rawStatus)
        : undefined;
    const limit = request.query.limit ? Number.parseInt(request.query.limit, 10) : 50;
    const deadLetters = await options.reconciliationService.listDeadLetters({
      organizationId: context.organizationId,
      status,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    return { deadLetters };
  });

  app.post<{ Params: { orgId: string; id: string } }>(
    "/api/v1/orgs/:orgId/reconciliation/dead-letters/:id/resolve",
    async (request) => {
      const actor = await options.requireActor(request);
      const context = await requireActiveOrgMembership(
        options.prisma,
        membershipRepo,
        actor,
        request.params.orgId,
        PERMISSIONS.PROVIDER_UPDATE,
      );
      if (!options.reconciliationService) {
        throw new NotFoundError("Reconciliation service is not configured");
      }
      const body = validateInput(deadLetterResolveBodySchema, request.body ?? {});
      const deadLetter = await options.reconciliationService.resolveDeadLetter({
        organizationId: context.organizationId,
        deadLetterId: request.params.id,
        action: body.action,
        actor,
        note: body.note,
      });
      return { deadLetter };
    },
  );

  app.post<{ Params: { orgId: string } }>(
    "/api/v1/orgs/:orgId/reconciliation/run",
    async (request) => {
      const actor = await options.requireActor(request);
      const context = await requireActiveOrgMembership(
        options.prisma,
        membershipRepo,
        actor,
        request.params.orgId,
        PERMISSIONS.PROVIDER_UPDATE,
      );
      const body = validateInput(runReconciliationBodySchema, request.body ?? {});

      if (body.async && options.inngest) {
        await options.inngest.send(
          reconciliationRunRequestedEvent.create({
            organizationId: context.organizationId,
            scope: body.scope,
            requestedByUserId: actor.userId,
          }),
        );
        return { queued: true, scope: body.scope };
      }

      if (!options.reconciliationService) {
        throw new NotFoundError("Reconciliation service is not configured");
      }

      const summary = await options.reconciliationService.runFullReconciliation({
        organizationId: context.organizationId,
      });
      return { queued: false, scope: body.scope, summary };
    },
  );

  app.get<{
    Params: { orgId: string };
    Querystring: { status?: string; limit?: string };
  }>("/api/v1/orgs/:orgId/alerts", async (request) => {
    const actor = await options.requireActor(request);
    const context = await requireActiveOrgMembership(
      options.prisma,
      membershipRepo,
      actor,
      request.params.orgId,
      PERMISSIONS.AUDIT_READ,
    );
    if (!options.alerts) {
      return { alerts: [] };
    }
    const rawStatus = request.query.status?.trim();
    const status =
      rawStatus === "OPEN" || rawStatus === "ACKNOWLEDGED" || rawStatus === "RESOLVED"
        ? (rawStatus)
        : undefined;
    const limit = request.query.limit ? Number.parseInt(request.query.limit, 10) : 50;
    const alerts = await options.alerts.listAlerts({
      organizationId: context.organizationId,
      status,
      limit: Number.isFinite(limit) ? limit : 50,
    });
    return { alerts };
  });

  app.post<{ Params: { orgId: string; id: string } }>(
    "/api/v1/orgs/:orgId/alerts/:id/acknowledge",
    async (request) => {
      const actor = await options.requireActor(request);
      const context = await requireActiveOrgMembership(
        options.prisma,
        membershipRepo,
        actor,
        request.params.orgId,
        PERMISSIONS.PROVIDER_UPDATE,
      );
      if (!options.alerts) {
        throw new NotFoundError("Alert service is not configured");
      }
      const body = validateInput(acknowledgeAlertBodySchema, request.body ?? {});
      const updated = await options.alerts.transitionAlert({
        id: request.params.id,
        organizationId: context.organizationId,
        status: body.status,
        actorUserId: actor.userId,
      });
      if (!updated) {
        throw new NotFoundError("Operational alert not found");
      }
      return { alert: updated };
    },
  );
}
