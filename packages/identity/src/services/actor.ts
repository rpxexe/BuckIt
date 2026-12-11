export interface AuthenticatedActor {
  userId: string;
  sessionId: string;
  email: string;
  name: string;
  activeOrganizationId?: string | null | undefined;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
  requestId?: string | null | undefined;
}

export function auditActorFields(actor: AuthenticatedActor) {
  return {
    actorUserId: actor.userId,
    actorSessionId: actor.sessionId,
    ipAddress: actor.ipAddress ?? null,
    userAgent: actor.userAgent ?? null,
    requestId: actor.requestId ?? null,
  };
}
