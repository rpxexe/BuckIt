import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { PostgresHealthResult } from "@buckit/db";
import {
  createNodeOperationalServer,
  writeJsonResponse,
  type DependencyCheckResult,
} from "@buckit/health";
import type { BuckItInngestClient } from "@buckit/inngest-events";
import type { BuckItLogger } from "@buckit/logger";
import type { ProviderConnectionService, StoragePoolService } from "@buckit/providers";
import type { BucketStorageService } from "@buckit/storage";
import { serve } from "inngest/node";
import { createWorkerFunctions } from "./jobs/drive-refresh.js";

export type InngestNodeRequestHandler = (req: IncomingMessage, res: ServerResponse) => unknown;

export interface CreateWorkerServerOptions {
  logger: BuckItLogger;
  checkPostgres: () => Promise<PostgresHealthResult>;
  checkRedis?: (() => Promise<DependencyCheckResult>) | undefined;
  inngest?: BuckItInngestClient | undefined;
  inngestSigningKey?: string | undefined;
  providerService?: ProviderConnectionService | undefined;
  poolService?: StoragePoolService | undefined;
  storageService?: BucketStorageService | undefined;
  inngestHandler?: InngestNodeRequestHandler | undefined;
}

export function createWorkerServer(options: CreateWorkerServerOptions): Server {
  let inngestHandler = options.inngestHandler;

  if (!inngestHandler && options.inngest && options.providerService && options.poolService) {
    const functions = createWorkerFunctions({
      inngest: options.inngest,
      providerService: options.providerService,
      poolService: options.poolService,
      storageService: options.storageService,
      logger: options.logger,
    });
    inngestHandler = serve({
      client: options.inngest,
      functions,
      servePath: "/api/inngest",
      ...(options.inngestSigningKey !== undefined ? { signingKey: options.inngestSigningKey } : {}),
    });
  }

  return createNodeOperationalServer({
    service: "worker",
    logger: options.logger,
    checkPostgres: options.checkPostgres,
    checkRedis: options.checkRedis,
    fallbackHandler: async (req, res, { pathname, requestId }) => {
      if (pathname === "/api/inngest") {
        if (inngestHandler) {
          await inngestHandler(req, res);
          return;
        }
        writeJsonResponse(res, 503, {
          error: "ServiceUnavailable",
          message: "Inngest worker functions are not configured",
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
