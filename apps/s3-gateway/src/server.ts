import { parseEnv, s3GatewayEnvSchema } from "@buckit/env";
import { serveNodeService } from "@buckit/health";
import { createS3GatewayServer } from "./app.js";

const env = parseEnv(s3GatewayEnvSchema, process.env, "s3-gateway");

serveNodeService({
  service: "s3-gateway",
  host: env.HOST,
  port: env.PORT,
  logLevel: env.LOG_LEVEL,
  databaseUrl: env.DATABASE_URL,
  databasePoolMax: env.DATABASE_POOL_MAX,
  databaseHealthTimeoutMs: env.DATABASE_HEALTH_TIMEOUT_MS,
  redisUrl: env.REDIS_URL,
  redisHealthTimeoutMs: env.REDIS_HEALTH_TIMEOUT_MS,
  buildServer: createS3GatewayServer,
});
