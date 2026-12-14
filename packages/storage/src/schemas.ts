import { z } from "zod";

const BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const IPV4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const POLICY_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{1,78}[a-zA-Z0-9]$/;

export const bucketNameSchema = z
  .string()
  .trim()
  .min(3, "Bucket name must be at least 3 characters")
  .max(63, "Bucket name must be at most 63 characters")
  .regex(
    BUCKET_NAME_REGEX,
    "Bucket name must use lowercase alphanumeric characters and hyphens, starting and ending with alphanumeric characters",
  )
  .refine((val) => !val.includes("--") || !val.startsWith("xn--"), {
    message: "Bucket name uses a reserved prefix",
  })
  .refine((val) => !IPV4_REGEX.test(val), {
    message: "Bucket name must not be formatted as an IPv4 address",
  });

export const objectKeySchema = z
  .string()
  .min(1, "Object key cannot be empty")
  .refine((val) => Buffer.byteLength(val, "utf8") <= 1024, {
    message: "Object key must be at most 1024 UTF-8 bytes",
  })
  .refine((val) => !val.includes("\0"), {
    message: "Object key must not contain NUL bytes",
  });

export const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1, "Idempotency-Key cannot be empty")
  .max(255, "Idempotency-Key must be at most 255 characters");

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
  z.bigint().min(1n, "Value must be greater than zero"),
);

const positiveVersionBigIntSchema = positiveBigIntSchema;

export const storagePolicyModeSchema = z.enum([
  "PINNED_PROVIDER",
  "PREFERRED_POOL",
  "PREFERRED_PROVIDER_GROUP",
]);

export const allocationPolicySchema = z.enum(["MOST_AVAILABLE", "ROUND_ROBIN", "PRIORITY"]);
export const policyMemberStatusSchema = z.enum(["ACTIVE", "DRAINING", "DISABLED"]);
export const placementFailurePolicySchema = z.enum(["FAIL_FAST", "FALLBACK_TO_SECONDARY"]);

export const policyGroupMemberInputSchema = z.object({
  providerConnectionId: z.string().uuid("providerConnectionId must be a valid UUID"),
  priority: z.coerce.number().int().min(1).max(10000).default(100),
  weight: z.coerce.number().int().min(1).max(1000).default(1),
  isPreferred: z.boolean().default(true),
});

export const updatePolicyGroupMemberInputSchema = z
  .object({
    priority: z.coerce.number().int().min(1).max(10000).optional(),
    weight: z.coerce.number().int().min(1).max(1000).optional(),
    isPreferred: z.boolean().optional(),
    status: policyMemberStatusSchema.optional(),
  })
  .refine(
    (data) =>
      data.priority !== undefined ||
      data.weight !== undefined ||
      data.isPreferred !== undefined ||
      data.status !== undefined,
    { message: "At least one updatable field is required" },
  );

export const createStoragePolicyInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(POLICY_NAME_REGEX, "Policy name contains unsupported characters"),
    description: z.string().trim().max(500).nullable().optional(),
    projectId: z.string().uuid("projectId must be a valid UUID").nullable().optional(),
    isDefault: z.boolean().default(false),
    mode: storagePolicyModeSchema,
    allocationPolicy: allocationPolicySchema.default("MOST_AVAILABLE"),
    pinnedProviderConnectionId: z
      .string()
      .uuid("pinnedProviderConnectionId must be a valid UUID")
      .nullable()
      .optional(),
    preferredPoolId: z.string().uuid("preferredPoolId must be a valid UUID").nullable().optional(),
    quotaStaleAfterSeconds: z.coerce.number().int().min(60).max(86400).default(3600),
    minFreeReserveBytes: nonNegativeBigIntSchema.default(0n),
    allowStaleQuota: z.boolean().default(false),
    failurePolicy: placementFailurePolicySchema.optional(),
    members: z.array(policyGroupMemberInputSchema).max(100).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.mode === "PINNED_PROVIDER" && data.failurePolicy === "FALLBACK_TO_SECONDARY") {
      ctx.addIssue({
        code: "custom",
        path: ["failurePolicy"],
        message: "PINNED_PROVIDER policies must use FAIL_FAST failurePolicy",
      });
    }
    if (data.mode === "PINNED_PROVIDER" && !data.pinnedProviderConnectionId) {
      ctx.addIssue({
        code: "custom",
        path: ["pinnedProviderConnectionId"],
        message: "pinnedProviderConnectionId is required when mode is PINNED_PROVIDER",
      });
    }
    if (data.mode === "PREFERRED_POOL" && !data.preferredPoolId) {
      ctx.addIssue({
        code: "custom",
        path: ["preferredPoolId"],
        message: "preferredPoolId is required when mode is PREFERRED_POOL",
      });
    }
    if (data.mode === "PREFERRED_PROVIDER_GROUP" && (!data.members || data.members.length === 0)) {
      ctx.addIssue({
        code: "custom",
        path: ["members"],
        message: "At least one member is required when mode is PREFERRED_PROVIDER_GROUP",
      });
    }
  });

