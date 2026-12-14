import { S3ProtocolError } from "./errors.js";
import { escapeXml } from "./xml.js";
import {
  S3_XML_NAMESPACE,
  extractAllScalars,
  extractElementBlocks,
  extractOptionalScalar,
  extractRootElementBody,
  malformedXmlError,
} from "./xml-utils.js";

export type CorsAllowedMethod = "GET" | "PUT" | "POST" | "DELETE" | "HEAD";

const ALLOWED_CORS_METHODS = new Set<CorsAllowedMethod>(["GET", "PUT", "POST", "DELETE", "HEAD"]);
const MAX_CORS_RULES = 100;

export interface CorsRule {
  id?: string | undefined;
  allowedOrigins: string[];
  allowedMethods: CorsAllowedMethod[];
  allowedHeaders: string[];
  exposeHeaders: string[];
  maxAgeSeconds?: number | undefined;
}

export interface CorsEvaluationResult {
  allowed: boolean;
  rule?: CorsRule | undefined;
  allowOrigin?: string | undefined;
  allowMethods?: string | undefined;
  allowHeaders?: string | undefined;
  exposeHeaders?: string | undefined;
  maxAgeSeconds?: number | undefined;
}

function validateOriginPattern(origin: string): void {
  if (!origin) {
    throw malformedXmlError("AllowedOrigin cannot be empty");
  }
  const firstStar = origin.indexOf("*");
  if (firstStar !== -1 && origin.indexOf("*", firstStar + 1) !== -1) {
    throw new S3ProtocolError(
      "InvalidRequest",
      `AllowedOrigin '${origin}' can contain at most one '*' wildcard`,
    );
  }
}

export function parseCorsConfigurationXml(rawXml: string): CorsRule[] {
  const inner = extractRootElementBody(rawXml, "CORSConfiguration").trim();
  if (!inner) {
    throw malformedXmlError("CORSConfiguration must contain at least one CORSRule");
  }

  const ruleBlocks = extractElementBlocks(inner, "CORSRule");
  if (ruleBlocks.length === 0 || ruleBlocks.length > MAX_CORS_RULES) {
    throw malformedXmlError(`CORSRule count must be between 1 and ${MAX_CORS_RULES}`);
  }

  const rules: CorsRule[] = [];
  for (const block of ruleBlocks) {
    const id = extractOptionalScalar(block, "ID");
    const allowedOrigins = extractAllScalars(block, "AllowedOrigin");
    const rawMethods = extractAllScalars(block, "AllowedMethod");
    const allowedHeaders = extractAllScalars(block, "AllowedHeader");
    const exposeHeaders = extractAllScalars(block, "ExposeHeader");
    const rawMaxAge = extractOptionalScalar(block, "MaxAgeSeconds");

    if (allowedOrigins.length === 0 || rawMethods.length === 0) {
      throw malformedXmlError("Each CORSRule requires AllowedOrigin and AllowedMethod");
    }

    for (const origin of allowedOrigins) {
      validateOriginPattern(origin);
    }

    const allowedMethods: CorsAllowedMethod[] = [];
    for (const m of rawMethods) {
      const upper = m.toUpperCase() as CorsAllowedMethod;
      if (!ALLOWED_CORS_METHODS.has(upper)) {
        throw new S3ProtocolError(
          "InvalidRequest",
          `Found unsupported HTTP method '${m}' in CORSRule`,
        );
      }
      if (!allowedMethods.includes(upper)) {
        allowedMethods.push(upper);
      }
    }

    let maxAgeSeconds: number | undefined;
    if (rawMaxAge !== undefined && rawMaxAge !== "") {
      if (!/^\d+$/.test(rawMaxAge)) {
        throw malformedXmlError("MaxAgeSeconds must be a non-negative integer");
      }
      maxAgeSeconds = Number(rawMaxAge);
      if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 0) {
        throw malformedXmlError("MaxAgeSeconds must be a non-negative integer");
      }
    }

    rules.push({
      ...(id !== undefined && id !== "" ? { id } : {}),
      allowedOrigins,
      allowedMethods,
      allowedHeaders,
      exposeHeaders,
      ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
    });
  }

  return rules;
}

