import { describe, expect, it, vi } from "vitest";
import { checkPostgresHealth } from "./index.js";

describe("@buckit/db", () => {
  it("returns ok when query succeeds", async () => {
    const pool = {
      query: vi.fn().mockResolvedValue({ rows: [{ ok: 1 }] }),
    };

    const result = await checkPostgresHealth(pool, 500);
    expect(result.status).toBe("ok");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.error).toBeUndefined();
    expect(pool.query).toHaveBeenCalledWith("SELECT 1 AS ok");
  });

  it("redacts credentials from connection failure messages", async () => {
    const pool = {
      query: vi
        .fn()
        .mockRejectedValue(
          new Error("ECONNREFUSED postgres://buckit:supersecret@localhost:5432/buckit"),
        ),
    };

    const result = await checkPostgresHealth(pool, 500);
    expect(result.status).toBe("error");
    expect(result.error).toContain("[REDACTED]");
    expect(result.error).not.toContain("supersecret");
  });

  it("times out cleanly when PostgreSQL hangs", async () => {
    const pool = {
      query: vi.fn().mockImplementation(() => new Promise(() => {})),
    };

    const result = await checkPostgresHealth(pool, 30);
    expect(result.status).toBe("error");
    expect(result.error).toContain("timed out after 30ms");
  });
});
