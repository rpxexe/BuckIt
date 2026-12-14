import {
  PERMISSIONS,
  type BillingSubscriptionState,
  type BuckItPrismaClient,
  type OrganizationPlanAssignment,
  type Plan,
} from "@buckit/db";
import {
  AuditEventRepository,
  ConflictError,
  ForbiddenError,
  MembershipRepository,
  NotFoundError,
  ValidationError,
  auditActorFields,
  isPrismaUniqueViolation,
  requireActiveOrgMembership,
  runInTransaction,
  uuidSchema,
  validateInput,
  type AuthenticatedActor,
  type DbClient,
} from "@buckit/identity";
import { BillingAdapterRegistry } from "./billing-adapter.js";
import {
  assignOrgPlanAdminInputSchema,
  createPlanInputSchema,
  selectOrgPlanInputSchema,
  updatePlanInputSchema,
} from "./schemas.js";

export interface EffectiveOrganizationLimits {
  planId: string | null;
  planSlug: string;
  planName: string;
  maxStorageBytes: bigint | null;
  maxMonthlyIngressBytes: bigint | null;
  maxMonthlyEgressBytes: bigint | null;
  maxMonthlyRequests: bigint | null;
  maxBuckets: number | null;
  maxProviderConnections: number | null;
  maxAccessKeys: number | null;
  hardQuotaEnforcement: boolean;
  billingAdapterKey: string;
  billingState: BillingSubscriptionState;
  hasCustomOverrides: boolean;
}

