import { z } from "zod";
import { ValidationError } from "./errors.js";

const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{1,46}[a-z0-9])?$/;

export const uuidSchema = z.string().uuid("Must be a valid UUID");

export const slugSchema = z
  .string()
  .trim()
  .min(3, "Slug must be at least 3 characters")
  .max(48, "Slug must be at most 48 characters")
  .regex(SLUG_REGEX, "Slug must be lowercase alphanumeric with single hyphens");

export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .email("Must be a valid email address")
  .max(320);

export const roleKeySchema = z.enum(["OWNER", "ADMIN", "MEMBER", "READONLY"]);

export const createOrganizationInputSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(80),
  slug: slugSchema,
});

export const updateOrganizationInputSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(80).optional(),
  })
  .refine((data) => data.name !== undefined, {
    message: "At least one updatable field is required",
  });

export const addMemberInputSchema = z.object({
  email: emailSchema,
  roleKey: roleKeySchema,
});

export const updateMemberRoleInputSchema = z.object({
  roleKey: roleKeySchema,
});

export const createProjectInputSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(80),
  slug: slugSchema,
  description: z.string().trim().max(500).nullable().optional(),
});

export const updateProjectInputSchema = z
  .object({
    name: z.string().trim().min(2, "Name must be at least 2 characters").max(80).optional(),
    description: z.string().trim().max(500).nullable().optional(),
    status: z.enum(["ACTIVE", "ARCHIVED"]).optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined || data.description !== undefined || data.status !== undefined,
    { message: "At least one updatable field is required" },
  );

export const listAuditEventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  action: z.string().trim().min(1).max(100).optional(),
});

export const createS3AccessKeyInputSchema = z.object({
  name: z.string().trim().min(2, "Key name must be at least 2 characters").max(80),
  description: z.string().trim().max(500).nullable().optional(),
  projectId: uuidSchema.nullable().optional(),
  roleKey: roleKeySchema.default("MEMBER"),
  expiresAt: z.coerce
    .date()
    .refine((d) => d.getTime() > Date.now(), "expiresAt must be in the future")
    .nullable()
    .optional(),
});

export type CreateOrganizationInput = z.infer<typeof createOrganizationInputSchema>;
export type UpdateOrganizationInput = z.infer<typeof updateOrganizationInputSchema>;
export type AddMemberInput = z.infer<typeof addMemberInputSchema>;
export type UpdateMemberRoleInput = z.infer<typeof updateMemberRoleInputSchema>;
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectInputSchema>;
export type ListAuditEventsQuery = z.infer<typeof listAuditEventsQuerySchema>;
export type CreateS3AccessKeyInput = z.infer<typeof createS3AccessKeyInputSchema>;

export function validateInput<TSchema extends z.ZodType>(
  schema: TSchema,
  input: unknown,
): z.infer<TSchema> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationError(
      result.error.issues.map((issue) => ({
        path: issue.path.length > 0 ? issue.path.join(".") : "(root)",
        message: issue.message,
      })),
    );
  }
  return result.data;
}