export function serializeCorsConfigurationXml(rules: readonly CorsRule[]): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<CORSConfiguration xmlns="${S3_XML_NAMESPACE}">`,
  ];

  for (const rule of rules) {
    parts.push("  <CORSRule>");
    if (rule.id !== undefined) {
      parts.push(`    <ID>${escapeXml(rule.id)}</ID>`);
    }
    for (const origin of rule.allowedOrigins) {
      parts.push(`    <AllowedOrigin>${escapeXml(origin)}</AllowedOrigin>`);
    }
    for (const method of rule.allowedMethods) {
      parts.push(`    <AllowedMethod>${escapeXml(method)}</AllowedMethod>`);
    }
    for (const header of rule.allowedHeaders) {
      parts.push(`    <AllowedHeader>${escapeXml(header)}</AllowedHeader>`);
    }
    for (const header of rule.exposeHeaders) {
      parts.push(`    <ExposeHeader>${escapeXml(header)}</ExposeHeader>`);
    }
    if (rule.maxAgeSeconds !== undefined) {
      parts.push(`    <MaxAgeSeconds>${rule.maxAgeSeconds}</MaxAgeSeconds>`);
    }
    parts.push("  </CORSRule>");
  }

  parts.push("</CORSConfiguration>");
  return parts.join("\n");
}

function matchesSingleWildcard(pattern: string, candidate: string, caseSensitive: boolean): boolean {
  const pat = caseSensitive ? pattern : pattern.toLowerCase();
  const val = caseSensitive ? candidate : candidate.toLowerCase();
  if (pat === "*") return true;
  const starIdx = pat.indexOf("*");
  if (starIdx === -1) {
    return pat === val;
  }
  const prefix = pat.slice(0, starIdx);
  const suffix = pat.slice(starIdx + 1);
  return val.length >= prefix.length + suffix.length && val.startsWith(prefix) && val.endsWith(suffix);
}

function headersSatisfied(
  allowedPatterns: readonly string[],
  requestedHeadersRaw: string | undefined,
): { ok: boolean; allowHeaders?: string | undefined } {
  if (!requestedHeadersRaw || !requestedHeadersRaw.trim()) {
    return { ok: true };
  }
  const requested = requestedHeadersRaw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (requested.length === 0) {
    return { ok: true };
  }
  for (const reqHdr of requested) {
    const matched = allowedPatterns.some((pat) => matchesSingleWildcard(pat, reqHdr, false));
    if (!matched) {
      return { ok: false };
    }
  }
  return { ok: true, allowHeaders: requested.join(", ") };
}

export function evaluateCorsRequest(
  rules: readonly CorsRule[] | null | undefined,
  params: {
    origin: string;
    method: string;
    requestHeaders?: string | undefined;
  },
): CorsEvaluationResult {
  if (!rules || rules.length === 0) {
    return { allowed: false };
  }
  const reqMethod = params.method.toUpperCase() as CorsAllowedMethod;

  for (const rule of rules) {
    const originMatched = rule.allowedOrigins.some((pat) =>
      matchesSingleWildcard(pat, params.origin, true),
    );
    if (!originMatched) continue;
    if (!rule.allowedMethods.includes(reqMethod)) continue;

    const headerCheck = headersSatisfied(rule.allowedHeaders, params.requestHeaders);
    if (!headerCheck.ok) continue;

    const allowOrigin = rule.allowedOrigins.includes("*") ? "*" : params.origin;
    return {
      allowed: true,
      rule,
      allowOrigin,
      allowMethods: rule.allowedMethods.join(", "),
      ...(headerCheck.allowHeaders ? { allowHeaders: headerCheck.allowHeaders } : {}),
      ...(rule.exposeHeaders.length > 0 ? { exposeHeaders: rule.exposeHeaders.join(", ") } : {}),
      ...(rule.maxAgeSeconds !== undefined ? { maxAgeSeconds: rule.maxAgeSeconds } : {}),
    };
  }

  return { allowed: false };
}

export function buildCorsResponseHeaders(
  evaluation: CorsEvaluationResult,
  isPreflight: boolean,
): Record<string, string> {
  if (!evaluation.allowed || !evaluation.allowOrigin) {
    return {};
  }
  const headers: Record<string, string> = {
    "access-control-allow-origin": evaluation.allowOrigin,
    vary: isPreflight
      ? "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
      : "Origin",
  };
  if (isPreflight && evaluation.allowMethods) {
    headers["access-control-allow-methods"] = evaluation.allowMethods;
  }
  if (isPreflight && evaluation.allowHeaders) {
    headers["access-control-allow-headers"] = evaluation.allowHeaders;
  }
  if (evaluation.exposeHeaders) {
    headers["access-control-expose-headers"] = evaluation.exposeHeaders;
  }
  if (isPreflight && evaluation.maxAgeSeconds !== undefined) {
    headers["access-control-max-age"] = String(evaluation.maxAgeSeconds);
  }
  return headers;
}