export interface SanitizedPlan {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  isActive: boolean;
  isDefault: boolean;
  isPublic: boolean;
  maxStorageBytes: string | null;
  maxMonthlyIngressBytes: string | null;
  maxMonthlyEgressBytes: string | null;
  maxMonthlyRequests: string | null;
  maxBuckets: number | null;
  maxProviderConnections: number | null;
  maxAccessKeys: number | null;
  hardQuotaEnforcement: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface SanitizedEffectivePlan {
  planId: string | null;
  planSlug: string;
  planName: string;
  maxStorageBytes: string | null;
  maxMonthlyIngressBytes: string | null;
  maxMonthlyEgressBytes: string | null;
  maxMonthlyRequests: string | null;
  maxBuckets: number | null;
  maxProviderConnections: number | null;
  maxAccessKeys: number | null;
  hardQuotaEnforcement: boolean;
  billingAdapterKey: string;
  billingState: BillingSubscriptionState;
  hasCustomOverrides: boolean;
}

export function toSanitizedPlan(plan: Plan): SanitizedPlan {
  return {
    id: plan.id,
    slug: plan.slug,
    name: plan.name,
    description: plan.description,
    isActive: plan.isActive,
    isDefault: plan.isDefault,
    isPublic: plan.isPublic,
    maxStorageBytes: plan.maxStorageBytes !== null ? plan.maxStorageBytes.toString() : null,
    maxMonthlyIngressBytes:
      plan.maxMonthlyIngressBytes !== null ? plan.maxMonthlyIngressBytes.toString() : null,
    maxMonthlyEgressBytes:
      plan.maxMonthlyEgressBytes !== null ? plan.maxMonthlyEgressBytes.toString() : null,
    maxMonthlyRequests:
      plan.maxMonthlyRequests !== null ? plan.maxMonthlyRequests.toString() : null,
    maxBuckets: plan.maxBuckets,
    maxProviderConnections: plan.maxProviderConnections,
    maxAccessKeys: plan.maxAccessKeys,
    hardQuotaEnforcement: plan.hardQuotaEnforcement,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

export function toSanitizedEffectivePlan(eff: EffectiveOrganizationLimits): SanitizedEffectivePlan {
  return {
    planId: eff.planId,
    planSlug: eff.planSlug,
    planName: eff.planName,
    maxStorageBytes: eff.maxStorageBytes !== null ? eff.maxStorageBytes.toString() : null,
    maxMonthlyIngressBytes:
      eff.maxMonthlyIngressBytes !== null ? eff.maxMonthlyIngressBytes.toString() : null,
    maxMonthlyEgressBytes:
      eff.maxMonthlyEgressBytes !== null ? eff.maxMonthlyEgressBytes.toString() : null,
    maxMonthlyRequests: eff.maxMonthlyRequests !== null ? eff.maxMonthlyRequests.toString() : null,
    maxBuckets: eff.maxBuckets,
    maxProviderConnections: eff.maxProviderConnections,
    maxAccessKeys: eff.maxAccessKeys,
    hardQuotaEnforcement: eff.hardQuotaEnforcement,
    billingAdapterKey: eff.billingAdapterKey,
    billingState: eff.billingState,
    hasCustomOverrides: eff.hasCustomOverrides,
  };
}

type AssignmentWithPlan = OrganizationPlanAssignment & { plan: Plan };

function mergePlanAndOverrides(assignment: AssignmentWithPlan): EffectiveOrganizationLimits {
  const { plan } = assignment;
  const hasCustomOverrides =
    assignment.customMaxStorageBytes !== null ||
    assignment.customMaxMonthlyIngressBytes !== null ||
    assignment.customMaxMonthlyEgressBytes !== null ||
    assignment.customMaxMonthlyRequests !== null ||
    assignment.customMaxBuckets !== null ||
    assignment.customMaxProviderConnections !== null ||
    assignment.customMaxAccessKeys !== null ||
    assignment.customHardQuotaEnforcement !== null;

  return {
    planId: plan.id,
    planSlug: plan.slug,
    planName: plan.name,
    maxStorageBytes:
      assignment.customMaxStorageBytes !== null
        ? assignment.customMaxStorageBytes
        : plan.maxStorageBytes,
    maxMonthlyIngressBytes:
      assignment.customMaxMonthlyIngressBytes !== null
        ? assignment.customMaxMonthlyIngressBytes
        : plan.maxMonthlyIngressBytes,
    maxMonthlyEgressBytes:
      assignment.customMaxMonthlyEgressBytes !== null
        ? assignment.customMaxMonthlyEgressBytes
        : plan.maxMonthlyEgressBytes,
    maxMonthlyRequests:
      assignment.customMaxMonthlyRequests !== null
        ? assignment.customMaxMonthlyRequests
        : plan.maxMonthlyRequests,
    maxBuckets:
      assignment.customMaxBuckets !== null ? assignment.customMaxBuckets : plan.maxBuckets,
    maxProviderConnections:
      assignment.customMaxProviderConnections !== null
        ? assignment.customMaxProviderConnections
        : plan.maxProviderConnections,
    maxAccessKeys:
      assignment.customMaxAccessKeys !== null ? assignment.customMaxAccessKeys : plan.maxAccessKeys,
    hardQuotaEnforcement:
      assignment.customHardQuotaEnforcement !== null
        ? assignment.customHardQuotaEnforcement
        : plan.hardQuotaEnforcement,
    billingAdapterKey: assignment.billingAdapterKey,
    billingState: assignment.billingState,
    hasCustomOverrides,
  };
}

const UNLIMITED_FALLBACK_PLAN: EffectiveOrganizationLimits = {
  planId: null,
  planSlug: "unassigned",
  planName: "Unassigned Default",
  maxStorageBytes: null,
  maxMonthlyIngressBytes: null,
  maxMonthlyEgressBytes: null,
  maxMonthlyRequests: null,
  maxBuckets: null,
  maxProviderConnections: null,
  maxAccessKeys: null,
  hardQuotaEnforcement: true,
  billingAdapterKey: "none",
  billingState: "ACTIVE",
  hasCustomOverrides: false,
};

export class PlanService {
  private readonly prisma: BuckItPrismaClient;
  private readonly membershipRepo: MembershipRepository;
  private readonly auditRepo: AuditEventRepository;
  private readonly billingRegistry: BillingAdapterRegistry;

  constructor(deps: {
    prisma: BuckItPrismaClient;
    membershipRepo?: MembershipRepository | undefined;
    auditRepo?: AuditEventRepository | undefined;
    billingRegistry?: BillingAdapterRegistry | undefined;
  }) {
    this.prisma = deps.prisma;
    this.membershipRepo = deps.membershipRepo ?? new MembershipRepository();
    this.auditRepo = deps.auditRepo ?? new AuditEventRepository();
    this.billingRegistry = deps.billingRegistry ?? new BillingAdapterRegistry();
  }

  private async assertPlatformAdmin(actor: AuthenticatedActor): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { isPlatformAdmin: true, status: true },
    });
    if (!user || user.status !== "ACTIVE" || !user.isPlatformAdmin) {
      throw new ForbiddenError("Platform administrator privileges required");
    }
  }

  async listPublicPlans(): Promise<SanitizedPlan[]> {
    const plans = await this.prisma.plan.findMany({
      where: { isActive: true, isPublic: true },
      orderBy: [{ isDefault: "desc" }, { maxStorageBytes: "asc" }],
    });
    return plans.map((p) => toSanitizedPlan(p));
  }

