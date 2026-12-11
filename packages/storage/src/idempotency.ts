import { createHash, randomUUID } from "node:crypto";
import { Prisma, type IdempotencyRecord } from "@buckit/db";
import { isPrismaUniqueViolation, type DbClient } from "@buckit/identity";
import { IdempotencyConflictError } from "./errors.js";

const DEFAULT_IDEMPOTENCY_TTL_SECONDS = 86_400;

function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = canonicalize(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Produces a deterministic SHA-256 hex digest of normalized request payloads
 * so Idempotency-Key reuse with altered parameters can be rejected reliably.
 */
export function computeCanonicalRequestHash(payload: unknown): string {
  const serialized = JSON.stringify(canonicalize(payload));
  return createHash("sha256").update(serialized, "utf8").digest("hex");
}

export type ClaimIdempotencyResult =
  { replay: true; record: IdempotencyRecord } | { replay: false; record: IdempotencyRecord };

/**
 * Claims an idempotency slot in PostgreSQL for (organizationId, operationType, scopeKey, idempotencyKey).
 */
export async function claimIdempotentOperation(
  db: DbClient,
  params: {
    organizationId: string;
    operationType: string;
    scopeKey: string;
    idempotencyKey: string;
    requestHash: string;
    ttlSeconds?: number | undefined;
    now?: Date | undefined;
  },
): Promise<ClaimIdempotencyResult> {
  const now = params.now ?? new Date();
  const expiresAt = new Date(
    now.getTime() + (params.ttlSeconds ?? DEFAULT_IDEMPOTENCY_TTL_SECONDS) * 1000,
  );

  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (typeof db.$queryRaw === "function") {
      const candidateId = randomUUID();
      const rows = await db.$queryRaw<Array<{ id: string }>>`
        INSERT INTO idempotency_records (
          id, organization_id, operation_type, scope_key, idempotency_key,
          request_hash, status, expires_at, created_at, updated_at
        ) VALUES (
          ${candidateId},
          ${params.organizationId},
          ${params.operationType},
          ${params.scopeKey},
          ${params.idempotencyKey},
          ${params.requestHash},
          'IN_PROGRESS'::"IdempotencyStatus",
          ${expiresAt},
          ${now},
          ${now}
        )
        ON CONFLICT (organization_id, operation_type, scope_key, idempotency_key) DO NOTHING
        RETURNING id
      `;
      if (rows.length > 0) {
        const created = await db.idempotencyRecord.findUnique({ where: { id: rows[0]!.id } });
        if (created) {
          return { replay: false, record: created };
        }
      }
    } else {
      try {
        const created = await db.idempotencyRecord.create({
          data: {
            organizationId: params.organizationId,
            operationType: params.operationType,
            scopeKey: params.scopeKey,
            idempotencyKey: params.idempotencyKey,
            requestHash: params.requestHash,
            status: "IN_PROGRESS",
            expiresAt,
          },
        });
        return { replay: false, record: created };
      } catch (error) {
        if (!isPrismaUniqueViolation(error)) {
          throw error;
        }
      }
    }

    const existing = await db.idempotencyRecord.findUnique({
      where: {
        organizationId_operationType_scopeKey_idempotencyKey: {
          organizationId: params.organizationId,
          operationType: params.operationType,
          scopeKey: params.scopeKey,
          idempotencyKey: params.idempotencyKey,
        },
      },
    });

    if (!existing) {
      continue;
    }

    if (existing.expiresAt.getTime() <= now.getTime()) {
      await db.idempotencyRecord.deleteMany({
        where: { id: existing.id, expiresAt: { lte: now } },
      });
      continue;
    }

    if (existing.requestHash !== params.requestHash) {
      throw new IdempotencyConflictError(
        "IDEMPOTENCY_KEY_MISMATCH",
        "Idempotency-Key was already used with a different request payload",
      );
    }

    if (existing.status === "COMPLETED") {
      return { replay: true, record: existing };
    }

    if (existing.status === "IN_PROGRESS") {
      throw new IdempotencyConflictError(
        "IDEMPOTENCY_IN_PROGRESS",
        "Another request with this Idempotency-Key is currently in progress",
      );
    }

    // FAILED prior attempt with matching requestHash can be retried cleanly
    const reset = await db.idempotencyRecord.update({
      where: { id: existing.id },
      data: {
        status: "IN_PROGRESS",
        responseStatusCode: null,
        responseBody: Prisma.DbNull,
        expiresAt,
      },
    });
    return { replay: false, record: reset };
  }

  throw new IdempotencyConflictError(
    "IDEMPOTENCY_IN_PROGRESS",
    "Unable to claim idempotency record after concurrent contention",
  );
}

export async function finalizeIdempotentOperation(
  db: DbClient,
  recordId: string,
  params: {
    status: "COMPLETED" | "FAILED";
    statusCode: number;
    responseBody: unknown;
    uploadOperationId?: string | undefined;
  },
): Promise<void> {
  const sanitized = canonicalize(params.responseBody);
  await db.idempotencyRecord.update({
    where: { id: recordId },
    data: {
      status: params.status,
      responseStatusCode: params.statusCode,
      responseBody: sanitized === null ? Prisma.DbNull : (sanitized as Prisma.InputJsonValue),
      ...(params.uploadOperationId !== undefined
        ? { uploadOperationId: params.uploadOperationId }
        : {}),
    },
  });
}
