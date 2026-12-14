import type { Server } from "node:http";
import type { KeyManagementProvider } from "@buckit/crypto";
import type { BuckItPrismaClient, PostgresHealthResult } from "@buckit/db";
import { createNodeOperationalServer, type DependencyCheckResult } from "@buckit/health";
import type { BuckItLogger } from "@buckit/logger";
import type { UsageMeteringService } from "@buckit/metering";
import type {
  GoogleDriveDataTransport,
  GoogleDriveTransport,
  GoogleOAuthConfig,
  S3DataTransport,
} from "@buckit/providers";
import { S3ProtocolError, writeS3ErrorResponse } from "@buckit/s3-protocol";
import type { AlertService, RateLimiter, ServiceTelemetry } from "@buckit/telemetry";
import { createS3GatewayHandler } from "./gateway.js";

export interface CreateS3GatewayServerOptions {
  logger: BuckItLogger;
  checkPostgres: () => Promise<PostgresHealthResult>;
  checkRedis?: (() => Promise<DependencyCheckResult>) | undefined;
  prisma?: BuckItPrismaClient | undefined;
  kms?: KeyManagementProvider | undefined;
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

export function createS3GatewayServer(options: CreateS3GatewayServerOptions): Server {
  const s3Handler =
    options.prisma && options.kms
      ? createS3GatewayHandler({
          prisma: options.prisma,
          kms: options.kms,
          logger: options.logger,
          region: options.region,
          maxClockSkewSeconds: options.maxClockSkewSeconds,
          allowUnsignedPayload: options.allowUnsignedPayload,
          allowStreamingPayload: options.allowStreamingPayload,
          driveSegmentSizeBytes: options.driveSegmentSizeBytes,
          s3PartSizeBytes: options.s3PartSizeBytes,
          minMultipartPartSizeBytes: options.minMultipartPartSizeBytes,
          maxObjectSizeBytes: options.maxObjectSizeBytes,
          maxPartSizeBytes: options.maxPartSizeBytes,
          maxMultipartParts: options.maxMultipartParts,
          uploadConcurrency: options.uploadConcurrency,
          googleOAuthConfig: options.googleOAuthConfig,
          googleTransport: options.googleTransport,
          driveDataTransport: options.driveDataTransport,
          s3DataTransport: options.s3DataTransport,
          metering: options.metering,
          rateLimiter: options.rateLimiter,
          telemetry: options.telemetry,
          alerts: options.alerts,
          now: options.now,
        })
      : undefined;

  return createNodeOperationalServer({
    service: "s3-gateway",
    logger: options.logger,
    checkPostgres: options.checkPostgres,
    checkRedis: options.checkRedis,
    telemetry: options.telemetry,
    // Disable total request timeout so multi-GB streaming transfers are not aborted mid-flight;
    // keep headersTimeout bounded (60s) to defend against slowloris headers.
    requestTimeoutMs: 0,
    headersTimeoutMs: 60_000,
    keepAliveTimeoutMs: 65_000,
    fallbackHandler: async (req, res, context) => {
      if (s3Handler) {
        await s3Handler(req, res, context);
        return;
      }

      writeS3ErrorResponse(
        res,
        new S3ProtocolError(
          "NotImplemented",
          "S3 gateway authentication dependencies are not configured",
        ),
        {
          requestId: context.requestId,
          resource: context.pathname,
          method: req.method,
        },
      );
    },
  });
}
