import type { RoleKey } from "./generated/prisma/enums.js";

export const PERMISSIONS = {
  ORG_READ: "org:read",
  ORG_UPDATE: "org:update",
  ORG_DELETE: "org:delete",
  MEMBER_READ: "member:read",
  MEMBER_INVITE: "member:invite",
  MEMBER_UPDATE_ROLE: "member:update_role",
  MEMBER_REMOVE: "member:remove",
  PROJECT_READ: "project:read",
  PROJECT_CREATE: "project:create",
  PROJECT_UPDATE: "project:update",
  PROJECT_DELETE: "project:delete",
  PROVIDER_READ: "provider:read",
  PROVIDER_CREATE: "provider:create",
  PROVIDER_UPDATE: "provider:update",
  PROVIDER_DELETE: "provider:delete",
  AUDIT_READ: "audit:read",
} as const;

export type Permission = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export interface SystemRoleDefinition {
  key: RoleKey;
  name: string;
  description: string;
  rank: number;
  permissions: readonly Permission[];
}

export const SYSTEM_ROLES: readonly SystemRoleDefinition[] = [
  {
    key: "OWNER",
    name: "Owner",
    description: "Full administrative control over organization, members, projects, and audits.",
    rank: 100,
    permissions: [
      PERMISSIONS.ORG_READ,
      PERMISSIONS.ORG_UPDATE,
      PERMISSIONS.ORG_DELETE,
      PERMISSIONS.MEMBER_READ,
      PERMISSIONS.MEMBER_INVITE,
      PERMISSIONS.MEMBER_UPDATE_ROLE,
      PERMISSIONS.MEMBER_REMOVE,
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.PROJECT_CREATE,
      PERMISSIONS.PROJECT_UPDATE,
      PERMISSIONS.PROJECT_DELETE,
      PERMISSIONS.PROVIDER_READ,
      PERMISSIONS.PROVIDER_CREATE,
      PERMISSIONS.PROVIDER_UPDATE,
      PERMISSIONS.PROVIDER_DELETE,
      PERMISSIONS.AUDIT_READ,
    ],
  },
  {
    key: "ADMIN",
    name: "Admin",
    description: "Manage projects, members (excluding owners), and review audit events.",
    rank: 75,
    permissions: [
      PERMISSIONS.ORG_READ,
      PERMISSIONS.ORG_UPDATE,
      PERMISSIONS.MEMBER_READ,
      PERMISSIONS.MEMBER_INVITE,
      PERMISSIONS.MEMBER_UPDATE_ROLE,
      PERMISSIONS.MEMBER_REMOVE,
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.PROJECT_CREATE,
      PERMISSIONS.PROJECT_UPDATE,
      PERMISSIONS.PROJECT_DELETE,
      PERMISSIONS.PROVIDER_READ,
      PERMISSIONS.PROVIDER_CREATE,
      PERMISSIONS.PROVIDER_UPDATE,
      PERMISSIONS.PROVIDER_DELETE,
      PERMISSIONS.AUDIT_READ,
    ],
  },
  {
    key: "MEMBER",
    name: "Member",
    description: "Read organization details and create or update projects.",
    rank: 50,
    permissions: [
      PERMISSIONS.ORG_READ,
      PERMISSIONS.MEMBER_READ,
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.PROJECT_CREATE,
      PERMISSIONS.PROJECT_UPDATE,
      PERMISSIONS.PROVIDER_READ,
    ],
  },
  {
    key: "READONLY",
    name: "Read-Only",
    description: "Read-only visibility into organization, members, and projects.",
    rank: 10,
    permissions: [
      PERMISSIONS.ORG_READ,
      PERMISSIONS.MEMBER_READ,
      PERMISSIONS.PROJECT_READ,
      PERMISSIONS.PROVIDER_READ,
    ],
  },
] as const;

export const SYSTEM_ROLE_MAP: Readonly<Record<RoleKey, SystemRoleDefinition>> = {
  OWNER: SYSTEM_ROLES[0]!,
  ADMIN: SYSTEM_ROLES[1]!,
  MEMBER: SYSTEM_ROLES[2]!,
  READONLY: SYSTEM_ROLES[3]!,
};
