import { redactStringSecrets } from "@buckit/logger";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool, type PoolConfig } from "pg";
import { PrismaClient } from "./generated/prisma/client.js";

export * from "./generated/prisma/client.js";
export * from "./roles.js";

export type PgPool = Pool;
export type BuckItPrismaClient = PrismaClient;

export interface CreatePgPoolOptions {
  connectionString: string;
  max?: number | undefined;
  connectionTimeoutMillis?: number | undefined;
  idleTimeoutMillis?: number | undefined;
  onError?: ((error: Error) => void) | undefined;
}

export interface PostgresHealthResult {
  status: "ok" | "error";
  latencyMs: number;
  error?: string | undefined;
}

export interface QueryablePool {
  query(text: string): Promise<unknown>;
}

/**
 * Creates a bounded PostgreSQL connection pool.
 */
export function createPgPool(options: CreatePgPoolOptions): PgPool {
  const poolConfig: PoolConfig = {
    connectionString: options.connectionString,
    max: options.max ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMillis ?? 3000,
    idleTimeoutMillis: options.idleTimeoutMillis ?? 30000,
  };

  const pool = new Pool(poolConfig);
  if (options.onError) {
    pool.on("error", options.onError);
  }
  return pool;
}

/**
 * Creates a Prisma 7 client backed by an existing pg Pool via @prisma/adapter-pg.
 */
export function createPrismaClient(pool: PgPool): BuckItPrismaClient {
  const adapter = new PrismaPg(pool);
  return new PrismaClient({ adapter });
}

/**
 * Verifies PostgreSQL connectivity with a bounded timeout and secret-redacted error output.
 */
export async function checkPostgresHealth(
  pool: QueryablePool,
  timeoutMs = 2000,
): Promise<PostgresHealthResult> {
  const startedAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      pool.query("SELECT 1 AS ok"),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`PostgreSQL health check timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);

    return {
      status: "ok",
      latencyMs: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      latencyMs: Math.round(performance.now() - startedAt),
      error: redactStringSecrets(rawMessage),
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function closePgPool(pool: PgPool): Promise<void> {
  await pool.end();
}
