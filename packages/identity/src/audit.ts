import type { AuditEvent, Prisma } from "@buckit/db";
import { redactStringSecrets } from "@buckit/logger";

const SENSITIVE_KEY_PATTERN =
  /^(password|pass|secret|secretaccesskey|accesstoken|refreshtoken|idtoken|token|authorization|cookie|set-cookie|authsecret|apikey)$/i;

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 6) {
    return "[TRUNCATED]";
  }
  if (typeof value === "string") {
    return redactStringSecrets(value);
  }
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeValue(entry, depth + 1);
      }
    }
    return out;
  }
  if (value === undefined) {
    return null;
  }
  if (typeof value === "bigint" || typeof value === "symbol") {
    return value.toString();
  }
  return "[UNSERIALIZABLE]";
}

export function sanitizeAuditMetadata(
  metadata: Record<string, unknown> | undefined,
): Prisma.InputJsonValue {
  if (!metadata) {
    return {};
  }
  return sanitizeValue(metadata) as Prisma.InputJsonValue;
}

export interface RecordAuditEventInput {
  organizationId?: string | null | undefined;
  actorUserId?: string | null | undefined;
  actorSessionId?: string | null | undefined;
  action: string;
  targetType: string;
  targetId: string;
  metadata?: Record<string, unknown> | undefined;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
  requestId?: string | null | undefined;
}

export interface AuditEventWriter {
  auditEvent: {
    create(args: { data: Prisma.AuditEventUncheckedCreateInput }): Promise<AuditEvent>;
    findMany(args: {
      where: Prisma.AuditEventWhereInput;
      orderBy: { createdAt: "desc" };
      take: number;
    }): Promise<AuditEvent[]>;
  };
}

export class AuditEventRepository {
  async record(db: AuditEventWriter, input: RecordAuditEventInput): Promise<AuditEvent> {
    return db.auditEvent.create({
      data: {
        organizationId: input.organizationId ?? null,
        actorUserId: input.actorUserId ?? null,
        actorSessionId: input.actorSessionId ?? null,
        action: input.action,
        targetType: input.targetType,
        targetId: input.targetId,
        metadata: sanitizeAuditMetadata(input.metadata),
        ipAddress: input.ipAddress ?? null,
        userAgent: input.userAgent ?? null,
        requestId: input.requestId ?? null,
      },
    });
  }

  async listByOrganization(
    db: AuditEventWriter,
    organizationId: string,
    options: { limit: number; action?: string | undefined },
  ): Promise<AuditEvent[]> {
    return db.auditEvent.findMany({
      where: {
        organizationId,
        ...(options.action !== undefined ? { action: options.action } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: options.limit,
    });
  }
}
