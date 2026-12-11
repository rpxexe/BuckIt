import type { IncomingMessage, ServerResponse } from "node:http";
import type { BuckItLogger } from "@buckit/logger";
import type { FastifyInstance, RawServerDefault } from "fastify";

export type ManagementApiInstance = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse,
  BuckItLogger
>;
