import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { KeyManagementProvider } from "@buckit/crypto";
import { Prisma, type BuckItPrismaClient } from "@buckit/db";
import {
  AuditEventRepository,
  S3AccessKeyService,
  isPrismaUniqueViolation,
  runInTransaction,
  type S3AccessKeyPrincipal,
} from "@buckit/identity";
import type { BuckItLogger } from "@buckit/logger";
import {
  PlanQuotaExceededError,
  UsageMeteringService,
  classifyS3Operation,
} from "@buckit/metering";
import {
  DefaultGoogleDriveTransport,
  DefaultS3DataTransport,
  ProviderCredentialResolver,
  type GoogleDriveDataTransport,
  type GoogleDriveTransport,
  type GoogleOAuthConfig,
  type S3DataTransport,
} from "@buckit/providers";
import {
  S3ProtocolError,
  applyS3ResponseHeaders,
  buildCorsResponseHeaders,
  deriveSigV4SigningKey,
  evaluateBucketPolicy,
  evaluateCorsRequest,
  parseAndValidateBucketPolicyJson,
  parseCorsConfigurationXml,
  parseCreateBucketConfigurationXml,
  parseLifecycleConfigurationXml,
  parsePathStyleS3Request,
  parseSigV4Request,
  parseVersioningConfigurationXml,
  s3ActionsForOperation,
  s3ResourcesForOperation,
  serializeCorsConfigurationXml,
  serializeLifecycleConfigurationXml,
  serializeListAllMyBucketsXml,
  serializeListBucketV1Xml,
  serializeListBucketV2Xml,
  serializeListVersionsResultXml,
  serializeLocationConstraintXml,
  serializeVersioningConfigurationXml,
  verifySigV4Request,
  writeS3ErrorResponse,
  writeS3XmlResponse,
  type BucketPolicyDocument,
  type CorsRule,
  type LifecycleRule,
  type ObjectVersionXmlEntry,
  type S3ObjectXmlEntry,
  type S3RequiredPermission,
} from "@buckit/s3-protocol";
import { ObjectDataPlaneService, StoragePolicyService } from "@buckit/storage";
import type { AlertService, RateLimiter, ServiceTelemetry } from "@buckit/telemetry";
import {
  handleAbortMultipartUpload,
  handleCompleteMultipartUpload,
  handleCreateMultipartUpload,
  handleDeleteObject,
  handleDeleteObjectTagging,
  handleGetObjectTagging,
  handleGetOrHeadObject,
  handleListParts,
  handlePutObject,
  handlePutObjectTagging,
  handleUploadPart,
  type ObjectOperationsContext,
} from "./object-operations.js";

const MAX_BUFFERED_XML_BYTES = 1024 * 1024; // 1 MiB cap for control-plane XML bodies

export interface S3GatewayHandlerOptions {
  prisma: BuckItPrismaClient;
  kms: KeyManagementProvider;
  logger: BuckItLogger;
  region?: string | undefined;
  maxClockSkewSeconds?: number | undefined;
  allowUnsignedPayload?: boolean | undefined;
  allowStreamingPayload?: boolean | undefined;
  driveSegmentSizeBytes?: number | undefined;
  s3PartSizeBytes?: number | undefined;
  minMultipartPartSizeBytes?: number | undefined;
  maxObjectSizeBytes?: bigint | undefined;
  maxPartSizeBytes?: bigint | undefined;
  maxMultipartParts?: number | undefined;
  uploadConcurrency?: number | undefined;
  googleOAuthConfig?: GoogleOAuthConfig | undefined;
  googleTransport?: GoogleDriveTransport | undefined;
  driveDataTransport?: GoogleDriveDataTransport | undefined;
  s3DataTransport?: S3DataTransport | undefined;
  metering?: UsageMeteringService | null | undefined;
  rateLimiter?: RateLimiter | undefined;
  telemetry?: ServiceTelemetry | undefined;
  alerts?: AlertService | undefined;
  now?: (() => Date) | undefined;
}

interface ConsumedBody {
  bodyBuffer?: Buffer | undefined;
  bodySha256Hex: string;
}

async function consumeRequestBody(
  req: IncomingMessage,
  maxBufferedBytes: number,
  shouldBuffer: boolean,
): Promise<ConsumedBody> {
  const hash = createHash("sha256");
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceedingBufferLimit = false;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    hash.update(buf);
    totalBytes += buf.byteLength;
    if (shouldBuffer && !exceedingBufferLimit) {
      if (totalBytes <= maxBufferedBytes) {
        chunks.push(buf);
      } else {
        exceedingBufferLimit = true;
        chunks.length = 0;
      }
    }
  }

  return {
    bodyBuffer: shouldBuffer && !exceedingBufferLimit ? Buffer.concat(chunks) : undefined,
    bodySha256Hex: hash.digest("hex"),
  };
}

function assertPrincipalPermission(
  principal: S3AccessKeyPrincipal,
  permission: S3RequiredPermission,
): void {
  if (!principal.permissions.includes(permission)) {
    throw new S3ProtocolError("AccessDenied", "Access Denied");
  }
}

function assertBucketProjectAccess(principal: S3AccessKeyPrincipal, bucketProjectId: string): void {
  if (principal.projectId !== null && principal.projectId !== bucketProjectId) {
    throw new S3ProtocolError("AccessDenied", "Access Denied");
  }
}

function decodeContinuationCursor(token: string | undefined): string | undefined {
  if (!token) return undefined;
  try {
    const decoded = Buffer.from(token, "base64url").toString("utf8");
    return decoded || undefined;
  } catch {
    throw new S3ProtocolError("InvalidArgument", "The continuation token provided is invalid");
  }
}

function encodeContinuationCursor(cursor: string): string {
  return Buffer.from(cursor, "utf8").toString("base64url");
}

