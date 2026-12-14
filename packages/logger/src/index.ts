import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";

export const REQUEST_ID_HEADER = "x-request-id";
const SAFE_REQUEST_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

export interface RequestContext {
  requestId: string;
  traceId?: string | undefined;
  spanId?: string | undefined;
}

const requestContextStorage = new AsyncLocalStorage<RequestContext>();

/**
 * Validates an incoming request ID header or generates a fresh UUIDv4.
 * Rejects malformed or oversized values to prevent log and header injection.
 */
export function resolveRequestId(rawHeader: string | string[] | undefined): string {
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    if (SAFE_REQUEST_ID_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return randomUUID();
}

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return requestContextStorage.run(context, fn);
}

export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}

export function getCurrentRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId;
}

/**
 * Redacts credentials embedded in connection strings, authorization headers, or query signatures.
 */
export function redactStringSecrets(input: string): string {
  return input
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]",
    )
    .replace(
      /(https?|postgres(?:ql)?|rediss?):\/\/([^:\s/@]+):([^@\s/]+)@/gi,
      "$1://$2:[REDACTED]@",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(
      /(AWS4-HMAC-SHA256\s+Credential=[^,\s]+,\s*SignedHeaders=[^,\s]+,\s*Signature=)([a-f0-9]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/(Signature|X-Amz-Signature|X-Amz-Security-Token)=([^&\s]+)/gi, "$1=[REDACTED]")
    .replace(/(Credential|X-Amz-Credential)=([^/&\s]+)/gi, "$1=[REDACTED]")
    .replace(
      /(access_token|refresh_token|client_secret|id_token|code_verifier|secret_access_key|secretAccessKey|password)=([^&\s,"']+)/gi,
      "$1=[REDACTED]",
    )
    .replace(/\bya29\.[A-Za-z0-9._-]{16,}/g, "[REDACTED]")
    .replace(/\b1\/\/[A-Za-z0-9._-]{16,}/g, "[REDACTED]");
}

const SENSITIVE_KEY_PATTERN =
  /^(password|secret|secretaccesskey|secretmaterialencrypted|secretverifierhash|accesskeysecret|accesstoken|refreshtoken|idtoken|clientsecret|codeverifier|credentialsencrypted|credentialsenvelope|wrappeddek|token|databaseurl|redisurl|authorization|cookie|set-cookie|x-amz-security-token|x-amz-signature|privatekey|encryptionkey|authsecret)$/i;

/**
 * Recursively clones an arbitrary value (including metadata, payloads, and Errors)
 * while redacting sensitive object keys and embedded credential strings.
 */
export function redactObjectSecrets(value: unknown, maxDepth = 8): unknown {
  const seen = new WeakSet<object>();

  function visit(current: unknown, depth: number): unknown {
    if (current === null || current === undefined) {
      return current;
    }
    if (typeof current === "string") {
      return redactStringSecrets(current);
    }
    if (typeof current === "bigint") {
      return current.toString();
    }
    if (typeof current !== "object") {
      return current;
    }
    if (depth >= maxDepth) {
      return "[Truncated]";
    }
    if (seen.has(current)) {
      return "[Circular]";
    }
    seen.add(current);

    if (current instanceof Date) {
      return current.toISOString();
    }
    if (current instanceof Error) {
      return {
        name: current.name,
        message: redactStringSecrets(current.message),
      };
    }
    if (Array.isArray(current)) {
      return current.map((item) => visit(item, depth + 1));
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(current)) {
      if (SENSITIVE_KEY_PATTERN.test(k.replace(/[-_]/g, ""))) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = visit(v, depth + 1);
      }
    }
    return out;
  }

  return visit(value, 0);
}

const REDACT_PATHS = [
  "password",
  "secret",
  "accessKeyId",
  "secretAccessKey",
  "accessToken",
  "refreshToken",
  "idToken",
  "clientSecret",
  "codeVerifier",
  "credentialsEncrypted",
  "credentialsEnvelope",
  "wrappedDek",
  "token",
  "databaseUrl",
  "redisUrl",
  "authorization",
  "cookie",
  "*.password",
  "*.secret",
  "*.accessKeyId",
  "*.secretAccessKey",
  "*.accessToken",
  "*.refreshToken",
  "*.idToken",
  "*.clientSecret",
  "*.codeVerifier",
  "*.credentialsEncrypted",
  "*.credentialsEnvelope",
  "*.wrappedDek",
  "*.token",
  "*.databaseUrl",
  "*.redisUrl",
  "*.authorization",
  "*.cookie",
  "req.headers.authorization",
  "req.headers.cookie",
  'req.headers["x-amz-security-token"]',
  'req.headers["x-amz-signature"]',
  'res.headers["set-cookie"]',
];

export type BuckItLogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

export interface CreateLoggerOptions {
  service: string;
  level?: BuckItLogLevel | undefined;
  destination?: DestinationStream | undefined;
}

export type BuckItLogger = Logger;

/**
 * Creates a structured JSON Pino logger with secret redaction and automatic requestId binding.
 */
export function createLogger(options: CreateLoggerOptions): BuckItLogger {
  const pinoOptions: LoggerOptions = {
    level: options.level ?? "info",
    base: {
      service: options.service,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: REDACT_PATHS,
      censor: "[REDACTED]",
    },
    mixin() {
      const ctx = getRequestContext();
      if (!ctx) return {};
      return {
        requestId: ctx.requestId,
        ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
        ...(ctx.spanId ? { spanId: ctx.spanId } : {}),
      };
    },
    serializers: {
      err(error: unknown) {
        if (!(error instanceof Error)) {
          return error;
        }
        const serialized = pino.stdSerializers.err(error);
        if (typeof serialized.message === "string") {
          serialized.message = redactStringSecrets(serialized.message);
        }
        if (typeof serialized.stack === "string") {
          serialized.stack = redactStringSecrets(serialized.stack);
        }
        return serialized;
      },
    },
  };

  return options.destination ? pino(pinoOptions, options.destination) : pino(pinoOptions);
}
