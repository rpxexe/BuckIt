import type { Server } from "node:http";
import type { PostgresHealthResult } from "@buckit/db";
import {
  createNodeOperationalServer,
  writeJsonResponse,
  type DependencyCheckResult,
} from "@buckit/health";
import type { BuckItLogger } from "@buckit/logger";

export interface CreateS3GatewayServerOptions {
  logger: BuckItLogger;
  checkPostgres: () => Promise<PostgresHealthResult>;
  checkRedis?: (() => Promise<DependencyCheckResult>) | undefined;
}

export function createS3GatewayServer(options: CreateS3GatewayServerOptions): Server {
  return createNodeOperationalServer({
    service: "s3-gateway",
    logger: options.logger,
    checkPostgres: options.checkPostgres,
    checkRedis: options.checkRedis,
    fallbackHandler: (_req, res, { requestId }) => {
      writeJsonResponse(res, 501, {
        error: "NotImplemented",
        message: "S3 storage endpoints are not implemented in Phase 1",
        requestId,
      });
    },
  });
}