  async listAllPlansAdmin(actor: AuthenticatedActor): Promise<SanitizedPlan[]> {
    await this.assertPlatformAdmin(actor);
    const plans = await this.prisma.plan.findMany({
      orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
    });
    return plans.map((p) => toSanitizedPlan(p));
  }

  async createPlanAdmin(actor: AuthenticatedActor, rawInput: unknown): Promise<SanitizedPlan> {
    await this.assertPlatformAdmin(actor);
    const input = validateInput(createPlanInputSchema, rawInput);

    try {
      const created = await runInTransaction(this.prisma, async (tx) => {
        if (input.isDefault) {
          await tx.plan.updateMany({
            where: { isDefault: true },
            data: { isDefault: false },
          });
        }
        const plan = await tx.plan.create({
          data: {
            slug: input.slug,
            name: input.name,
            description: input.description ?? null,
            isActive: input.isActive,
            isDefault: input.isDefault,
            isPublic: input.isPublic,
            maxStorageBytes: input.maxStorageBytes ?? null,
            maxMonthlyIngressBytes: input.maxMonthlyIngressBytes ?? null,
            maxMonthlyEgressBytes: input.maxMonthlyEgressBytes ?? null,
            maxMonthlyRequests: input.maxMonthlyRequests ?? null,
            maxBuckets: input.maxBuckets ?? null,
            maxProviderConnections: input.maxProviderConnections ?? null,
            maxAccessKeys: input.maxAccessKeys ?? null,
            hardQuotaEnforcement: input.hardQuotaEnforcement,
          },
        });
        await this.auditRepo.record(tx, {
          ...auditActorFields(actor),
          action: "plan.created",
          targetType: "plan",
          targetId: plan.id,
          metadata: { slug: plan.slug, name: plan.name, isDefault: plan.isDefault },
        });
        return plan;
      });
      return toSanitizedPlan(created);
    } catch (error) {
      if (isPrismaUniqueViolation(error)) {
        throw new ConflictError(`A plan with slug '${input.slug}' already exists`);
      }
      throw error;
    }
  }

  async updatePlanAdmin(
    actor: AuthenticatedActor,
    planId: string,
    rawInput: unknown,
  ): Promise<SanitizedPlan> {
    await this.assertPlatformAdmin(actor);
    const validPlanId = validateInput(uuidSchema, planId);
    const input = validateInput(updatePlanInputSchema, rawInput);

    const updated = await runInTransaction(this.prisma, async (tx) => {
      const existing = await tx.plan.findUnique({ where: { id: validPlanId } });
      if (!existing) {
        throw new NotFoundError("Plan not found");
      }

      if (input.isDefault === true) {
        await tx.plan.updateMany({
          where: { isDefault: true, id: { not: validPlanId } },
          data: { isDefault: false },
        });
      }

      const plan = await tx.plan.update({
        where: { id: validPlanId },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
          ...(input.isPublic !== undefined ? { isPublic: input.isPublic } : {}),
          ...(input.maxStorageBytes !== undefined
            ? { maxStorageBytes: input.maxStorageBytes }
            : {}),
          ...(input.maxMonthlyIngressBytes !== undefined
            ? { maxMonthlyIngressBytes: input.maxMonthlyIngressBytes }
            : {}),
          ...(input.maxMonthlyEgressBytes !== undefined
            ? { maxMonthlyEgressBytes: input.maxMonthlyEgressBytes }
            : {}),
          ...(input.maxMonthlyRequests !== undefined
            ? { maxMonthlyRequests: input.maxMonthlyRequests }
            : {}),
          ...(input.maxBuckets !== undefined ? { maxBuckets: input.maxBuckets } : {}),
          ...(input.maxProviderConnections !== undefined
            ? { maxProviderConnections: input.maxProviderConnections }
            : {}),
          ...(input.maxAccessKeys !== undefined ? { maxAccessKeys: input.maxAccessKeys } : {}),
          ...(input.hardQuotaEnforcement !== undefined
            ? { hardQuotaEnforcement: input.hardQuotaEnforcement }
            : {}),
        },
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        action: "plan.updated",
        targetType: "plan",
        targetId: plan.id,
        metadata: { slug: plan.slug },
      });

      return plan;
    });

