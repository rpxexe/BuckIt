import { PERMISSIONS } from "@buckit/db";
import { describe, expect, it } from "vitest";
import { ForbiddenError } from "./errors.js";
import { assertCanManageRole, assertPermission, roleHasPermission } from "./rbac.js";

describe("@buckit/identity RBAC", () => {
  it("grants expected permissions per role", () => {
    expect(roleHasPermission("OWNER", PERMISSIONS.ORG_DELETE)).toBe(true);
    expect(roleHasPermission("ADMIN", PERMISSIONS.ORG_DELETE)).toBe(false);
    expect(roleHasPermission("ADMIN", PERMISSIONS.AUDIT_READ)).toBe(true);
    expect(roleHasPermission("MEMBER", PERMISSIONS.PROJECT_CREATE)).toBe(true);
    expect(roleHasPermission("MEMBER", PERMISSIONS.PROJECT_DELETE)).toBe(false);
    expect(roleHasPermission("READONLY", PERMISSIONS.PROJECT_READ)).toBe(true);
    expect(roleHasPermission("READONLY", PERMISSIONS.PROJECT_CREATE)).toBe(false);
  });

  it("throws ForbiddenError when permission is missing", () => {
    expect(() => assertPermission("READONLY", PERMISSIONS.PROJECT_UPDATE)).toThrow(ForbiddenError);
    expect(() => assertPermission("MEMBER", PERMISSIONS.AUDIT_READ)).toThrow(ForbiddenError);
  });

  it("enforces role management hierarchy", () => {
    expect(() =>
      assertCanManageRole({
        actorRoleKey: "OWNER",
        targetCurrentRoleKey: "OWNER",
        nextRoleKey: "ADMIN",
      }),
    ).not.toThrow();

    expect(() =>
      assertCanManageRole({
        actorRoleKey: "ADMIN",
        targetCurrentRoleKey: "MEMBER",
        nextRoleKey: "ADMIN",
      }),
    ).not.toThrow();

    expect(() =>
      assertCanManageRole({
        actorRoleKey: "ADMIN",
        targetCurrentRoleKey: "MEMBER",
        nextRoleKey: "OWNER",
      }),
    ).toThrow(ForbiddenError);

    expect(() =>
      assertCanManageRole({
        actorRoleKey: "ADMIN",
        targetCurrentRoleKey: "OWNER",
        nextRoleKey: "ADMIN",
      }),
    ).toThrow(ForbiddenError);

    expect(() =>
      assertCanManageRole({
        actorRoleKey: "MEMBER",
        targetCurrentRoleKey: "READONLY",
        nextRoleKey: "MEMBER",
      }),
    ).toThrow(ForbiddenError);
  });
});
