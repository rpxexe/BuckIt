import { Inngest, eventType } from "inngest";
import { z } from "zod";

export const DRIVE_REFRESH_REQUESTED_EVENT = "buckit/provider.gdrive.refresh.requested" as const;

export const driveRefreshRequestedDataSchema = z.object({
  organizationId: z.string().uuid(),
  connectionId: z.string().uuid(),
  reason: z.enum(["scheduled", "manual", "pool_refresh"]),
});

export type DriveRefreshRequestedData = z.infer<typeof driveRefreshRequestedDataSchema>;

export const driveRefreshRequestedEvent = eventType(DRIVE_REFRESH_REQUESTED_EVENT, {
  schema: driveRefreshRequestedDataSchema,
});

export interface CreateInngestClientOptions {
  appId?: string | undefined;
  eventKey?: string | undefined;
  baseUrl?: string | undefined;
  isDev?: boolean | undefined;
}

export function createBuckItInngestClient(options: CreateInngestClientOptions = {}) {
  return new Inngest({
    id: options.appId ?? "buckit",
    ...(options.eventKey !== undefined ? { eventKey: options.eventKey } : {}),
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
    ...(options.isDev !== undefined ? { isDev: options.isDev } : {}),
  });
}

export type BuckItInngestClient = ReturnType<typeof createBuckItInngestClient>;
