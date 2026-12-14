import { z } from "zod";

const optionalNullableBigIntSchema = z.preprocess((val) => {
  if (val === undefined) return undefined;
  if (val === null || val === "") return null;
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isInteger(val) && val >= 0) return BigInt(val);
  if (typeof val === "string" && /^\d+$/.test(val.trim())) return BigInt(val.trim());
  return val;
}, z.bigint().min(0n).nullable().optional());

const optionalNullableIntSchema = z.preprocess((val) => {
  if (val === undefined) return undefined;
  if (val === null || val === "") return null;
  if (typeof val === "number") return val;
  if (typeof val === "string" && /^\d+$/.test(val.trim())) return Number(val.trim());
  return val;
}, z.number().int().min(0).nullable().optional());

export const planSlugSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/, "Slug must use lowercase alphanumeric and hyphens");

export const createPlanInputSchema = z.object({
  slug: planSlugSchema,
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500).nullable().optional(),
  isActive: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  isPublic: z.boolean().default(true),
  maxStorageBytes: optionalNullableBigIntSchema,
  maxMonthlyIngressBytes: optionalNullableBigIntSchema,
  maxMonthlyEgressBytes: optionalNullableBigIntSchema,
  maxMonthlyRequests: optionalNullableBigIntSchema,
  maxBuckets: optionalNullableIntSchema,
  maxProviderConnections: optionalNullableIntSchema,
  maxAccessKeys: optionalNullableIntSchema,
  hardQuotaEnforcement: z.boolean().default(true),
});

export const updatePlanInputSchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    isActive: z.boolean().optional(),
    isDefault: z.boolean().optional(),
    isPublic: z.boolean().optional(),
    maxStorageBytes: optionalNullableBigIntSchema,
    maxMonthlyIngressBytes: optionalNullableBigIntSchema,
    maxMonthlyEgressBytes: optionalNullableBigIntSchema,
    maxMonthlyRequests: optionalNullableBigIntSchema,
    maxBuckets: optionalNullableIntSchema,
    maxProviderConnections: optionalNullableIntSchema,
    maxAccessKeys: optionalNullableIntSchema,
    hardQuotaEnforcement: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: "At least one plan property must be provided",
  });

export const assignOrgPlanAdminInputSchema = z.object({
  planId: z.string().uuid("planId must be a valid UUID"),
  customMaxStorageBytes: optionalNullableBigIntSchema,
  customMaxMonthlyIngressBytes: optionalNullableBigIntSchema,
  customMaxMonthlyEgressBytes: optionalNullableBigIntSchema,
  customMaxMonthlyRequests: optionalNullableBigIntSchema,
  customMaxBuckets: optionalNullableIntSchema,
  customMaxProviderConnections: optionalNullableIntSchema,
  customMaxAccessKeys: optionalNullableIntSchema,
  customHardQuotaEnforcement: z.boolean().nullable().optional(),
  billingAdapterKey: z.string().trim().min(1).max(64).optional(),
  billingState: z.enum(["TRIALING", "ACTIVE", "PAST_DUE", "CANCELED"]).optional(),
  externalCustomerRef: z.string().trim().max(255).nullable().optional(),
  externalSubscriptionRef: z.string().trim().max(255).nullable().optional(),
});

export const selectOrgPlanInputSchema = z.object({
  planId: z.string().uuid("planId must be a valid UUID"),
});

export const usageGranularitySchema = z.enum(["HOURLY", "DAILY", "MONTHLY"]);

export const listUsageEventsQuerySchema = z.object({
  eventType: z
    .enum([
      "STORAGE_DELTA",
      "INGRESS_BYTES",
      "EGRESS_BYTES",
      "REQUEST",
      "PROVIDER_STORAGE_DELTA",
      "PROVIDER_INGRESS_BYTES",
      "PROVIDER_EGRESS_BYTES",
    ])
    .optional(),
  providerConnectionId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

export const listUsageAggregatesQuerySchema = z.object({
  granularity: usageGranularitySchema.default("DAILY"),
  limit: z.coerce.number().int().min(1).max(365).default(30),
});

export const reconcileUsageInputSchema = z.object({
  granularity: usageGranularitySchema.default("MONTHLY"),
  autoRepair: z.boolean().default(false),
});
