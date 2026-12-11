import { describe, expect, it } from "vitest";
import { ValidationError } from "./errors.js";
import {
  addMemberInputSchema,
  createOrganizationInputSchema,
  createProjectInputSchema,
  listAuditEventsQuerySchema,
  updateProjectInputSchema,
  validateInput,
} from "./schemas.js";

describe("@buckit/identity schemas", () => {
  it("validates and normalizes organization and member inputs", () => {
    const org = validateInput(createOrganizationInputSchema, {
      name: "  Acme Storage  ",
      slug: "acme-storage",
    });
    expect(org).toEqual({ name: "Acme Storage", slug: "acme-storage" });

    const member = validateInput(addMemberInputSchema, {
      email: "  USER@Example.COM ",
      roleKey: "MEMBER",
    });
    expect(member).toEqual({ email: "user@example.com", roleKey: "MEMBER" });
  });

  it("rejects invalid slugs, empty updates, and out-of-range limits", () => {
    expect(() =>
      validateInput(createProjectInputSchema, {
        name: "Valid Name",
        slug: "INVALID_SLUG!",
      }),
    ).toThrow(ValidationError);

    expect(() => validateInput(updateProjectInputSchema, {})).toThrow(ValidationError);

    expect(() => validateInput(listAuditEventsQuerySchema, { limit: 500 })).toThrow(
      ValidationError,
    );
  });
});
