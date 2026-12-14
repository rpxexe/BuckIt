import { describe, expect, it } from "vitest";
import {
  EnvValidationError,
  dashboardEnvSchema,
  managementApiEnvSchema,
  parseEnv,
  s3GatewayEnvSchema,
  workerEnvSchema,
} from "./index.js";

const TEST_AUTH_SECRET = "0123456789abcdef0123456789abcdef";
const TEST_ENCRYPTION_KEY_ID = "k1";
const TEST_ENCRYPTION_KEYS = `k1:${"ab".repeat(32)}`;

describe("@buckit/env", () => {
  it("parses valid management-api env with defaults", () => {
    const env = parseEnv(
      managementApiEnvSchema,
      {
        DATABASE_URL: "postgresql://buckit:secret@localhost:5432/buckit",
        AUTH_SECRET: TEST_AUTH_SECRET,
        CREDENTIALS_ENCRYPTION_KEYS: TEST_ENCRYPTION_KEYS,
        CREDENTIALS_ACTIVE_KEY_ID: TEST_ENCRYPTION_KEY_ID,
      },
      "management-api",
    );

    expect(env.NODE_ENV).toBe("development");
    expect(env.LOG_LEVEL).toBe("info");
    expect(env.HOST).toBe("0.0.0.0");
    expect(env.PORT).toBe(3001);
    expect(env.TRUST_PROXY).toBe(false);
    expect(env.DATABASE_POOL_MAX).toBe(10);
    expect(env.REDIS_URL).toBeUndefined();
    expect(env.TRUSTED_ORIGINS).toEqual(["http://localhost:3000", "http://localhost:3001"]);
    expect(env.CREDENTIALS_ACTIVE_KEY_ID).toBe("k1");
  });

  it("assigns distinct default ports for all four services", () => {
    const base = { DATABASE_URL: "postgres://buckit:secret@localhost:5432/buckit" };
    expect(parseEnv(dashboardEnvSchema, base, "dashboard").PORT).toBe(3000);
    expect(
      parseEnv(
        managementApiEnvSchema,
        {
          ...base,
          AUTH_SECRET: TEST_AUTH_SECRET,
          CREDENTIALS_ENCRYPTION_KEYS: TEST_ENCRYPTION_KEYS,
          CREDENTIALS_ACTIVE_KEY_ID: TEST_ENCRYPTION_KEY_ID,
        },
        "management-api",
      ).PORT,
    ).toBe(3001);
    expect(parseEnv(s3GatewayEnvSchema, base, "s3-gateway").PORT).toBe(3002);
    expect(
      parseEnv(
        workerEnvSchema,
        {
          ...base,
          CREDENTIALS_ENCRYPTION_KEYS: TEST_ENCRYPTION_KEYS,
          CREDENTIALS_ACTIVE_KEY_ID: TEST_ENCRYPTION_KEY_ID,
        },
        "worker",
      ).PORT,
    ).toBe(3003);
  });

  it("rejects weak AUTH_SECRET and invalid encryption keys without leaking values", () => {
    const weakSecret = "too-short-secret-value";
    const badKey = "short-key-material";
    let caught: unknown;
    try {
      parseEnv(
        managementApiEnvSchema,
        {
          DATABASE_URL: "postgres://buckit:secret@localhost:5432/buckit",
          AUTH_SECRET: weakSecret,
          CREDENTIALS_ENCRYPTION_KEYS: `k1:${badKey}`,
          CREDENTIALS_ACTIVE_KEY_ID: "k1",
        },
        "management-api",
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.message).toContain("AUTH_SECRET");
    expect(err.message).toContain("CREDENTIALS_ENCRYPTION_KEYS");
    expect(err.message).not.toContain(weakSecret);
    expect(err.message).not.toContain(badKey);
  });

  it("treats empty REDIS_URL as undefined and accepts valid redis:// URLs", () => {
    const withoutRedis = parseEnv(
      s3GatewayEnvSchema,
      {
        DATABASE_URL: "postgres://buckit:secret@localhost:5432/buckit",
        REDIS_URL: "   ",
      },
      "s3-gateway",
    );
    expect(withoutRedis.REDIS_URL).toBeUndefined();

    const withRedis = parseEnv(
      s3GatewayEnvSchema,
      {
        DATABASE_URL: "postgres://buckit:secret@localhost:5432/buckit",
        REDIS_URL: "rediss://default:token@redis.internal:6379",
      },
      "s3-gateway",
    );
    expect(withRedis.REDIS_URL).toBe("rediss://default:token@redis.internal:6379");
  });

  it("rejects invalid env and does not leak secret values in error messages", () => {
    const secretLikeValue = "mysql://user:super-sensitive-secret-123@db/app";
    let caught: unknown;
    try {
      parseEnv(
        workerEnvSchema,
        {
          DATABASE_URL: secretLikeValue,
          PORT: "99999",
          CREDENTIALS_ENCRYPTION_KEYS: TEST_ENCRYPTION_KEYS,
          CREDENTIALS_ACTIVE_KEY_ID: TEST_ENCRYPTION_KEY_ID,
        },
        "worker",
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.message).toContain("DATABASE_URL");
    expect(err.message).toContain("PORT");
    expect(err.message).not.toContain("super-sensitive-secret-123");
    expect(err.message).not.toContain(secretLikeValue);
  });

  it("parses s3-gateway protocol defaults and validates optional KMS keyring", () => {
    const defaults = parseEnv(
      s3GatewayEnvSchema,
      {
        DATABASE_URL: "postgres://buckit:secret@localhost:5432/buckit",
      },
      "s3-gateway",
    );
    expect(defaults.S3_REGION).toBe("us-east-1");
    expect(defaults.S3_MAX_CLOCK_SKEW_SECONDS).toBe(900);
    expect(defaults.S3_ALLOW_UNSIGNED_PAYLOAD).toBe(true);
    expect(defaults.S3_ALLOW_STREAMING_PAYLOAD).toBe(true);

    const configured = parseEnv(
      s3GatewayEnvSchema,
      {
        DATABASE_URL: "postgres://buckit:secret@localhost:5432/buckit",
        S3_REGION: "eu-central-1",
        S3_MAX_CLOCK_SKEW_SECONDS: "300",
        S3_ALLOW_UNSIGNED_PAYLOAD: "false",
        S3_ALLOW_STREAMING_PAYLOAD: "false",
        CREDENTIALS_ENCRYPTION_KEYS: TEST_ENCRYPTION_KEYS,
        CREDENTIALS_ACTIVE_KEY_ID: TEST_ENCRYPTION_KEY_ID,
      },
      "s3-gateway",
    );
    expect(configured.S3_REGION).toBe("eu-central-1");
    expect(configured.S3_MAX_CLOCK_SKEW_SECONDS).toBe(300);
    expect(configured.S3_ALLOW_UNSIGNED_PAYLOAD).toBe(false);
    expect(configured.S3_ALLOW_STREAMING_PAYLOAD).toBe(false);
    expect(configured.CREDENTIALS_ACTIVE_KEY_ID).toBe("k1");

    expect(() =>
      parseEnv(
        s3GatewayEnvSchema,
        {
          DATABASE_URL: "postgres://buckit:secret@localhost:5432/buckit",
          CREDENTIALS_ENCRYPTION_KEYS: TEST_ENCRYPTION_KEYS,
        },
        "s3-gateway",
      ),
    ).toThrow(EnvValidationError);
  });
});
