import type { Server } from "node:http";
import type { PostgresHealthResult } from "@buckit/db";
import {
  createNodeOperationalServer,
  writeJsonResponse,
  type DependencyCheckResult,
} from "@buckit/health";
import type { BuckItLogger } from "@buckit/logger";

export interface CreateWorkerServerOptions {
  logger: BuckItLogger;
  checkPostgres: () => Promise<PostgresHealthResult>;
  checkRedis?: (() => Promise<DependencyCheckResult>) | undefined;
}

export function createWorkerServer(options: CreateWorkerServerOptions): Server {
  return createNodeOperationalServer({
    service: "worker",
    logger: options.logger,
    checkPostgres: options.checkPostgres,
    checkRedis: options.checkRedis,
    fallbackHandler: (_req, res, { pathname, requestId }) => {
      if (pathname === "/api/inngest") {
        writeJsonResponse(res, 501, {
          error: "NotImplemented",
          message: "Background job handlers are not implemented in Phase 1",
          requestId,
        });
        return;
      }

      writeJsonResponse(res, 404, {
        error: "NotFound",
        message: "Route not found",
        requestId,
      });
    },
  });
}
