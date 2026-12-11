import { z } from "zod";

const POOL_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{1,78}[a-zA-Z0-9]$/;

export const poolAllocationPolicySchema = z.enum(["MOST_AVAILABLE", "ROUND_ROBIN", "PRIORITY"]);
export const storagePoolStatusSchema = z.enum(["ACTIVE", "PAUSED"]);
export const poolMemberStatusSchema = z.enum(["ACTIVE", "DRAINING", "DISABLED"]);

const nonNegativeBigIntSchema = z.preprocess(
  (val) => {
    if (typeof val === "bigint") return val;
    if (typeof val === "number" && Number.isInteger(val) && val >= 0) return BigInt(val);
    if (typeof val === "string" && /^\d+$/.test(val.trim())) return BigInt(val.trim());
    return val;
  },
  z.bigint().min(0n, "Value must be non-negative"),
);

const positiveBigIntSchema = z.preprocess(
  (val) => {
    if (typeof val === "bigint") return val;
    if (typeof val === "number" && Number.isInteger(val) && val > 0) return BigInt(val);
    if (typeof val === "string" && /^\d+$/.test(val.trim())) return BigInt(val.trim());
    return val;
  },
  z.bigint().min(1n, "requiredBytes must be greater than zero"),
);

export const addPoolMemberInputSchema = z.object({
  providerConnectionId: z.string().uuid("providerConnectionId must be a valid UUID"),
  priority: z.coerce.number().int().min(1).max(10000).default(100),
  weight: z.coerce.number().int().min(1).max(1000).default(1),
});

export const createPoolInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(POOL_NAME_REGEX, "Pool name contains unsupported characters"),
  projectId: z.string().uuid("projectId must be a valid UUID").nullable().optional(),
  allocationPolicy: poolAllocationPolicySchema.default("MOST_AVAILABLE"),
  quotaStaleAfterSeconds: z.coerce.number().int().min(60).max(86400).default(3600),
  minFreeReserveBytes: nonNegativeBigIntSchema.default(0n),
  members: z.array(addPoolMemberInputSchema).max(100).optional(),
});

export const updatePoolInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(POOL_NAME_REGEX, "Pool name contains unsupported characters")
      .optional(),
    allocationPolicy: poolAllocationPolicySchema.optional(),
    status: storagePoolStatusSchema.optional(),
    quotaStaleAfterSeconds: z.coerce.number().int().min(60).max(86400).optional(),
    minFreeReserveBytes: nonNegativeBigIntSchema.optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.allocationPolicy !== undefined ||
      data.status !== undefined ||
      data.quotaStaleAfterSeconds !== undefined ||
      data.minFreeReserveBytes !== undefined,
    { message: "At least one updatable field is required" },
  );

export const updatePoolMemberInputSchema = z
  .object({
    priority: z.coerce.number().int().min(1).max(10000).optional(),
    weight: z.coerce.number().int().min(1).max(1000).optional(),
    status: poolMemberStatusSchema.optional(),
  })
  .refine(
    (data) => data.priority !== undefined || data.weight !== undefined || data.status !== undefined,
    { message: "At least one updatable field is required" },
  );

export const allocateFromPoolInputSchema = z.object({
  requiredBytes: positiveBigIntSchema,
  allowStaleQuota: z.boolean().default(false),
  ttlSeconds: z.coerce.number().int().min(30).max(86400).default(900),
  purpose: z.string().trim().min(1).max(64).default("allocation"),
});

export type CreatePoolInput = z.infer<typeof createPoolInputSchema>;
export type UpdatePoolInput = z.infer<typeof updatePoolInputSchema>;
export type AddPoolMemberInput = z.infer<typeof addPoolMemberInputSchema>;
export type UpdatePoolMemberInput = z.infer<typeof updatePoolMemberInputSchema>;
export type AllocateFromPoolInput = z.infer<typeof allocateFromPoolInputSchema>;
