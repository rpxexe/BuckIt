import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";

export const REQUEST_ID_HEADER = "x-request-id";
const SAFE_REQUEST_ID_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

export interface RequestContext {
  requestId: string;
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
    .replace(/(postgres(?:ql)?|rediss?):\/\/([^:\s/@]+):([^@\s/]+)@/gi, "$1://$2:[REDACTED]@")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
    .replace(/(Signature|X-Amz-Signature|X-Amz-Security-Token)=([^&\s]+)/gi, "$1=[REDACTED]")
    .replace(/(Credential|X-Amz-Credential)=([^/&\s]+)/gi, "$1=[REDACTED]")
    .replace(
      /(access_token|refresh_token|client_secret|id_token|code_verifier)=([^&\s]+)/gi,
      "$1=[REDACTED]",
    );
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
      const requestId = getCurrentRequestId();
      return requestId ? { requestId } : {};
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
