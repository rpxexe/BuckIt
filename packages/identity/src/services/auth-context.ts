import type { Permission } from "@buckit/db";
import { ForbiddenError } from "../errors.js";
import { assertPermission } from "../rbac.js";
import type {
  ActiveMembershipContext,
  MembershipRepository,
} from "../repositories/membership-repository.js";
import type { DbClient } from "../repositories/prisma.js";
import { uuidSchema, validateInput } from "../schemas.js";
import type { AuthenticatedActor } from "./actor.js";

/**
 * Enforces server-side organization scoping and optional RBAC permission at the service boundary.
 * Always throws ForbiddenError when the actor lacks an active membership in the target org,
 * avoiding leaking whether a foreign organization ID exists.
 */
export async function requireActiveOrgMembership(
  db: DbClient,
  membershipRepo: MembershipRepository,
  actor: AuthenticatedActor,
  organizationId: string,
  requiredPermission?: Permission,
): Promise<ActiveMembershipContext> {
  const validOrgId = validateInput(uuidSchema, organizationId);
  const membership = await membershipRepo.findActiveMembership(db, validOrgId, actor.userId);
  if (!membership) {
    throw new ForbiddenError("Organization access denied");
  }

  if (requiredPermission !== undefined) {
    assertPermission(membership.role.key, requiredPermission);
  }

  return membership;
}
