import { describe, expect, it } from "vitest";
import { buildAllowedUpstreamUrl } from "@/app/api/[...path]/route";
import { computeUsagePercentage, formatBytes, providerLabel, statusBadgeVariant } from "./format";
import { hasPermission } from "./types";

describe("dashboard BFF proxy & RBAC helpers", () => {
  it("allows only /api/auth/* and /api/v1/* proxy paths and blocks traversal/SSRF paths", () => {
    expect(buildAllowedUpstreamUrl(["auth", "sign-in", "email"], "", "http://localhost:3001")).toBe(
      "http://localhost:3001/api/auth/sign-in/email",
    );
    expect(
      buildAllowedUpstreamUrl(
        ["v1", "orgs", "org-1", "buckets"],
        "?limit=25",
        "http://127.0.0.1:3001",
      ),
    ).toBe("http://127.0.0.1:3001/api/v1/orgs/org-1/buckets?limit=25");

    expect(buildAllowedUpstreamUrl([], "")).toBeNull();
    expect(buildAllowedUpstreamUrl(["internal", "secrets"], "")).toBeNull();
    expect(buildAllowedUpstreamUrl(["v1", "..", "etc", "passwd"], "")).toBeNull();
    expect(buildAllowedUpstreamUrl(["v1", "orgs", "a\\b"], "")).toBeNull();
  });

  it("mirrors management API RBAC permission matrix cleanly", () => {
    expect(hasPermission("OWNER", "org:delete")).toBe(true);
    expect(hasPermission("ADMIN", "provider:create")).toBe(true);
    expect(hasPermission("ADMIN", "access_key:create")).toBe(true);
    expect(hasPermission("MEMBER", "access_key:create")).toBe(false);
    expect(hasPermission("MEMBER", "object:write")).toBe(true);
    expect(hasPermission("READONLY", "bucket:create")).toBe(false);
    expect(hasPermission("READONLY", "object:read")).toBe(true);
    expect(hasPermission(null, "org:read")).toBe(false);
  });

  it("formats byte counts, usage percentages, and provider statuses deterministically", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes("1048576")).toBe("1.00 MiB");
    expect(formatBytes(null)).toBe("—");
    expect(computeUsagePercentage("250", "1000")).toBe(25);
    expect(providerLabel("CLOUDFLARE_R2")).toBe("Cloudflare R2");
    expect(providerLabel("AWS_S3")).toBe("AWS S3");
    expect(providerLabel("MINIO")).toBe("MinIO");
    expect(statusBadgeVariant("CONNECTED")).toBe("success");
    expect(statusBadgeVariant("DEGRADED")).toBe("warning");
    expect(statusBadgeVariant("ERROR")).toBe("destructive");
  });
});
