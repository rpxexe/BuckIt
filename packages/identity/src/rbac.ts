import { SYSTEM_ROLE_MAP, type Permission, type RoleKey } from "@buckit/db";
import { ForbiddenError } from "./errors.js";

export function roleHasPermission(roleKey: RoleKey, permission: Permission): boolean {
  const role = SYSTEM_ROLE_MAP[roleKey];
  return role.permissions.includes(permission);
}

export function assertPermission(roleKey: RoleKey, permission: Permission): void {
  if (!roleHasPermission(roleKey, permission)) {
    throw new ForbiddenError(`Role ${roleKey} lacks required permission ${permission}`);
  }
}

export interface ManageRoleCheck {
  actorRoleKey: RoleKey;
  targetCurrentRoleKey?: RoleKey | undefined;
  nextRoleKey?: RoleKey | undefined;
}

/**
 * Enforces role-management hierarchy:
 * - Only OWNER may assign OWNER, modify an existing OWNER, or remove an OWNER.
 * - ADMIN may manage ADMIN, MEMBER, and READONLY roles.
 * - MEMBER and READONLY cannot manage memberships.
 */
export function assertCanManageRole({
  actorRoleKey,
  targetCurrentRoleKey,
  nextRoleKey,
}: ManageRoleCheck): void {
  if (actorRoleKey !== "OWNER" && actorRoleKey !== "ADMIN") {
    throw new ForbiddenError(`Role ${actorRoleKey} cannot manage organization memberships`);
  }

  if (actorRoleKey === "ADMIN") {
    if (targetCurrentRoleKey === "OWNER" || nextRoleKey === "OWNER") {
      throw new ForbiddenError("Only organization owners can manage the OWNER role");
    }
  }
}
