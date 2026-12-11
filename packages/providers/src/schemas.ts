import { ValidationError } from "@buckit/identity";
import { z } from "zod";

const BLOCKED_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "fd00:ec2::254",
  "0.0.0.0",
]);

const S3_BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const CONNECTION_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9 ._-]{1,78}[a-zA-Z0-9]$/;

export function isSafeEndpointUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  if (BLOCKED_HOSTS.has(hostname) || hostname.startsWith("169.254.")) {
    return false;
  }

  return true;
}

export const safeEndpointSchema = z
  .string()
  .trim()
  .url("Endpoint must be a valid URL")
  .max(512)
  .refine(isSafeEndpointUrl, "Endpoint URL is invalid or points to a blocked metadata address");

export const s3PublicConfigSchema = z.object({
  endpoint: safeEndpointSchema,
  region: z.string().trim().min(1).max(64),
  bucket: z
    .string()
    .trim()
    .min(3)
    .max(63)
    .regex(S3_BUCKET_NAME_REGEX, "Bucket name must follow S3 naming conventions"),
  forcePathStyle: z.boolean().default(true),
  accessKeyIdPreview: z.string().min(1),
});

export const s3CredentialsSchema = z.object({
  accessKeyId: z.string().trim().min(3).max(128),
  secretAccessKey: z.string().min(8).max(256),
});

export const googleDrivePublicConfigSchema = z.object({
  googleAccountEmail: z.string().email().optional(),
  googleAccountSub: z.string().min(1).optional(),
  scopes: z.array(z.string()).default([]),
});

export const googleDriveCredentialsSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  scope: z.string().optional(),
  tokenType: z.string().optional(),
});

export const createS3CompatibleInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(CONNECTION_NAME_REGEX, "Connection name contains unsupported characters"),
  projectId: z.string().uuid("projectId must be a valid UUID").nullable().optional(),
  endpoint: safeEndpointSchema,
  region: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/i, "Region must be alphanumeric with hyphens"),
  bucket: z
    .string()
    .trim()
    .min(3)
    .max(63)
    .regex(S3_BUCKET_NAME_REGEX, "Bucket name must follow S3 naming conventions"),
  forcePathStyle: z.boolean().default(true),
  accessKeyId: z.string().trim().min(3, "Access key ID is too short").max(128),
  secretAccessKey: z.string().min(8, "Secret access key is too short").max(256),
  verifyOnCreate: z.boolean().default(true),
});

export const startGoogleDriveOAuthInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .regex(CONNECTION_NAME_REGEX, "Connection name contains unsupported characters"),
  projectId: z.string().uuid("projectId must be a valid UUID").nullable().optional(),
});

export const completeGoogleDriveOAuthInputSchema = z.object({
  code: z.string().trim().min(1, "Authorization code is required").max(2048),
  state: z.string().trim().min(16, "OAuth state is invalid").max(256),
});

export type S3PublicConfig = z.infer<typeof s3PublicConfigSchema>;
export type S3Credentials = z.infer<typeof s3CredentialsSchema>;
export type GoogleDrivePublicConfig = z.infer<typeof googleDrivePublicConfigSchema>;
export type GoogleDriveCredentials = z.infer<typeof googleDriveCredentialsSchema>;
export type CreateS3CompatibleInput = z.infer<typeof createS3CompatibleInputSchema>;
export type StartGoogleDriveOAuthInput = z.infer<typeof startGoogleDriveOAuthInputSchema>;
export type CompleteGoogleDriveOAuthInput = z.infer<typeof completeGoogleDriveOAuthInputSchema>;

export function maskSecretPreview(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) {
    return "****";
  }
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

export function validateProviderInput<TSchema extends z.ZodType>(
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