    return toSanitizedPlan(updated);
  }

  async getOrganizationEffectivePlanInTx(
    db: DbClient | BuckItPrismaClient,
    organizationId: string,
  ): Promise<EffectiveOrganizationLimits> {
    const assignment = await db.organizationPlanAssignment.findUnique({
      where: { organizationId },
      include: { plan: true },
    });
    if (assignment) {
      return mergePlanAndOverrides(assignment);
    }

    const defaultPlan = await db.plan.findFirst({
      where: { isDefault: true, isActive: true },
      orderBy: { createdAt: "asc" },
    });
    if (defaultPlan) {
      return {
        planId: defaultPlan.id,
        planSlug: defaultPlan.slug,
        planName: defaultPlan.name,
        maxStorageBytes: defaultPlan.maxStorageBytes,
        maxMonthlyIngressBytes: defaultPlan.maxMonthlyIngressBytes,
        maxMonthlyEgressBytes: defaultPlan.maxMonthlyEgressBytes,
        maxMonthlyRequests: defaultPlan.maxMonthlyRequests,
        maxBuckets: defaultPlan.maxBuckets,
        maxProviderConnections: defaultPlan.maxProviderConnections,
        maxAccessKeys: defaultPlan.maxAccessKeys,
        hardQuotaEnforcement: defaultPlan.hardQuotaEnforcement,
        billingAdapterKey: "none",
        billingState: "ACTIVE",
        hasCustomOverrides: false,
      };
    }

    return UNLIMITED_FALLBACK_PLAN;
  }

  async getOrganizationPlan(
    actor: AuthenticatedActor,
    organizationId: string,
  ): Promise<SanitizedEffectivePlan> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PLAN_READ,
    );
    const effective = await this.getOrganizationEffectivePlanInTx(
      this.prisma,
      context.organizationId,
    );
    return toSanitizedEffectivePlan(effective);
  }

  async assignOrganizationPlanAdmin(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<SanitizedEffectivePlan> {
    await this.assertPlatformAdmin(actor);
    const validOrgId = validateInput(uuidSchema, organizationId);
    const input = validateInput(assignOrgPlanAdminInputSchema, rawInput);

    const org = await this.prisma.organization.findUnique({ where: { id: validOrgId } });
    if (!org) {
      throw new NotFoundError("Organization not found");
    }
    const plan = await this.prisma.plan.findUnique({ where: { id: input.planId } });
    if (!plan) {
      throw new NotFoundError("Plan not found");
    }

    const adapterKey = input.billingAdapterKey ?? "none";
    const adapter = this.billingRegistry.get(adapterKey);
    if (!adapter) {
      throw new ValidationError([
        {
          path: "billingAdapterKey",
          message: `Billing adapter '${adapterKey}' is not registered`,
        },
      ]);
    }

    const customer = await adapter.ensureCustomer({
      organizationId: org.id,
      organizationName: org.name,
      organizationSlug: org.slug,
    });
    const sub = await adapter.syncSubscription({
      organizationId: org.id,
      planSlug: plan.slug,
      planName: plan.name,
      externalCustomerRef: input.externalCustomerRef ?? customer.externalCustomerRef,
      externalSubscriptionRef: input.externalSubscriptionRef,
    });

    const saved = await runInTransaction(this.prisma, async (tx) => {
      const assignment = await tx.organizationPlanAssignment.upsert({
        where: { organizationId: org.id },
        update: {
          planId: plan.id,
          ...(input.customMaxStorageBytes !== undefined
            ? { customMaxStorageBytes: input.customMaxStorageBytes }
            : {}),
          ...(input.customMaxMonthlyIngressBytes !== undefined
            ? { customMaxMonthlyIngressBytes: input.customMaxMonthlyIngressBytes }
            : {}),
          ...(input.customMaxMonthlyEgressBytes !== undefined
            ? { customMaxMonthlyEgressBytes: input.customMaxMonthlyEgressBytes }
            : {}),
          ...(input.customMaxMonthlyRequests !== undefined
            ? { customMaxMonthlyRequests: input.customMaxMonthlyRequests }
            : {}),
          ...(input.customMaxBuckets !== undefined
            ? { customMaxBuckets: input.customMaxBuckets }
            : {}),
          ...(input.customMaxProviderConnections !== undefined
            ? { customMaxProviderConnections: input.customMaxProviderConnections }
            : {}),
          ...(input.customMaxAccessKeys !== undefined
            ? { customMaxAccessKeys: input.customMaxAccessKeys }
            : {}),
          ...(input.customHardQuotaEnforcement !== undefined
            ? { customHardQuotaEnforcement: input.customHardQuotaEnforcement }
            : {}),
          billingAdapterKey: sub.adapterKey,
          billingState: input.billingState ?? sub.state,
          externalCustomerRef: sub.externalCustomerRef,
          externalSubscriptionRef: sub.externalSubscriptionRef,
          currentPeriodStart: sub.currentPeriodStart,
          currentPeriodEnd: sub.currentPeriodEnd,
          assignedById: actor.userId,
        },
        create: {
          organizationId: org.id,
          planId: plan.id,
          customMaxStorageBytes: input.customMaxStorageBytes ?? null,
          customMaxMonthlyIngressBytes: input.customMaxMonthlyIngressBytes ?? null,
          customMaxMonthlyEgressBytes: input.customMaxMonthlyEgressBytes ?? null,
          customMaxMonthlyRequests: input.customMaxMonthlyRequests ?? null,
          customMaxBuckets: input.customMaxBuckets ?? null,
          customMaxProviderConnections: input.customMaxProviderConnections ?? null,
          customMaxAccessKeys: input.customMaxAccessKeys ?? null,
          customHardQuotaEnforcement: input.customHardQuotaEnforcement ?? null,
          billingAdapterKey: sub.adapterKey,
          billingState: input.billingState ?? sub.state,
          externalCustomerRef: sub.externalCustomerRef,
          externalSubscriptionRef: sub.externalSubscriptionRef,
          currentPeriodStart: sub.currentPeriodStart,
          currentPeriodEnd: sub.currentPeriodEnd,
          assignedById: actor.userId,
        },
        include: { plan: true },
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: org.id,
        action: "plan.admin_assigned",
        targetType: "organization_plan_assignment",
        targetId: assignment.id,
        metadata: {
          planId: plan.id,
          planSlug: plan.slug,
          billingAdapterKey: assignment.billingAdapterKey,
        },
      });

      return assignment;
    });

    return toSanitizedEffectivePlan(mergePlanAndOverrides(saved));
  }

  async selectOrganizationPlan(
    actor: AuthenticatedActor,
    organizationId: string,
    rawInput: unknown,
  ): Promise<SanitizedEffectivePlan> {
    const context = await requireActiveOrgMembership(
      this.prisma,
      this.membershipRepo,
      actor,
      organizationId,
      PERMISSIONS.PLAN_MANAGE,
    );
    const input = validateInput(selectOrgPlanInputSchema, rawInput);

    const plan = await this.prisma.plan.findUnique({ where: { id: input.planId } });
    if (!plan || !plan.isActive || !plan.isPublic) {
      throw new NotFoundError("Public active plan not found");
    }

    const existingAssignment = await this.prisma.organizationPlanAssignment.findUnique({
      where: { organizationId: context.organizationId },
    });
    const adapterKey = existingAssignment?.billingAdapterKey ?? "none";
    const adapter = this.billingRegistry.get(adapterKey) ?? this.billingRegistry.get("none")!;
    const sub = await adapter.syncSubscription({
      organizationId: context.organizationId,
      planSlug: plan.slug,
      planName: plan.name,
      externalCustomerRef: existingAssignment?.externalCustomerRef,
      externalSubscriptionRef: existingAssignment?.externalSubscriptionRef,
    });

    const saved = await runInTransaction(this.prisma, async (tx) => {
      const assignment = await tx.organizationPlanAssignment.upsert({
        where: { organizationId: context.organizationId },
        update: {
          planId: plan.id,
          // Switching plans via org self-service clears stale admin custom overrides unless kept by platform admin
          customMaxStorageBytes: null,
          customMaxMonthlyIngressBytes: null,
          customMaxMonthlyEgressBytes: null,
          customMaxMonthlyRequests: null,
          customMaxBuckets: null,
          customMaxProviderConnections: null,
          customMaxAccessKeys: null,
          customHardQuotaEnforcement: null,
          billingState: sub.state,
          externalCustomerRef: sub.externalCustomerRef,
          externalSubscriptionRef: sub.externalSubscriptionRef,
          currentPeriodStart: sub.currentPeriodStart,
          currentPeriodEnd: sub.currentPeriodEnd,
          assignedById: actor.userId,
        },
        create: {
          organizationId: context.organizationId,
          planId: plan.id,
          billingAdapterKey: sub.adapterKey,
          billingState: sub.state,
          externalCustomerRef: sub.externalCustomerRef,
          externalSubscriptionRef: sub.externalSubscriptionRef,
          currentPeriodStart: sub.currentPeriodStart,
          currentPeriodEnd: sub.currentPeriodEnd,
          assignedById: actor.userId,
        },
        include: { plan: true },
      });

      await this.auditRepo.record(tx, {
        ...auditActorFields(actor),
        organizationId: context.organizationId,
        action: "plan.selected",
        targetType: "organization_plan_assignment",
        targetId: assignment.id,
        metadata: { planId: plan.id, planSlug: plan.slug },
      });

      return assignment;
    });

    return toSanitizedEffectivePlan(mergePlanAndOverrides(saved));
  }
}
