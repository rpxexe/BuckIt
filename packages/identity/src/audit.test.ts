import { describe, expect, it } from "vitest";
import { sanitizeAuditMetadata } from "./audit.js";

describe("@buckit/identity audit sanitization", () => {
  it("redacts sensitive keys and embedded credentials in audit metadata", () => {
    const sanitized = sanitizeAuditMetadata({
      slug: "acme-storage",
      password: "plain-password",
      nested: {
        secretAccessKey: "AKIASECRET",
        token: "tok_123",
        note: "Failed connecting to postgresql://user:dbpass@localhost:5432/buckit",
      },
    }) as Record<string, unknown>;

    expect(sanitized.slug).toBe("acme-storage");
    expect(sanitized.password).toBe("[REDACTED]");

    const nested = sanitized.nested as Record<string, unknown>;
    expect(nested.secretAccessKey).toBe("[REDACTED]");
    expect(nested.token).toBe("[REDACTED]");
    expect(nested.note).toContain("[REDACTED]");
    expect(nested.note).not.toContain("dbpass");
  });
});