function paginateObjects(
  rows: ReadonlyArray<{
    key: string;
    updatedAt: Date;
    etag: string | null;
    sizeBytes: bigint;
  }>,
  options: {
    prefix: string;
    delimiter?: string | undefined;
    maxKeys: number;
    afterKey?: string | undefined;
  },
): {
  contents: S3ObjectXmlEntry[];
  commonPrefixes: string[];
  isTruncated: boolean;
  nextCursor?: string | undefined;
} {
  const contents: S3ObjectXmlEntry[] = [];
  const commonPrefixes: string[] = [];
  const seenPrefixes = new Set<string>();
  let totalEntries = 0;
  let lastEmittedCursor: string | undefined;
  let hasMore = false;

  for (const row of rows) {
    if (options.afterKey !== undefined && row.key <= options.afterKey) {
      continue;
    }

    if (options.delimiter) {
      const remainder = row.key.slice(options.prefix.length);
      const delimIdx = remainder.indexOf(options.delimiter);
      if (delimIdx !== -1) {
        const commonPrefix =
          options.prefix + remainder.slice(0, delimIdx + options.delimiter.length);
        if (options.afterKey !== undefined && commonPrefix <= options.afterKey) {
          continue;
        }
        if (seenPrefixes.has(commonPrefix)) {
          continue;
        }
        if (totalEntries >= options.maxKeys) {
          hasMore = true;
          break;
        }
        seenPrefixes.add(commonPrefix);
        commonPrefixes.push(commonPrefix);
        totalEntries += 1;
        lastEmittedCursor = commonPrefix;
        continue;
      }
    }

    if (totalEntries >= options.maxKeys) {
      hasMore = true;
      break;
    }

    contents.push({
      key: row.key,
      lastModified: row.updatedAt,
      etag: row.etag,
      sizeBytes: row.sizeBytes,
    });
    totalEntries += 1;
    lastEmittedCursor = row.key;
  }

  return {
    contents,
    commonPrefixes,
    isTruncated: hasMore,
    nextCursor: hasMore ? lastEmittedCursor : undefined,
  };
}

function paginateObjectVersions(
  rows: ReadonlyArray<{
    key: string;
    s3VersionId: string;
    isLatest: boolean;
    isDeleteMarker: boolean;
    createdAt: Date;
    etag: string | null;
    sizeBytes: bigint;
  }>,
  options: {
    prefix: string;
    delimiter?: string | undefined;
    maxKeys: number;
    keyMarker?: string | undefined;
    versionIdMarker?: string | undefined;
    owner: { id: string; displayName: string };
  },
): {
  versions: ObjectVersionXmlEntry[];
  commonPrefixes: string[];
  isTruncated: boolean;
  nextKeyMarker?: string | undefined;
  nextVersionIdMarker?: string | undefined;
} {
  const versions: ObjectVersionXmlEntry[] = [];
  const commonPrefixes: string[] = [];
  const seenPrefixes = new Set<string>();
  let totalEntries = 0;
  let hasMore = false;
  let lastKey: string | undefined;
  let lastVersionId: string | undefined;
  let pastMarker = options.keyMarker === undefined || options.keyMarker === "";

  for (const row of rows) {
    if (!pastMarker) {
      if (row.key < options.keyMarker!) {
        continue;
      }
      if (row.key === options.keyMarker!) {
        if (!options.versionIdMarker || row.s3VersionId === options.versionIdMarker) {
          if (row.s3VersionId === options.versionIdMarker) {
            pastMarker = true;
          }
          continue;
        }
        continue;
      }
      pastMarker = true;
    }

    if (options.delimiter) {
      const remainder = row.key.slice(options.prefix.length);
      const delimIdx = remainder.indexOf(options.delimiter);
      if (delimIdx !== -1) {
        const commonPrefix =
          options.prefix + remainder.slice(0, delimIdx + options.delimiter.length);
        if (seenPrefixes.has(commonPrefix)) {
          continue;
        }
        if (totalEntries >= options.maxKeys) {
          hasMore = true;
          break;
        }
        seenPrefixes.add(commonPrefix);
        commonPrefixes.push(commonPrefix);
        totalEntries += 1;
        lastKey = commonPrefix;
        lastVersionId = undefined;
        continue;
      }
    }

    if (totalEntries >= options.maxKeys) {
      hasMore = true;
      break;
    }

    versions.push({
      key: row.key,
      versionId: row.s3VersionId,
      isLatest: row.isLatest,
      isDeleteMarker: row.isDeleteMarker,
      lastModified: row.createdAt,
      etag: row.etag,
      sizeBytes: row.sizeBytes,
      owner: options.owner,
    });
    totalEntries += 1;
    lastKey = row.key;
    lastVersionId = row.s3VersionId;
  }

  return {
    versions,
    commonPrefixes,
    isTruncated: hasMore,
    nextKeyMarker: hasMore ? lastKey : undefined,
    nextVersionIdMarker: hasMore ? lastVersionId : undefined,
  };
}

function headerSingle(val: string | string[] | undefined): string | undefined {
  return Array.isArray(val) ? val[0] : val;
}

function asCorsRules(raw: unknown): CorsRule[] | null {
  return Array.isArray(raw) ? (raw as CorsRule[]) : null;
}

function asBucketPolicy(raw: unknown): BucketPolicyDocument | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const doc = raw as BucketPolicyDocument;
  return Array.isArray(doc.Statement) ? doc : null;
}

function asLifecycleRules(raw: unknown): LifecycleRule[] | null {
  return Array.isArray(raw) ? (raw as LifecycleRule[]) : null;
}