export const updateStoragePolicyInputSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(POLICY_NAME_REGEX, "Policy name contains unsupported characters")
      .optional(),
    description: z.string().trim().max(500).nullable().optional(),
    isDefault: z.boolean().optional(),
    allocationPolicy: allocationPolicySchema.optional(),
    pinnedProviderConnectionId: z
      .string()
      .uuid("pinnedProviderConnectionId must be a valid UUID")
      .nullable()
      .optional(),
    preferredPoolId: z.string().uuid("preferredPoolId must be a valid UUID").nullable().optional(),
    quotaStaleAfterSeconds: z.coerce.number().int().min(60).max(86400).optional(),
    minFreeReserveBytes: nonNegativeBigIntSchema.optional(),
    allowStaleQuota: z.boolean().optional(),
    failurePolicy: placementFailurePolicySchema.optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.description !== undefined ||
      data.isDefault !== undefined ||
      data.allocationPolicy !== undefined ||
      data.pinnedProviderConnectionId !== undefined ||
      data.preferredPoolId !== undefined ||
      data.quotaStaleAfterSeconds !== undefined ||
      data.minFreeReserveBytes !== undefined ||
      data.allowStaleQuota !== undefined ||
      data.failurePolicy !== undefined,
    { message: "At least one updatable field is required" },
  );

export const createBucketInputSchema = z.object({
  name: bucketNameSchema,
  projectId: z.string().uuid("projectId must be a valid UUID"),
  defaultStoragePolicyId: z
    .string()
    .uuid("defaultStoragePolicyId must be a valid UUID")
    .nullable()
    .optional(),
});

export const updateBucketInputSchema = z.object({
  defaultStoragePolicyId: z
    .string()
    .uuid("defaultStoragePolicyId must be a valid UUID")
    .nullable()
    .optional(),
});

const safeMetadataRecordSchema = z
  .record(z.string().min(1).max(128), z.string().max(2048))
  .default({});

export const initiateUploadInputSchema = z.object({
  key: objectKeySchema,
  expectedBytes: nonNegativeBigIntSchema,
  contentType: z.string().trim().min(1).max(255).default("application/octet-stream"),
  metadata: safeMetadataRecordSchema,
  storagePolicyId: z.string().uuid("storagePolicyId must be a valid UUID").nullable().optional(),
  expectedVersion: positiveVersionBigIntSchema.nullable().optional(),
  ifNoneMatch: z.boolean().default(false),
  idempotencyKey: idempotencyKeySchema.optional(),
});

export const reserveUploadInputSchema = z.object({
  storagePolicyId: z.string().uuid("storagePolicyId must be a valid UUID").nullable().optional(),
  ttlSeconds: z.coerce.number().int().min(30).max(86400).default(900),
  allowStaleQuota: z.boolean().optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

export const segmentUploadReportSchema = z.object({
  segmentIndex: z.coerce.number().int().min(0).default(0),
  remoteObjectKey: z.string().trim().min(1).max(1024).optional(),
  remoteFileId: z.string().trim().min(1).max(512).optional(),
  remoteEtag: z.string().trim().min(1).max(255).optional(),
  checksumSha256: z
    .string()
    .trim()
    .regex(/^[a-fA-F0-9]{64}$/, "checksumSha256 must be a 64-character hex string")
    .optional(),
  sizeBytes: nonNegativeBigIntSchema.optional(),
});

export const markProviderStoredInputSchema = z
  .object({
    segments: z.array(segmentUploadReportSchema).min(1).max(1000).optional(),
    remoteObjectKey: z.string().trim().min(1).max(1024).optional(),
    remoteFileId: z.string().trim().min(1).max(512).optional(),
    remoteEtag: z.string().trim().min(1).max(255).optional(),
    checksumSha256: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{64}$/, "checksumSha256 must be a 64-character hex string")
      .optional(),
    actualBytes: nonNegativeBigIntSchema.optional(),
  })
  .refine(
    (data) =>
      (data.segments !== undefined && data.segments.length > 0) ||
      data.remoteObjectKey !== undefined ||
      data.remoteFileId !== undefined,
    {
      message:
        "At least one remote segment reference (remoteObjectKey or remoteFileId) is required",
    },
  );

export const commitUploadInputSchema = z.object({
  actualBytes: nonNegativeBigIntSchema.optional(),
  etag: z.string().trim().min(1).max(255).optional(),
  checksumSha256: z
    .string()
    .trim()
    .regex(/^[a-fA-F0-9]{64}$/, "checksumSha256 must be a 64-character hex string")
    .optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

export const rollbackUploadInputSchema = z.object({
  reasonCode: z.string().trim().min(1).max(100).default("UPLOAD_ABORTED"),
  reasonMessage: z.string().trim().min(1).max(500).default("Upload operation rolled back"),
  remoteWriteOccurred: z.boolean().default(false),
  remoteCleanedUp: z.boolean().default(false),
});

export const resolveReconciliationInputSchema = z
  .object({
    resolution: z.enum(["CLEANUP_CONFIRMED", "COMPLETE_COMMIT"]),
    actualBytes: nonNegativeBigIntSchema.optional(),
    etag: z.string().trim().min(1).max(255).optional(),
    checksumSha256: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{64}$/, "checksumSha256 must be a 64-character hex string")
      .optional(),
    reasonMessage: z.string().trim().min(1).max(500).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.resolution === "CLEANUP_CONFIRMED" && !data.reasonMessage) {
      // Optional, default provided in service
    }
    void ctx;
  });

export const listObjectsQuerySchema = z.object({
  prefix: z.string().max(1024).optional(),
  cursor: z.string().max(1024).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});
