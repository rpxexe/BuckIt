import type {
  AlertCategory,
  AlertSeverity,
  AlertStatus,
  BuckItPrismaClient,
  OperationalAlert,
  Prisma,
} from "@buckit/db";
import { redactObjectSecrets, redactStringSecrets, type BuckItLogger } from "@buckit/logger";
import type { TelemetryRegistry } from "./otel.js";

export interface EmitAlertInput {
  organizationId?: string | null | undefined;
  severity: AlertSeverity;
  category: AlertCategory;
  title: string;
  message: string;
  sourceService: string;
  dedupeKey?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface AlertServiceOptions {
  prisma?: BuckItPrismaClient | undefined;
  logger?: BuckItLogger | undefined;
  metrics?: TelemetryRegistry | undefined;
  webhookUrl?: string | undefined;
  validateWebhookUrl?: ((url: string) => Promise<void> | void) | undefined;
}

export class AlertService {
  private readonly prisma?: BuckItPrismaClient | undefined;
  private readonly logger?: BuckItLogger | undefined;
  private readonly metrics?: TelemetryRegistry | undefined;
  private readonly webhookUrl?: string | undefined;
  private readonly validateWebhookUrl?: ((url: string) => Promise<void> | void) | undefined;

  constructor(options: AlertServiceOptions = {}) {
    this.prisma = options.prisma;
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.webhookUrl = options.webhookUrl;
    this.validateWebhookUrl = options.validateWebhookUrl;
  }

  async emitAlert(input: EmitAlertInput): Promise<OperationalAlert | null> {
    const safeTitle = redactStringSecrets(input.title).slice(0, 240);
    const safeMessage = redactStringSecrets(input.message).slice(0, 2000);
    const safeMeta = (redactObjectSecrets(input.metadata ?? {}) ?? {}) as Prisma.InputJsonValue;

    this.metrics?.incCounter("buckit_alerts_emitted_total", "Operational alerts emitted", 1, {
      severity: input.severity,
      category: input.category,
    });

    if (input.severity === "CRITICAL") {
      this.logger?.error(
        {
          alertCategory: input.category,
          organizationId: input.organizationId ?? null,
          dedupeKey: input.dedupeKey,
          metadata: safeMeta,
        },
        `ALERT [CRITICAL]: ${safeTitle} - ${safeMessage}`,
      );
    } else if (input.severity === "WARNING") {
      this.logger?.warn(
        {
          alertCategory: input.category,
          organizationId: input.organizationId ?? null,
          dedupeKey: input.dedupeKey,
        },
        `ALERT [WARNING]: ${safeTitle} - ${safeMessage}`,
      );
    } else {
      this.logger?.info(
        { alertCategory: input.category, organizationId: input.organizationId ?? null },
        `ALERT [INFO]: ${safeTitle}`,
      );
    }

    let persisted: OperationalAlert | null = null;
    if (this.prisma && "operationalAlert" in this.prisma && this.prisma.operationalAlert) {
      try {
        if (input.dedupeKey) {
          const existing = await this.prisma.operationalAlert.findFirst({
            where: {
              dedupeKey: input.dedupeKey,
              status: { in: ["OPEN", "ACKNOWLEDGED"] },
            },
          });
          if (existing) {
            persisted = await this.prisma.operationalAlert.update({
              where: { id: existing.id },
              data: {
                severity: input.severity,
                title: safeTitle,
                message: safeMessage,
                metadata: safeMeta,
              },
            });
          }
        }
        if (!persisted) {
          persisted = await this.prisma.operationalAlert.create({
            data: {
              organizationId: input.organizationId ?? null,
              severity: input.severity,
              category: input.category,
              title: safeTitle,
              message: safeMessage,
              sourceService: input.sourceService,
              dedupeKey: input.dedupeKey ?? null,
              metadata: safeMeta,
              status: "OPEN",
            },
          });
        }
      } catch (dbErr) {
        this.logger?.warn(
          { err: dbErr, category: input.category },
          "failed persisting operational alert to database",
        );
      }
    }

    if (this.webhookUrl) {
      try {
        await this.validateWebhookUrl?.(this.webhookUrl);
        await fetch(this.webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: persisted?.id ?? null,
            severity: input.severity,
            category: input.category,
            title: safeTitle,
            message: safeMessage,
            sourceService: input.sourceService,
            organizationId: input.organizationId ?? null,
            metadata: safeMeta,
            emittedAt: new Date().toISOString(),
          }),
          signal: AbortSignal.timeout(3000),
        });
      } catch (hookErr) {
        this.logger?.warn({ err: hookErr }, "failed dispatching alert webhook");
      }
    }

    return persisted;
  }

  async listAlerts(params: {
    organizationId?: string | undefined;
    status?: AlertStatus | undefined;
    limit?: number | undefined;
  }): Promise<OperationalAlert[]> {
    if (!this.prisma) return [];
    return this.prisma.operationalAlert.findMany({
      where: {
        ...(params.organizationId !== undefined ? { organizationId: params.organizationId } : {}),
        ...(params.status !== undefined ? { status: params.status } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: Math.min(200, Math.max(1, params.limit ?? 50)),
    });
  }

  async transitionAlert(params: {
    id: string;
    organizationId?: string | undefined;
    status: "ACKNOWLEDGED" | "RESOLVED";
    actorUserId: string;
    now?: Date | undefined;
  }): Promise<OperationalAlert | null> {
    if (!this.prisma) return null;
    const existing = await this.prisma.operationalAlert.findUnique({ where: { id: params.id } });
    if (
      !existing ||
      (params.organizationId !== undefined && existing.organizationId !== params.organizationId)
    ) {
      return null;
    }
    const now = params.now ?? new Date();
    return this.prisma.operationalAlert.update({
      where: { id: existing.id },
      data: {
        status: params.status,
        acknowledgedById: params.actorUserId,
        ...(params.status === "RESOLVED" ? { resolvedAt: now } : {}),
      },
    });
  }
}