export function createS3GatewayHandler(options: S3GatewayHandlerOptions) {
  const region = options.region ?? "us-east-1";
  const maxClockSkewSeconds = options.maxClockSkewSeconds ?? 900;
  const allowUnsignedPayload = options.allowUnsignedPayload ?? true;
  const allowStreamingPayload = options.allowStreamingPayload ?? true;
  const accessKeyService = new S3AccessKeyService({
    prisma: options.prisma,
    kms: options.kms,
  });
  const auditRepo = new AuditEventRepository();
  const hasMeteringDelegates =
    typeof (options.prisma as { organizationUsageState?: unknown }).organizationUsageState ===
      "object" &&
    (options.prisma as { organizationUsageState?: unknown }).organizationUsageState !== null;
  const metering =
    options.metering === null
      ? undefined
      : (options.metering ??
        (hasMeteringDelegates ? new UsageMeteringService({ prisma: options.prisma }) : undefined));
  const policyService = new StoragePolicyService({ prisma: options.prisma });
  const dataPlane = new ObjectDataPlaneService({
    prisma: options.prisma,
    policyService,
    metering,
  });

  const defaultDriveTransport = new DefaultGoogleDriveTransport();
  const driveDataTransport = options.driveDataTransport ?? defaultDriveTransport;
  const credentialResolver = new ProviderCredentialResolver({
    prisma: options.prisma,
    kms: options.kms,
    googleOAuthConfig: options.googleOAuthConfig,
    googleTransport: options.googleTransport ?? defaultDriveTransport,
  });
  const s3DataTransport = options.s3DataTransport ?? new DefaultS3DataTransport();

  const objectOpsCtx: ObjectOperationsContext = {
    dataPlane,
    metering,
    credentialResolver,
    driveTransport: driveDataTransport,
    s3Transport: s3DataTransport,
    driveSegmentSizeBytes: options.driveSegmentSizeBytes ?? 16 * 1024 * 1024,
    s3PartSizeBytes: options.s3PartSizeBytes ?? 8 * 1024 * 1024,
    minMultipartPartSizeBytes: options.minMultipartPartSizeBytes ?? 5 * 1024 * 1024,
    maxObjectSizeBytes: options.maxObjectSizeBytes,
    maxPartSizeBytes: options.maxPartSizeBytes,
    maxMultipartParts: options.maxMultipartParts,
    uploadConcurrency: options.uploadConcurrency ?? 2,
    metrics: options.telemetry?.metrics,
    logger: options.logger,
  };

  return async function handleS3Request(
    req: IncomingMessage,
    res: ServerResponse,
    context: { requestId: string; pathname: string; logger: BuckItLogger },
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const now = options.now ? options.now() : new Date();
    let streamingSigningKey: Buffer | undefined;
    let responseCorsHeaders: Record<string, string> | undefined;

    try {
      // Unauthenticated browser CORS preflight (`OPTIONS /{bucket}` or `OPTIONS /{bucket}/{key}`)
      if (method === "OPTIONS") {
        const preflightOp = parsePathStyleS3Request("OPTIONS", rawUrl);
        if (preflightOp.operation !== "CorsPreflight") {
          throw new S3ProtocolError("MethodNotAllowed", "Method not allowed");
        }
        const origin = headerSingle(req.headers["origin"])?.trim();
        const reqMethod = headerSingle(req.headers["access-control-request-method"])?.trim();
        const reqHeaders = headerSingle(req.headers["access-control-request-headers"])?.trim();
        if (!origin || !reqMethod) {
          throw new S3ProtocolError(
            "InvalidRequest",
            "Insufficient information. Origin request header needed.",
            { bucketName: preflightOp.bucketName, resource: preflightOp.resource },
          );
        }

        const headerOrgId = headerSingle(req.headers["x-buckit-organization-id"])?.trim();
        const candidateBuckets = await options.prisma.bucket.findMany({
          where: {
            name: preflightOp.bucketName,
            status: "ACTIVE",
            ...(headerOrgId ? { organizationId: headerOrgId } : {}),
          },
        });

        const matchingEvals = candidateBuckets
          .map((b) =>
            evaluateCorsRequest(asCorsRules(b.corsRules), {
              origin,
              method: reqMethod,
              requestHeaders: reqHeaders,
            }),
          )
          .filter((ev) => ev.allowed);

        if (matchingEvals.length === 0) {
          throw new S3ProtocolError(
            "AccessDenied",
            "CORSResponse: This CORS request is not allowed.",
            { bucketName: preflightOp.bucketName, resource: preflightOp.resource },
          );
        }
        if (matchingEvals.length > 1 && !headerOrgId) {
          throw new S3ProtocolError(
            "AccessDenied",
            "CORSResponse: Ambiguous bucket name across organizations; specify x-buckit-organization-id.",
            { bucketName: preflightOp.bucketName, resource: preflightOp.resource },
          );
        }

        const corsHdrs = buildCorsResponseHeaders(matchingEvals[0]!, true);
        res.statusCode = 200;
        applyS3ResponseHeaders(res, context.requestId, {
          ...corsHdrs,
          "content-length": "0",
        });
        res.end();
        return;
      }

      // Pre-parse SigV4 header/query structure before consuming stream or touching PostgreSQL
      const preParsed = parseSigV4Request(
        {
          method,
          url: rawUrl,
          headers: req.headers,
          rawHeaders: req.rawHeaders,
        },
        {
          expectedRegion: region,
          expectedService: "s3",
          maxClockSkewSeconds,
          requireContentSha256Header: true,
          allowUnsignedPayload,
          allowStreamingPayload,
          uriMode: "s3",
          now,
        },
      );

      const op = parsePathStyleS3Request(method, rawUrl);
      const isStreamingUpload = op.operation === "PutObject" || op.operation === "UploadPart";

      let bodyBuffer: Buffer | undefined;
      let bodySha256Hex: string | undefined;

      if (isStreamingUpload) {
        // Verify SigV4 header/signature BEFORE streaming body chunks to providers.
        // For small known-length SHA256_HEX requests (<= 64 KiB), eagerly verify payload hash
        // inside SigV4 auth before policy/placement allocation; larger streams verify incrementally.
        if (preParsed.payloadHashMode === "SHA256_HEX") {
          const rawContentLen = req.headers["content-length"];
          const contentLenStr = typeof rawContentLen === "string" ? rawContentLen.trim() : "";
          const parsedContentLen =
            contentLenStr && /^\d+$/.test(contentLenStr) ? Number(contentLenStr) : NaN;
          if (Number.isSafeInteger(parsedContentLen) && parsedContentLen <= 64 * 1024) {
            const consumed = await consumeRequestBody(req, 64 * 1024, true);
            bodyBuffer = consumed.bodyBuffer;
            bodySha256Hex = consumed.bodySha256Hex;
          } else {
            bodySha256Hex = preParsed.hashedPayload;
          }
        }
      } else {
        const shouldBufferBody = method === "PUT" || method === "POST";
        const consumed = await consumeRequestBody(req, MAX_BUFFERED_XML_BYTES, shouldBufferBody);
        bodyBuffer = consumed.bodyBuffer;
        bodySha256Hex = consumed.bodySha256Hex;
      }

      let resolutionFailureReason: string | undefined;
      const verified = await verifySigV4Request(
        {
          method,
          url: rawUrl,
          headers: req.headers,
          rawHeaders: req.rawHeaders,
          body: bodyBuffer,
          bodySha256Hex,
        },
        async (accessKeyId) => {
          const resolved = await accessKeyService.resolveForSigV4(accessKeyId, now);
          if (!resolved.ok) {
            resolutionFailureReason = resolved.reason;
            return null;
          }
          if (
            isStreamingUpload &&
            preParsed.payloadHashMode === "STREAMING_AWS4_HMAC_SHA256_PAYLOAD"
          ) {
            streamingSigningKey = deriveSigV4SigningKey(
              resolved.principal.derivationKey,
              preParsed.credential,
            );
          }
          return resolved.principal;
        },
        {
          expectedRegion: region,
          expectedService: "s3",
          maxClockSkewSeconds,
          requireContentSha256Header: true,
          allowUnsignedPayload,
          allowStreamingPayload,
          uriMode: "s3",
          now,
        },
      ).catch((err: unknown) => {
        if (err instanceof S3ProtocolError && err.code === "InvalidAccessKeyId") {
          if (resolutionFailureReason === "EXPIRED") {
            throw new S3ProtocolError("ExpiredToken", "The provided token has expired.", {
              accessKeyId: preParsed.credential.accessKeyId,
            });
          }
          if (
            resolutionFailureReason === "ORG_SUSPENDED" ||
            resolutionFailureReason === "PROJECT_ARCHIVED"
          ) {
            throw new S3ProtocolError("AccessDenied", "Access Denied");
          }
          if (resolutionFailureReason === "DECRYPT_FAILED") {
            throw new S3ProtocolError(
              "InternalError",
              "We encountered an internal error. Please try again.",
            );
          }
        }
        throw err;
      });

      const principal = verified.principal;

      if (options.rateLimiter) {
        const decision = await options.rateLimiter.consume(
          `org:${principal.organizationId}`,
          1,
          now.getTime(),
        );
        if (!decision.allowed) {
          options.telemetry?.metrics.incCounter(
            "buckit_rate_limit_rejections_total",
            "Total requests rejected by rate limiter",
            1,
            { scope: "s3-gateway" },
          );
          res.setHeader("retry-after", String(decision.retryAfterSeconds));
          res.setHeader("x-ratelimit-limit", String(decision.limit));
          res.setHeader("x-ratelimit-remaining", "0");
          void options.alerts
            ?.emitAlert({
              organizationId: principal.organizationId,
              severity: "WARNING",
              category: "RATE_LIMIT",
              title: "S3 gateway rate limit triggered",
              message: `Organization ${principal.organizationId} exceeded ${decision.limit} req/window`,
              sourceService: "s3-gateway",
              dedupeKey: `rl:s3:${principal.organizationId}`,
            })
            .catch(() => {});
          throw new S3ProtocolError("SlowDown", "Please reduce your request rate.");
        }
      }

      options.telemetry?.metrics.incCounter(
        "buckit_s3_operations_total",
        "Total S3 protocol requests processed",
        1,
        { operation: op.operation },
      );

      // Best-effort lastUsedAt tracking
      void accessKeyService.markUsed(principal.id, now).catch((err: unknown) => {
        context.logger.warn(
          { err, accessKeyId: principal.accessKeyId },
          "failed updating lastUsedAt",
        );
      });

      assertPrincipalPermission(principal, op.requiredPermission);

      await metering?.enforceMonthlyRateAndEgressLimits({
        organizationId: principal.organizationId,
        additionalRequests: 1n,
        now,
      });

      const recordRequestUsage = async (bucketId: string | null) => {
        if (!metering) return;
        await metering
          .recordEvents([
            {
              organizationId: principal.organizationId,
              bucketId,
              eventType: "REQUEST",
              requestClass: classifyS3Operation(op.operation),
              operation: op.operation,
              quantity: 1n,
              idempotencyKey: `req:${context.requestId}`,
              metadata: { accessKeyId: principal.accessKeyId },
              occurredAt: now,
            },
          ])
          .catch((err: unknown) => {
            context.logger.warn(
              { err, operation: op.operation },
              "failed recording S3 request usage event",
            );
          });
      };

      if (op.operation === "ListBuckets") {
        await recordRequestUsage(null);
        const buckets = await options.prisma.bucket.findMany({
          where: {
            organizationId: principal.organizationId,
            status: "ACTIVE",
            ...(principal.projectId !== null ? { projectId: principal.projectId } : {}),
          },
          orderBy: { createdAt: "asc" },
        });

        const xml = serializeListAllMyBucketsXml({
          owner: {
            id: principal.organizationId,
            displayName: principal.organizationName,
          },
          buckets: buckets.map((b) => ({ name: b.name, creationDate: b.createdAt })),
        });

        writeS3XmlResponse(res, 200, xml, {
          requestId: context.requestId,
          method,
        });
        return;
      }

      if (op.operation === "CreateBucket") {
        if (bodyBuffer && bodyBuffer.byteLength > 0) {
          const config = parseCreateBucketConfigurationXml(bodyBuffer.toString("utf8"));
          if (config.locationConstraint && config.locationConstraint !== region) {
            throw new S3ProtocolError(
              "InvalidRequest",
              `The specified location-constraint '${config.locationConstraint}' is not valid for region '${region}'`,
              { bucketName: op.bucketName, region },
            );
          }
        }

        const headerProjectId =
          typeof req.headers["x-buckit-project-id"] === "string"
            ? req.headers["x-buckit-project-id"].trim()
            : undefined;

        if (
          principal.projectId !== null &&
          headerProjectId &&
          headerProjectId !== principal.projectId
        ) {
          throw new S3ProtocolError("AccessDenied", "Access Denied", {
            bucketName: op.bucketName,
          });
        }

        const targetProjectId = principal.projectId ?? headerProjectId;
        let resolvedProjectId = targetProjectId;

        if (resolvedProjectId) {
          const project = await options.prisma.project.findUnique({
            where: {
              id_organizationId: {
                id: resolvedProjectId,
                organizationId: principal.organizationId,
              },
            },
          });
          if (!project || project.status !== "ACTIVE") {
            throw new S3ProtocolError(
              "InvalidRequest",
              "Target project does not exist or is inactive",
              { bucketName: op.bucketName },
            );
          }
        } else {
          const defaultProject = await options.prisma.project.findFirst({
            where: { organizationId: principal.organizationId, status: "ACTIVE" },
            orderBy: { createdAt: "asc" },
          });
          if (!defaultProject) {
            throw new S3ProtocolError(
              "InvalidRequest",
              "Organization has no active project for bucket creation",
              { bucketName: op.bucketName },
            );
          }
          resolvedProjectId = defaultProject.id;
        }

        await metering?.enforceResourceCountLimit({
          organizationId: principal.organizationId,
          resource: "MAX_BUCKETS",
          now,
        });

        let createdBucketId: string | null = null;
        try {
          await runInTransaction(options.prisma, async (tx) => {
            const existing = await tx.bucket.findUnique({
              where: {
                organizationId_name: {
                  organizationId: principal.organizationId,
                  name: op.bucketName,
                },
              },
            });

            if (existing) {
              if (principal.projectId !== null && existing.projectId !== principal.projectId) {
                throw new S3ProtocolError("AccessDenied", "Access Denied", {
                  bucketName: op.bucketName,
                });
              }
              throw new S3ProtocolError(
                "BucketAlreadyOwnedByYou",
                "Your previous request to create the named bucket succeeded and you already own it.",
                { bucketName: op.bucketName },
              );
            }

            const created = await tx.bucket.create({
              data: {
                organizationId: principal.organizationId,
                projectId: resolvedProjectId,
                name: op.bucketName,
                status: "ACTIVE",
              },
            });
            createdBucketId = created.id;

            await auditRepo.record(tx, {
              organizationId: principal.organizationId,
              requestId: context.requestId,
              action: "bucket.created",
              targetType: "bucket",
              targetId: created.id,
              metadata: {
                name: created.name,
                projectId: created.projectId,
                via: "s3-gateway",
                accessKeyId: principal.accessKeyId,
              },
            });
          });
        } catch (err) {
          if (isPrismaUniqueViolation(err)) {
            throw new S3ProtocolError(
              "BucketAlreadyOwnedByYou",
              "Your previous request to create the named bucket succeeded and you already own it.",
              { bucketName: op.bucketName },
            );
          }
          throw err;
        }

        await recordRequestUsage(createdBucketId);

        res.statusCode = 200;
        applyS3ResponseHeaders(res, context.requestId, {
          location: `/${op.bucketName}`,
          "x-amz-bucket-region": region,
          "content-length": "0",
        });
        res.end();
        return;
      }

      // All remaining operations target an existing bucket
      const bucket = await options.prisma.bucket.findUnique({
        where: {
          organizationId_name: {
            organizationId: principal.organizationId,
            name: op.bucketName,
          },
        },
      });

      if (!bucket || bucket.status !== "ACTIVE") {
        throw new S3ProtocolError("NoSuchBucket", "The specified bucket does not exist.", {
          bucketName: op.bucketName,
          resource: op.resource,
        });
      }

      assertBucketProjectAccess(principal, bucket.projectId);

      const requestOrigin = headerSingle(req.headers["origin"])?.trim();
      if (requestOrigin) {
        const corsEval = evaluateCorsRequest(asCorsRules(bucket.corsRules), {
          origin: requestOrigin,
          method,
        });
        if (corsEval.allowed) {
          responseCorsHeaders = buildCorsResponseHeaders(corsEval, false);
        }
      }

      const opKey = "key" in op ? op.key : undefined;
      const opHasVersionId = "versionId" in op && op.versionId !== undefined;
      const policyEval = evaluateBucketPolicy(asBucketPolicy(bucket.bucketPolicy), {
        organizationId: principal.organizationId,
        accessKeyId: principal.accessKeyId,
        roleKey: principal.roleKey,
        authScheme: verified.parsed.scheme,
        actions: s3ActionsForOperation(op.operation, opHasVersionId),
        resources: s3ResourcesForOperation(bucket.name, opKey),
        sourceIp: req.socket.remoteAddress,
        ...(op.operation === "ListObjectsV2" ||
        op.operation === "ListObjects" ||
        op.operation === "ListObjectVersions"
          ? {
              prefix: op.query.prefix,
              delimiter: op.query.delimiter,
              maxKeys: op.query.maxKeys,
            }
          : {}),
      });
      if (!policyEval.allowed) {
        throw new S3ProtocolError("AccessDenied", "Access Denied", {
          bucketName: bucket.name,
          ...(opKey !== undefined ? { key: opKey } : {}),
          resource: op.resource,
        });
      }

      // PutObject & UploadPart record REQUEST inside their handlers after quota reservation succeeds
      if (op.operation !== "PutObject" && op.operation !== "UploadPart") {
        await recordRequestUsage(bucket.id);
      }

      if (op.operation === "HeadBucket") {
        res.statusCode = 200;
        applyS3ResponseHeaders(res, context.requestId, {
          "x-amz-bucket-region": region,
          ...(responseCorsHeaders ?? {}),
        });
        res.end();
        return;
      }

      if (op.operation === "GetBucketLocation") {
        const xml = serializeLocationConstraintXml(region);
        writeS3XmlResponse(res, 200, xml, {
          requestId: context.requestId,
          method,
          extraHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "GetBucketCors") {
        const rules = asCorsRules(bucket.corsRules);
        if (!rules) {
          throw new S3ProtocolError(
            "NoSuchCORSConfiguration",
            "The CORS configuration does not exist",
            { bucketName: bucket.name, resource: op.resource },
          );
        }
        const xml = serializeCorsConfigurationXml(rules);
        writeS3XmlResponse(res, 200, xml, {
          requestId: context.requestId,
          method,
          extraHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "PutBucketCors") {
        const rules = parseCorsConfigurationXml(bodyBuffer ? bodyBuffer.toString("utf8") : "");
        await options.prisma.bucket.update({
          where: { id_organizationId: { id: bucket.id, organizationId: principal.organizationId } },
          data: { corsRules: rules as unknown as Prisma.InputJsonValue },
        });
        await auditRepo.record(options.prisma, {
          organizationId: principal.organizationId,
          requestId: context.requestId,
          action: "bucket.cors_updated",
          targetType: "bucket",
          targetId: bucket.id,
          metadata: { ruleCount: rules.length, accessKeyId: principal.accessKeyId },
        });
        res.statusCode = 200;
        applyS3ResponseHeaders(res, context.requestId, {
          "content-length": "0",
          ...(responseCorsHeaders ?? {}),
        });
        res.end();
        return;
      }

      if (op.operation === "DeleteBucketCors") {
        await options.prisma.bucket.update({
          where: { id_organizationId: { id: bucket.id, organizationId: principal.organizationId } },
          data: { corsRules: Prisma.DbNull },
        });
        await auditRepo.record(options.prisma, {
          organizationId: principal.organizationId,
          requestId: context.requestId,
          action: "bucket.cors_deleted",
          targetType: "bucket",
          targetId: bucket.id,
          metadata: { accessKeyId: principal.accessKeyId },
        });
        res.statusCode = 204;
        applyS3ResponseHeaders(res, context.requestId, {
          "content-length": "0",
          ...(responseCorsHeaders ?? {}),
        });
        res.end();
        return;
      }

      if (op.operation === "GetBucketPolicy") {
        const policyDoc = asBucketPolicy(bucket.bucketPolicy);
        if (!policyDoc) {
          throw new S3ProtocolError(
            "NoSuchBucketPolicy",
            "The bucket policy does not exist",
            { bucketName: bucket.name, resource: op.resource },
          );
        }
        const jsonBody = Buffer.from(JSON.stringify(policyDoc), "utf8");
        res.statusCode = 200;
        applyS3ResponseHeaders(res, context.requestId, {
          "content-type": "application/json; charset=utf-8",
          "content-length": String(jsonBody.byteLength),
          ...(responseCorsHeaders ?? {}),
        });
        res.end(jsonBody);
        return;
      }

      if (op.operation === "PutBucketPolicy") {
        const policyDoc = parseAndValidateBucketPolicyJson(
          bodyBuffer ? bodyBuffer.toString("utf8") : "",
        );
        await options.prisma.bucket.update({
          where: { id_organizationId: { id: bucket.id, organizationId: principal.organizationId } },
          data: { bucketPolicy: policyDoc as unknown as Prisma.InputJsonValue },
        });
        await auditRepo.record(options.prisma, {
          organizationId: principal.organizationId,
          requestId: context.requestId,
          action: "bucket.policy_updated",
          targetType: "bucket",
          targetId: bucket.id,
          metadata: {
            statementCount: policyDoc.Statement.length,
            accessKeyId: principal.accessKeyId,
          },
        });
        res.statusCode = 204;
        applyS3ResponseHeaders(res, context.requestId, {
          "content-length": "0",
          ...(responseCorsHeaders ?? {}),
        });
        res.end();
        return;
      }

      if (op.operation === "DeleteBucketPolicy") {
        await options.prisma.bucket.update({
          where: { id_organizationId: { id: bucket.id, organizationId: principal.organizationId } },
          data: { bucketPolicy: Prisma.DbNull },
        });
        await auditRepo.record(options.prisma, {
          organizationId: principal.organizationId,
          requestId: context.requestId,
          action: "bucket.policy_deleted",
          targetType: "bucket",
          targetId: bucket.id,
          metadata: { accessKeyId: principal.accessKeyId },
        });
        res.statusCode = 204;
        applyS3ResponseHeaders(res, context.requestId, {
          "content-length": "0",
          ...(responseCorsHeaders ?? {}),
        });
        res.end();
        return;
      }

      if (op.operation === "GetBucketVersioning") {
        const xml = serializeVersioningConfigurationXml(bucket.versioningStatus ?? "DISABLED");
        writeS3XmlResponse(res, 200, xml, {
          requestId: context.requestId,
          method,
          extraHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "PutBucketVersioning") {
        const nextStatus = parseVersioningConfigurationXml(
          bodyBuffer ? bodyBuffer.toString("utf8") : "",
        );
        await options.prisma.bucket.update({
          where: { id_organizationId: { id: bucket.id, organizationId: principal.organizationId } },
          data: { versioningStatus: nextStatus },
        });
        await auditRepo.record(options.prisma, {
          organizationId: principal.organizationId,
          requestId: context.requestId,
          action: "bucket.versioning_updated",
          targetType: "bucket",
          targetId: bucket.id,
          metadata: { versioningStatus: nextStatus, accessKeyId: principal.accessKeyId },
        });
        res.statusCode = 200;
        applyS3ResponseHeaders(res, context.requestId, {
          "content-length": "0",
          ...(responseCorsHeaders ?? {}),
        });
        res.end();
        return;
      }

      if (op.operation === "GetBucketLifecycleConfiguration") {
        const rules = asLifecycleRules(bucket.lifecycleRules);
        if (!rules) {
          throw new S3ProtocolError(
            "NoSuchLifecycleConfiguration",
            "The lifecycle configuration does not exist",
            { bucketName: bucket.name, resource: op.resource },
          );
        }
        const xml = serializeLifecycleConfigurationXml(rules);
        writeS3XmlResponse(res, 200, xml, {
          requestId: context.requestId,
          method,
          extraHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "PutBucketLifecycleConfiguration") {
        const rules = parseLifecycleConfigurationXml(
          bodyBuffer ? bodyBuffer.toString("utf8") : "",
        );
        await options.prisma.bucket.update({
          where: { id_organizationId: { id: bucket.id, organizationId: principal.organizationId } },
          data: { lifecycleRules: rules as unknown as Prisma.InputJsonValue },
        });
        await auditRepo.record(options.prisma, {
          organizationId: principal.organizationId,
          requestId: context.requestId,
          action: "bucket.lifecycle_updated",
          targetType: "bucket",
          targetId: bucket.id,
          metadata: { ruleCount: rules.length, accessKeyId: principal.accessKeyId },
        });
        res.statusCode = 200;
        applyS3ResponseHeaders(res, context.requestId, {
          "content-length": "0",
          ...(responseCorsHeaders ?? {}),
        });
        res.end();
        return;
      }

      if (op.operation === "DeleteBucketLifecycleConfiguration") {
        await options.prisma.bucket.update({
          where: { id_organizationId: { id: bucket.id, organizationId: principal.organizationId } },
          data: { lifecycleRules: Prisma.DbNull },
        });
        await auditRepo.record(options.prisma, {
          organizationId: principal.organizationId,
          requestId: context.requestId,
          action: "bucket.lifecycle_deleted",
          targetType: "bucket",
          targetId: bucket.id,
          metadata: { accessKeyId: principal.accessKeyId },
        });
        res.statusCode = 204;
        applyS3ResponseHeaders(res, context.requestId, {
          "content-length": "0",
          ...(responseCorsHeaders ?? {}),
        });
        res.end();
        return;
      }

      if (op.operation === "ListObjectVersions") {
        const rows = await dataPlane.listObjectVersions({
          organizationId: principal.organizationId,
          bucketId: bucket.id,
          prefix: op.query.prefix,
        });
        const page = paginateObjectVersions(rows, {
          prefix: op.query.prefix,
          delimiter: op.query.delimiter,
          maxKeys: op.query.maxKeys,
          keyMarker: op.query.keyMarker,
          versionIdMarker: op.query.versionIdMarker,
          owner: { id: principal.organizationId, displayName: principal.organizationName },
        });
        const xml = serializeListVersionsResultXml({
          bucketName: bucket.name,
          prefix: op.query.prefix,
          keyMarker: op.query.keyMarker,
          versionIdMarker: op.query.versionIdMarker,
          nextKeyMarker: page.nextKeyMarker,
          nextVersionIdMarker: page.nextVersionIdMarker,
          delimiter: op.query.delimiter,
          maxKeys: op.query.maxKeys,
          isTruncated: page.isTruncated,
          encodingType: op.query.encodingType,
          versions: page.versions,
          commonPrefixes: page.commonPrefixes,
        });
        writeS3XmlResponse(res, 200, xml, {
          requestId: context.requestId,
          method,
          extraHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "DeleteBucket") {
        await runInTransaction(options.prisma, async (tx) => {
          await tx.$executeRaw(
            Prisma.sql`SELECT id FROM buckets WHERE id = ${bucket.id} AND organization_id = ${principal.organizationId} FOR UPDATE`,
          );

          const activeObject = await tx.storageObject.findFirst({
            where: {
              bucketId: bucket.id,
              organizationId: principal.organizationId,
              status: "ACTIVE",
            },
          });
          if (activeObject) {
            throw new S3ProtocolError(
              "BucketNotEmpty",
              "The bucket you tried to delete is not empty",
              { bucketName: op.bucketName },
            );
          }

          const activeUpload = await tx.uploadOperation.findFirst({
            where: {
              bucketId: bucket.id,
              organizationId: principal.organizationId,
              status: {
                in: ["INITIATED", "RESERVED", "UPLOADING", "PROVIDER_STORED", "COMMITTING"],
              },
            },
          });
          if (activeUpload) {
            throw new S3ProtocolError(
              "BucketNotEmpty",
              "The bucket has active upload operations in progress",
              { bucketName: op.bucketName },
            );
          }

          await tx.bucket.delete({
            where: {
              id_organizationId: { id: bucket.id, organizationId: principal.organizationId },
            },
          });

          await auditRepo.record(tx, {
            organizationId: principal.organizationId,
            requestId: context.requestId,
            action: "bucket.deleted",
            targetType: "bucket",
            targetId: bucket.id,
            metadata: {
              name: bucket.name,
              via: "s3-gateway",
              accessKeyId: principal.accessKeyId,
            },
          });
        });

        res.statusCode = 204;
        applyS3ResponseHeaders(res, context.requestId, responseCorsHeaders);
        res.end();
        return;
      }

      if (op.operation === "ListObjectsV2") {
        const cursorKey = decodeContinuationCursor(op.query.continuationToken);
        const startAfter = op.query.startAfter;
        const afterKey =
          cursorKey !== undefined && startAfter !== undefined
            ? cursorKey > startAfter
              ? cursorKey
              : startAfter
            : (cursorKey ?? startAfter);

        const rows = await options.prisma.storageObject.findMany({
          where: {
            bucketId: bucket.id,
            organizationId: principal.organizationId,
            status: "ACTIVE",
            ...(op.query.prefix || afterKey !== undefined
              ? {
                  key: {
                    ...(op.query.prefix ? { startsWith: op.query.prefix } : {}),
                    ...(afterKey !== undefined ? { gt: afterKey } : {}),
                  },
                }
              : {}),
          },
          orderBy: { key: "asc" },
          ...(op.query.delimiter ? {} : { take: op.query.maxKeys + 1 }),
          select: {
            key: true,
            updatedAt: true,
            etag: true,
            sizeBytes: true,
          },
        });

        const page = paginateObjects(rows, {
          prefix: op.query.prefix,
          delimiter: op.query.delimiter,
          maxKeys: op.query.maxKeys,
          afterKey,
        });

        const xml = serializeListBucketV2Xml({
          bucketName: bucket.name,
          prefix: op.query.prefix,
          delimiter: op.query.delimiter,
          maxKeys: op.query.maxKeys,
          isTruncated: page.isTruncated,
          keyCount: page.contents.length + page.commonPrefixes.length,
          continuationToken: op.query.continuationToken,
          nextContinuationToken: page.nextCursor
            ? encodeContinuationCursor(page.nextCursor)
            : undefined,
          startAfter: op.query.startAfter,
          encodingType: op.query.encodingType,
          contents: page.contents,
          commonPrefixes: page.commonPrefixes,
        });

        writeS3XmlResponse(res, 200, xml, {
          requestId: context.requestId,
          method,
          extraHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "ListObjects") {
        const rows = await options.prisma.storageObject.findMany({
          where: {
            bucketId: bucket.id,
            organizationId: principal.organizationId,
            status: "ACTIVE",
            ...(op.query.prefix || op.query.marker !== undefined
              ? {
                  key: {
                    ...(op.query.prefix ? { startsWith: op.query.prefix } : {}),
                    ...(op.query.marker !== undefined ? { gt: op.query.marker } : {}),
                  },
                }
              : {}),
          },
          orderBy: { key: "asc" },
          ...(op.query.delimiter ? {} : { take: op.query.maxKeys + 1 }),
          select: {
            key: true,
            updatedAt: true,
            etag: true,
            sizeBytes: true,
          },
        });

        const page = paginateObjects(rows, {
          prefix: op.query.prefix,
          delimiter: op.query.delimiter,
          maxKeys: op.query.maxKeys,
          afterKey: op.query.marker,
        });

        const xml = serializeListBucketV1Xml({
          bucketName: bucket.name,
          prefix: op.query.prefix,
          marker: op.query.marker,
          nextMarker: page.isTruncated ? page.nextCursor : undefined,
          delimiter: op.query.delimiter,
          maxKeys: op.query.maxKeys,
          isTruncated: page.isTruncated,
          encodingType: op.query.encodingType,
          contents: page.contents.map((c) => ({
            ...c,
            owner: { id: principal.organizationId, displayName: principal.organizationName },
          })),
          commonPrefixes: page.commonPrefixes,
        });

        writeS3XmlResponse(res, 200, xml, {
          requestId: context.requestId,
          method,
          extraHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "PutObject") {
        if (headerSingle(req.headers["x-amz-copy-source"]) !== undefined) {
          throw new S3ProtocolError(
            "NotImplemented",
            "CopyObject is not implemented by this BuckIt S3 gateway.",
            { bucketName: bucket.name, resource: op.resource },
          );
        }
        await handlePutObject(objectOpsCtx, {
          req,
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
          parsedSigV4: verified.parsed,
          streamingSigningKey,
          prebufferedBody: bodyBuffer,
          corsHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "GetObject" || op.operation === "HeadObject") {
        await handleGetOrHeadObject(objectOpsCtx, {
          req,
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
          isHead: op.operation === "HeadObject",
          versionId: op.versionId,
          responseOverrides: op.operation === "GetObject" ? op.responseOverrides : undefined,
          corsHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "DeleteObject") {
        await handleDeleteObject(objectOpsCtx, {
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
          versionId: op.versionId,
          corsHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "GetObjectTagging") {
        await handleGetObjectTagging(objectOpsCtx, {
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
          versionId: op.versionId,
          corsHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "PutObjectTagging") {
        await handlePutObjectTagging(objectOpsCtx, {
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
          versionId: op.versionId,
          bodyBuffer,
          corsHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "DeleteObjectTagging") {
        await handleDeleteObjectTagging(objectOpsCtx, {
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
          versionId: op.versionId,
          corsHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "CreateMultipartUpload") {
        await handleCreateMultipartUpload(objectOpsCtx, {
          req,
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
        });
        return;
      }

      if (op.operation === "UploadPart") {
        if (headerSingle(req.headers["x-amz-copy-source"]) !== undefined) {
          throw new S3ProtocolError(
            "NotImplemented",
            "UploadPartCopy is not implemented by this BuckIt S3 gateway.",
            { bucketName: bucket.name, resource: op.resource },
          );
        }
        await handleUploadPart(objectOpsCtx, {
          req,
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
          uploadId: op.uploadId,
          partNumber: op.partNumber,
          parsedSigV4: verified.parsed,
          streamingSigningKey,
          prebufferedBody: bodyBuffer,
        });
        return;
      }

      if (op.operation === "ListParts") {
        await handleListParts(objectOpsCtx, {
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
          uploadId: op.uploadId,
          query: op.query,
        });
        return;
      }

      if (op.operation === "CompleteMultipartUpload") {
        await handleCompleteMultipartUpload(objectOpsCtx, {
          req,
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
          uploadId: op.uploadId,
          bodyBuffer,
          corsHeaders: responseCorsHeaders,
        });
        return;
      }

      if (op.operation === "AbortMultipartUpload") {
        await handleAbortMultipartUpload(objectOpsCtx, {
          res,
          requestId: context.requestId,
          principal,
          bucket,
          key: op.key,
          uploadId: op.uploadId,
        });
        return;
      }

      // Deferred subresources (e.g. ACL, tagging, multi-delete, bucket ?uploads)
      throw new S3ProtocolError(
        "NotImplemented",
        "A header or operation you provided implies functionality that is not implemented.",
        { bucketName: bucket.name, resource: op.resource },
      );
    } catch (error) {
      if (error instanceof PlanQuotaExceededError) {
        if (!res.headersSent) {
          const code =
            error.resourceType === "STORAGE_BYTES" ? "InsufficientStorage" : "QuotaExceeded";
          writeS3ErrorResponse(res, new S3ProtocolError(code, error.message), {
            requestId: context.requestId,
            resource: context.pathname,
            method,
          });
        }
        return;
      }

      if (error instanceof S3ProtocolError) {
        if (!res.headersSent) {
          if (responseCorsHeaders) {
            for (const [k, v] of Object.entries(responseCorsHeaders)) {
              res.setHeader(k, v);
            }
          }
          writeS3ErrorResponse(res, error, {
            requestId: context.requestId,
            resource: context.pathname,
            method,
          });
        }
        return;
      }

      context.logger.error({ err: error, path: context.pathname }, "unhandled error in s3-gateway");
      options.telemetry?.metrics.incCounter(
        "buckit_s3_internal_errors_total",
        "Unhandled S3 gateway internal errors",
        1,
        { path: context.pathname },
      );
      if (!res.headersSent) {
        writeS3ErrorResponse(
          res,
          new S3ProtocolError(
            "InternalError",
            "We encountered an internal error. Please try again.",
          ),
          {
            requestId: context.requestId,
            resource: context.pathname,
            method,
          },
        );
      }
    } finally {
      streamingSigningKey?.fill(0);
    }
  };
}
