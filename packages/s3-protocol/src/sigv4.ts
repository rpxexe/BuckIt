import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { deriveSigV4BaseKey } from "@buckit/crypto";
import { S3ProtocolError } from "./errors.js";

export type SigV4AuthScheme = "header" | "presigned";

export type SigV4PayloadHashMode =
  | "SHA256_HEX"
  | "UNSIGNED_PAYLOAD"
  | "STREAMING_AWS4_HMAC_SHA256_PAYLOAD"
  | "STREAMING_AWS4_HMAC_SHA256_PAYLOAD_TRAILER"
  | "STREAMING_UNSIGNED_PAYLOAD_TRAILER"
  | "COMPUTED_SHA256";

export type SigV4UriMode = "s3" | "standard";

export const EMPTY_SHA256_HEX = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export interface SigV4CredentialScope {
  accessKeyId: string;
  dateStamp: string;
  region: string;
  service: string;
  terminator: "aws4_request";
  scopeString: string;
}

export interface SigV4CanonicalRequestResult {
  method: string;
  canonicalUri: string;
  canonicalQueryString: string;
  canonicalHeaders: string;
  signedHeaders: string;
  hashedPayload: string;
  canonicalRequest: string;
  canonicalRequestHash: string;
}

export interface SigV4RequestInput {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawHeaders?: readonly string[] | undefined;
  body?: Buffer | Uint8Array | string | undefined;
  bodySha256Hex?: string | undefined;
}

export interface SigV4VerifyPolicy {
  expectedRegion?: string | undefined;
  allowedRegions?: readonly string[] | undefined;
  expectedService?: string | undefined;
  maxClockSkewSeconds?: number | undefined;
  requireContentSha256Header?: boolean | undefined;
  allowUnsignedPayload?: boolean | undefined;
  allowStreamingPayload?: boolean | undefined;
  uriMode?: SigV4UriMode | undefined;
  now?: Date | undefined;
}

export interface ParsedSigV4Request {
  scheme: SigV4AuthScheme;
  credential: SigV4CredentialScope;
  signedHeadersList: readonly string[];
  providedSignature: string;
  requestDate: Date;
  amzDateString: string;
  expiresSeconds?: number | undefined;
  payloadHashMode: SigV4PayloadHashMode;
  hashedPayload: string;
  canonical: SigV4CanonicalRequestResult;
  stringToSign: string;
}

export interface ResolvedSigV4Key {
  derivationKey: Buffer;
}

export interface VerifiedSigV4Result<TPrincipal = ResolvedSigV4Key> {
  parsed: ParsedSigV4Request;
  principal: TPrincipal;
}

const VALID_HEADER_NAME_REGEX = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;
const HEX_64_REGEX = /^[0-9a-f]{64}$/;
const AMZ_DATE_REGEX = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/;
const DATE_STAMP_REGEX = /^(\d{4})(\d{2})(\d{2})$/;

/**
 * RFC 3986 percent-encoding as specified by AWS Signature Version 4.
 * Preserves unreserved characters `A-Za-z0-9-_.~`.
 */
export function awsUriEncode(value: string, encodeSlash = true): string {
  const encoded = encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return encodeSlash ? encoded : encoded.replace(/%2F/g, "/");
}

function safeDecodeURIComponent(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new S3ProtocolError("InvalidRequest", "Request URI or query contains invalid encoding");
  }
}

function normalizePosixSegments(rawSegments: readonly string[]): string[] {
  const stack: string[] = [];
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return stack;
}

export function buildCanonicalUri(rawPathname: string, uriMode: SigV4UriMode = "s3"): string {
  if (!rawPathname || rawPathname === "/") {
    return "/";
  }

  const pathname = rawPathname.startsWith("/") ? rawPathname : `/${rawPathname}`;

  if (uriMode === "s3") {
    // S3 preserves empty segments and dot segments without path collapsing and single-encodes each segment.
    const segments = pathname.split("/");
    return segments
      .map((seg, idx) => {
        if (idx === 0 && seg === "") {
          return "";
        }
        if (seg === "") {
          return "";
        }
        return awsUriEncode(safeDecodeURIComponent(seg), true);
      })
      .join("/");
  }

  // Standard non-S3 SigV4 normalizes dot segments, collapses slashes, and double-encodes.
  const hasTrailingSlash = pathname.endsWith("/");
  const normalized = normalizePosixSegments(pathname.split("/"));
  if (normalized.length === 0) {
    return "/";
  }
  const encoded = normalized
    .map((seg) => awsUriEncode(awsUriEncode(safeDecodeURIComponent(seg), true), true))
    .join("/");
  return hasTrailingSlash ? `/${encoded}/` : `/${encoded}`;
}

export function buildCanonicalQueryString(
  rawQueryString: string,
  excludeParamNames?: ReadonlySet<string>,
): string {
  if (!rawQueryString) {
    return "";
  }

  const pairs: Array<[string, string]> = [];
  for (const part of rawQueryString.split("&")) {
    if (part === "") {
      continue;
    }
    const eqIndex = part.indexOf("=");
    const rawKey = eqIndex === -1 ? part : part.slice(0, eqIndex);
    const rawVal = eqIndex === -1 ? "" : part.slice(eqIndex + 1);

    // Note: in SigV4, '+' in query string is NOT decoded as space before re-encoding.
    const decodedKey = safeDecodeURIComponent(rawKey);
    if (excludeParamNames?.has(decodedKey)) {
      continue;
    }
    const decodedVal = safeDecodeURIComponent(rawVal);

    pairs.push([awsUriEncode(decodedKey, true), awsUriEncode(decodedVal, true)]);
  }

  pairs.sort((a, b) => {
    if (a[0] < b[0]) return -1;
    if (a[0] > b[0]) return 1;
    if (a[1] < b[1]) return -1;
    if (a[1] > b[1]) return 1;
    return 0;
  });

  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function collapseHeaderWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function collectNormalizedHeaders(
  headers: Record<string, string | string[] | undefined>,
  rawHeaders?: readonly string[],
): Map<string, string> {
  const grouped = new Map<string, string[]>();

  if (rawHeaders && rawHeaders.length >= 2) {
    for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
      const name = rawHeaders[i]!.toLowerCase();
      const val = collapseHeaderWhitespace(rawHeaders[i + 1]!);
      const existing = grouped.get(name);
      if (existing) {
        existing.push(val);
      } else {
        grouped.set(name, [val]);
      }
    }
  } else {
    for (const [rawName, rawValue] of Object.entries(headers)) {
      if (rawValue === undefined) {
        continue;
      }
      const name = rawName.toLowerCase();
      const list = Array.isArray(rawValue) ? rawValue : [rawValue];
      const existing = grouped.get(name) ?? [];
      for (const item of list) {
        existing.push(collapseHeaderWhitespace(item));
      }
      grouped.set(name, existing);
    }
  }

  const merged = new Map<string, string>();
  for (const [name, values] of grouped.entries()) {
    merged.set(name, values.join(","));
  }
  return merged;
}

function validateRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() + 1 === month && dt.getUTCDate() === day;
}

export function parseAmzIsoDate(raw: string): Date {
  const match = AMZ_DATE_REGEX.exec(raw.trim());
  if (!match) {
    throw new S3ProtocolError(
      "AccessDenied",
      "AWS authentication requires a valid Date or x-amz-date header",
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (
    !validateRealCalendarDate(year, month, day) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    throw new S3ProtocolError(
      "AccessDenied",
      "AWS authentication requires a valid Date or x-amz-date header",
    );
  }

  return new Date(Date.UTC(year, month - 1, day, hour, minute, second));
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const y = String(date.getUTCFullYear()).padStart(4, "0");
  const m = pad2(date.getUTCMonth() + 1);
  const d = pad2(date.getUTCDate());
  const hh = pad2(date.getUTCHours());
  const mm = pad2(date.getUTCMinutes());
  const ss = pad2(date.getUTCSeconds());
  return {
    dateStamp: `${y}${m}${d}`,
    amzDate: `${y}${m}${d}T${hh}${mm}${ss}Z`,
  };
}

function parseDateStamp(raw: string): string {
  const match = DATE_STAMP_REGEX.exec(raw);
  if (!match) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      "The authorization header is malformed; the Credential date is invalid",
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!validateRealCalendarDate(year, month, day)) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      "The authorization header is malformed; the Credential date is invalid",
    );
  }
  return raw;
}

export function parseCredentialScope(
  rawCredential: string,
  options: {
    allowedRegions: readonly string[];
    expectedService: string;
  },
): SigV4CredentialScope {
  const parts = rawCredential.split("/");
  if (parts.length !== 5) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      "The authorization header is malformed; the Credential must have 5 slash-separated parts",
    );
  }

  const [accessKeyId, rawDateStamp, region, service, terminator] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];

  if (!accessKeyId) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      "The authorization header is malformed; missing access key ID in Credential",
    );
  }

  const dateStamp = parseDateStamp(rawDateStamp);

  if (!options.allowedRegions.includes(region)) {
    const expected = options.allowedRegions[0] ?? "us-east-1";
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      `The authorization header is malformed; the region '${region}' is wrong; expecting '${expected}'`,
      { region: expected },
    );
  }

  if (service !== options.expectedService) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      `The authorization header is malformed; the service '${service}' is wrong; expecting '${options.expectedService}'`,
    );
  }

  if (terminator !== "aws4_request") {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      "The authorization header is malformed; the Credential must end with 'aws4_request'",
    );
  }

  return {
    accessKeyId,
    dateStamp,
    region,
    service,
    terminator: "aws4_request",
    scopeString: `${dateStamp}/${region}/${service}/aws4_request`,
  };
}

function parseAuthorizationHeaderValue(headerValue: string): {
  credentialRaw: string;
  signedHeadersRaw: string;
  signatureRaw: string;
} {
  const trimmed = headerValue.trim();
  const spaceIdx = trimmed.indexOf(" ");
  if (spaceIdx <= 0) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      "The authorization header is malformed",
    );
  }

  const algorithm = trimmed.slice(0, spaceIdx);
  if (algorithm !== "AWS4-HMAC-SHA256") {
    throw new S3ProtocolError(
      "InvalidRequest",
      `Unsupported authentication scheme '${algorithm}'; expected AWS4-HMAC-SHA256`,
    );
  }

  const paramsText = trimmed.slice(spaceIdx + 1).trim();
  const seen = new Map<string, string>();
  for (const segment of paramsText.split(",")) {
    const piece = segment.trim();
    if (!piece) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        "The authorization header contains an empty parameter",
      );
    }
    const eqIdx = piece.indexOf("=");
    if (eqIdx <= 0) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        "The authorization header parameter must use Key=Value syntax",
      );
    }
    const key = piece.slice(0, eqIdx).trim();
    const val = piece.slice(eqIdx + 1).trim();
    if (seen.has(key)) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        `Duplicate authorization parameter '${key}'`,
      );
    }
    seen.set(key, val);
  }

  const credentialRaw = seen.get("Credential");
  const signedHeadersRaw = seen.get("SignedHeaders");
  const signatureRaw = seen.get("Signature");

  if (!credentialRaw || !signedHeadersRaw || !signatureRaw || seen.size !== 3) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      "The authorization header must contain Credential, SignedHeaders, and Signature",
    );
  }

  if (!HEX_64_REGEX.test(signatureRaw)) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      "The authorization header Signature must be a 64-character lowercase hex digest",
    );
  }

  return { credentialRaw, signedHeadersRaw, signatureRaw };
}

function parseSignedHeaders(
  signedHeadersRaw: string,
  normalizedHeaders: ReadonlyMap<string, string>,
  scheme: SigV4AuthScheme,
): string[] {
  const list = signedHeadersRaw.split(";");
  if (list.length === 0 || list.some((h) => h.length === 0)) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      "SignedHeaders must not contain empty header names",
    );
  }

  for (let i = 0; i < list.length; i++) {
    const name = list[i]!;
    if (!VALID_HEADER_NAME_REGEX.test(name)) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        `SignedHeaders contains invalid or non-lowercase header name '${name}'`,
      );
    }
    if (i > 0) {
      const prev = list[i - 1]!;
      if (name === prev) {
        throw new S3ProtocolError(
          "AuthorizationHeaderMalformed",
          `SignedHeaders contains duplicate header '${name}'`,
        );
      }
      if (name < prev) {
        throw new S3ProtocolError(
          "AuthorizationHeaderMalformed",
          "SignedHeaders must be sorted in ascending alphabetical order",
        );
      }
    }
    if (!normalizedHeaders.has(name)) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        `Signed header '${name}' is missing from request headers`,
      );
    }
  }

  if (!list.includes("host")) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      "SignedHeaders must include the 'host' header",
    );
  }

  if (scheme === "header") {
    if (normalizedHeaders.has("x-amz-date") && !list.includes("x-amz-date")) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        "SignedHeaders must include 'x-amz-date' when present",
      );
    }
    if (
      !normalizedHeaders.has("x-amz-date") &&
      normalizedHeaders.has("date") &&
      !list.includes("date")
    ) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        "SignedHeaders must include 'date' when x-amz-date is omitted",
      );
    }
    if (normalizedHeaders.has("x-amz-content-sha256") && !list.includes("x-amz-content-sha256")) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        "SignedHeaders must include 'x-amz-content-sha256' when present",
      );
    }
  }

  return list;
}

function parseQueryParamsRaw(rawQuery: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  if (!rawQuery) {
    return result;
  }
  for (const part of rawQuery.split("&")) {
    if (!part) continue;
    const eqIndex = part.indexOf("=");
    const rawKey = eqIndex === -1 ? part : part.slice(0, eqIndex);
    const rawVal = eqIndex === -1 ? "" : part.slice(eqIndex + 1);
    const key = safeDecodeURIComponent(rawKey);
    const val = safeDecodeURIComponent(rawVal);
    const list = result.get(key);
    if (list) {
      list.push(val);
    } else {
      result.set(key, [val]);
    }
  }
  return result;
}

function computeBodySha256Hex(body: Buffer | Uint8Array | string | undefined): string {
  const hash = createHash("sha256");
  if (body !== undefined) {
    hash.update(body);
  }
  return hash.digest("hex");
}

function resolvePayloadHash(
  scheme: SigV4AuthScheme,
  normalizedHeaders: ReadonlyMap<string, string>,
  signedHeadersList: readonly string[],
  policy: {
    requireContentSha256Header: boolean;
    allowUnsignedPayload: boolean;
    allowStreamingPayload: boolean;
  },
  input: SigV4RequestInput,
): { mode: SigV4PayloadHashMode; hashedPayload: string } {
  const headerVal = normalizedHeaders.get("x-amz-content-sha256");

  if (scheme === "presigned") {
    if (!signedHeadersList.includes("x-amz-content-sha256") || headerVal === undefined) {
      return {
        mode: "UNSIGNED_PAYLOAD",
        hashedPayload: "UNSIGNED-PAYLOAD",
      };
    }
  }

  if (headerVal === undefined) {
    if (policy.requireContentSha256Header) {
      throw new S3ProtocolError(
        "InvalidRequest",
        "Missing required header for this request: x-amz-content-sha256",
      );
    }
    const computed = input.bodySha256Hex ?? computeBodySha256Hex(input.body);
    return {
      mode: "COMPUTED_SHA256",
      hashedPayload: computed,
    };
  }

  if (headerVal === "UNSIGNED-PAYLOAD") {
    if (!policy.allowUnsignedPayload) {
      throw new S3ProtocolError(
        "InvalidRequest",
        "UNSIGNED-PAYLOAD is not permitted by gateway policy",
      );
    }
    return { mode: "UNSIGNED_PAYLOAD", hashedPayload: "UNSIGNED-PAYLOAD" };
  }

  if (headerVal === "STREAMING-AWS4-HMAC-SHA256-PAYLOAD") {
    if (!policy.allowStreamingPayload) {
      throw new S3ProtocolError(
        "InvalidRequest",
        "Streaming SigV4 payload hash mode is not permitted by gateway policy",
      );
    }
    return {
      mode: "STREAMING_AWS4_HMAC_SHA256_PAYLOAD",
      hashedPayload: "STREAMING-AWS4-HMAC-SHA256-PAYLOAD",
    };
  }

  if (headerVal === "STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER") {
    if (!policy.allowStreamingPayload) {
      throw new S3ProtocolError(
        "InvalidRequest",
        "Streaming SigV4 trailer payload hash mode is not permitted by gateway policy",
      );
    }
    return {
      mode: "STREAMING_AWS4_HMAC_SHA256_PAYLOAD_TRAILER",
      hashedPayload: "STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER",
    };
  }

  if (headerVal === "STREAMING-UNSIGNED-PAYLOAD-TRAILER") {
    if (!policy.allowUnsignedPayload || !policy.allowStreamingPayload) {
      throw new S3ProtocolError(
        "InvalidRequest",
        "STREAMING-UNSIGNED-PAYLOAD-TRAILER is not permitted by gateway policy",
      );
    }
    return {
      mode: "STREAMING_UNSIGNED_PAYLOAD_TRAILER",
      hashedPayload: "STREAMING-UNSIGNED-PAYLOAD-TRAILER",
    };
  }

  if (HEX_64_REGEX.test(headerVal)) {
    return {
      mode: "SHA256_HEX",
      hashedPayload: headerVal,
    };
  }

  throw new S3ProtocolError(
    "InvalidRequest",
    "The x-amz-content-sha256 header value is invalid or unsupported",
  );
}

/**
 * Parses and validates the structural, date/clock-skew, credential-scope, signed-header,
 * and canonical-request parts of an incoming AWS SigV4 request before key lookup.
 */
export function parseSigV4Request(
  input: SigV4RequestInput,
  policy: SigV4VerifyPolicy = {},
): ParsedSigV4Request {
  const expectedService = policy.expectedService ?? "s3";
  const allowedRegions = policy.allowedRegions ?? [policy.expectedRegion ?? "us-east-1"];
  const maxClockSkewSeconds = policy.maxClockSkewSeconds ?? 900;
  const requireContentSha256Header = policy.requireContentSha256Header ?? true;
  const allowUnsignedPayload = policy.allowUnsignedPayload ?? true;
  const allowStreamingPayload = policy.allowStreamingPayload ?? true;
  const uriMode = policy.uriMode ?? "s3";
  const now = policy.now ?? new Date();

  const qIdx = input.url.indexOf("?");
  const rawPathname = qIdx === -1 ? input.url : input.url.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? "" : input.url.slice(qIdx + 1);

  const normalizedHeaders = collectNormalizedHeaders(input.headers, input.rawHeaders);
  const authHeader = normalizedHeaders.get("authorization");
  const queryParams = parseQueryParamsRaw(rawQuery);
  const hasPresignedQuery =
    queryParams.has("X-Amz-Algorithm") ||
    queryParams.has("X-Amz-Signature") ||
    queryParams.has("X-Amz-Credential") ||
    queryParams.has("X-Amz-Date") ||
    queryParams.has("X-Amz-Expires") ||
    queryParams.has("X-Amz-SignedHeaders");

  if (authHeader !== undefined && hasPresignedQuery) {
    throw new S3ProtocolError(
      "InvalidRequest",
      "Cannot combine Authorization header and presigned query authentication",
    );
  }

  let scheme: SigV4AuthScheme;
  let credentialRaw: string;
  let signedHeadersRaw: string;
  let providedSignature: string;
  let requestDate: Date;
  let amzDateString: string;
  let expiresSeconds: number | undefined;

  if (authHeader !== undefined) {
    scheme = "header";
    const parsedHeader = parseAuthorizationHeaderValue(authHeader);
    credentialRaw = parsedHeader.credentialRaw;
    signedHeadersRaw = parsedHeader.signedHeadersRaw;
    providedSignature = parsedHeader.signatureRaw;

    const amzDateHeader = normalizedHeaders.get("x-amz-date");
    const httpDateHeader = normalizedHeaders.get("date");

    if (amzDateHeader !== undefined) {
      requestDate = parseAmzIsoDate(amzDateHeader);
      amzDateString = amzDateHeader.trim();
    } else if (httpDateHeader !== undefined) {
      const parsedHttpDate = new Date(httpDateHeader);
      if (Number.isNaN(parsedHttpDate.getTime())) {
        throw new S3ProtocolError(
          "AccessDenied",
          "AWS authentication requires a valid Date or x-amz-date header",
        );
      }
      requestDate = parsedHttpDate;
      amzDateString = formatAmzDate(parsedHttpDate).amzDate;
    } else {
      throw new S3ProtocolError(
        "AccessDenied",
        "AWS authentication requires a valid Date or x-amz-date header",
      );
    }
  } else if (hasPresignedQuery) {
    scheme = "presigned";
    const getSingle = (key: string): string => {
      const values = queryParams.get(key);
      if (!values || values.length !== 1 || !values[0]) {
        throw new S3ProtocolError(
          "AuthorizationHeaderMalformed",
          `Missing or duplicate query parameter '${key}'`,
        );
      }
      return values[0];
    };

    const algorithm = getSingle("X-Amz-Algorithm");
    if (algorithm !== "AWS4-HMAC-SHA256") {
      throw new S3ProtocolError(
        "InvalidRequest",
        `Unsupported authentication scheme '${algorithm}'; expected AWS4-HMAC-SHA256`,
      );
    }

    credentialRaw = getSingle("X-Amz-Credential");
    signedHeadersRaw = getSingle("X-Amz-SignedHeaders");
    providedSignature = getSingle("X-Amz-Signature");
    if (!HEX_64_REGEX.test(providedSignature)) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        "X-Amz-Signature must be a 64-character lowercase hex digest",
      );
    }

    const rawAmzDate = getSingle("X-Amz-Date");
    requestDate = parseAmzIsoDate(rawAmzDate);
    amzDateString = rawAmzDate.trim();

    const rawExpires = getSingle("X-Amz-Expires");
    if (!/^\d+$/.test(rawExpires)) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        "X-Amz-Expires must be a positive integer",
      );
    }
    const parsedExpires = Number(rawExpires);
    if (!Number.isSafeInteger(parsedExpires) || parsedExpires < 1 || parsedExpires > 604800) {
      throw new S3ProtocolError(
        "AuthorizationHeaderMalformed",
        "X-Amz-Expires must be between 1 and 604800 seconds",
      );
    }
    expiresSeconds = parsedExpires;
  } else {
    throw new S3ProtocolError("AccessDenied", "Access Denied");
  }

  const credential = parseCredentialScope(credentialRaw, {
    allowedRegions,
    expectedService,
  });

  const formattedReqDate = formatAmzDate(requestDate);
  if (credential.dateStamp !== formattedReqDate.dateStamp) {
    throw new S3ProtocolError(
      "AuthorizationHeaderMalformed",
      `Credential date '${credential.dateStamp}' does not match request UTC date '${formattedReqDate.dateStamp}'`,
    );
  }

  const skewMs = Math.abs(now.getTime() - requestDate.getTime());
  const maxSkewMs = maxClockSkewSeconds * 1000;
  if (scheme === "header") {
    if (skewMs > maxSkewMs) {
      throw new S3ProtocolError(
        "RequestTimeTooSkewed",
        "The difference between the request time and the current time is too large.",
        {
          requestTime: requestDate.toISOString(),
          serverTime: now.toISOString(),
          maxAllowedSkewMilliseconds: maxSkewMs,
        },
      );
    }
  } else {
    // Presigned URLs cannot be dated far in the future beyond clock skew, and expire after X-Amz-Expires.
    if (requestDate.getTime() - now.getTime() > maxSkewMs) {
      throw new S3ProtocolError(
        "RequestTimeTooSkewed",
        "The difference between the request time and the current time is too large.",
        {
          requestTime: requestDate.toISOString(),
          serverTime: now.toISOString(),
          maxAllowedSkewMilliseconds: maxSkewMs,
        },
      );
    }
    const expiresAtMs = requestDate.getTime() + (expiresSeconds ?? 0) * 1000;
    if (now.getTime() > expiresAtMs) {
      throw new S3ProtocolError("AccessDenied", "Request has expired");
    }
  }

  const signedHeadersList = parseSignedHeaders(signedHeadersRaw, normalizedHeaders, scheme);
  const canonicalHeaders = signedHeadersList
    .map((name) => `${name}:${normalizedHeaders.get(name) ?? ""}\n`)
    .join("");
  const signedHeaders = signedHeadersList.join(";");

  const { mode: payloadHashMode, hashedPayload } = resolvePayloadHash(
    scheme,
    normalizedHeaders,
    signedHeadersList,
    {
      requireContentSha256Header,
      allowUnsignedPayload,
      allowStreamingPayload,
    },
    input,
  );

  const method = input.method.toUpperCase();
  const canonicalUri = buildCanonicalUri(rawPathname, uriMode);
  const canonicalQueryString = buildCanonicalQueryString(
    rawQuery,
    scheme === "presigned" ? new Set(["X-Amz-Signature"]) : undefined,
  );

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    hashedPayload,
  ].join("\n");

  const canonicalRequestHash = createHash("sha256").update(canonicalRequest, "utf8").digest("hex");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDateString,
    credential.scopeString,
    canonicalRequestHash,
  ].join("\n");

  return {
    scheme,
    credential,
    signedHeadersList,
    providedSignature,
    requestDate,
    amzDateString,
    expiresSeconds,
    payloadHashMode,
    hashedPayload,
    canonical: {
      method,
      canonicalUri,
      canonicalQueryString,
      canonicalHeaders,
      signedHeaders,
      hashedPayload,
      canonicalRequest,
      canonicalRequestHash,
    },
    stringToSign,
  };
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

export function deriveSigV4SigningKey(
  derivationKey: Buffer,
  scope: Pick<SigV4CredentialScope, "dateStamp" | "region" | "service">,
): Buffer {
  const kDate = hmacSha256(derivationKey, scope.dateStamp);
  const kRegion = hmacSha256(kDate, scope.region);
  const kService = hmacSha256(kRegion, scope.service);
  return hmacSha256(kService, "aws4_request");
}

export function computeSigV4SignatureFromDerivationKey(
  derivationKey: Buffer,
  scope: Pick<SigV4CredentialScope, "dateStamp" | "region" | "service">,
  stringToSign: string,
): string {
  const kSigning = deriveSigV4SigningKey(derivationKey, scope);
  try {
    return hmacSha256(kSigning, stringToSign).toString("hex");
  } finally {
    kSigning.fill(0);
  }
}

export function computeSigV4Signature(
  secretAccessKey: string,
  scope: Pick<SigV4CredentialScope, "dateStamp" | "region" | "service">,
  stringToSign: string,
): string {
  const baseKey = deriveSigV4BaseKey(secretAccessKey);
  try {
    return computeSigV4SignatureFromDerivationKey(baseKey, scope, stringToSign);
  } finally {
    baseKey.fill(0);
  }
}

/**
 * Verifies payload hash (for `SHA256_HEX`) and constant-time HMAC-SHA256 SigV4 signature
 * against a resolved principal's protected derivation key.
 */
export async function verifySigV4Request<TPrincipal extends ResolvedSigV4Key>(
  input: SigV4RequestInput,
  resolvePrincipal: (accessKeyId: string) => Promise<TPrincipal | null>,
  policy: SigV4VerifyPolicy = {},
): Promise<VerifiedSigV4Result<TPrincipal>> {
  const parsed = parseSigV4Request(input, policy);

  if (parsed.payloadHashMode === "SHA256_HEX") {
    const actualSha256 = input.bodySha256Hex ?? computeBodySha256Hex(input.body);
    if (actualSha256 !== parsed.hashedPayload) {
      throw new S3ProtocolError(
        "XAmzContentSHA256Mismatch",
        "The provided 'x-amz-content-sha256' header does not match what was computed.",
      );
    }
  }

  const principal = await resolvePrincipal(parsed.credential.accessKeyId);
  if (!principal) {
    throw new S3ProtocolError(
      "InvalidAccessKeyId",
      "The AWS Access Key Id you provided does not exist in our records.",
      { accessKeyId: parsed.credential.accessKeyId },
    );
  }

  try {
    const expectedHex = computeSigV4SignatureFromDerivationKey(
      principal.derivationKey,
      parsed.credential,
      parsed.stringToSign,
    );

    const expectedBuf = Buffer.from(expectedHex, "hex");
    const providedBuf = Buffer.from(parsed.providedSignature, "hex");

    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
      throw new S3ProtocolError(
        "SignatureDoesNotMatch",
        "The request signature we calculated does not match the signature you provided. Check your key and signing method.",
        {
          accessKeyId: parsed.credential.accessKeyId,
          stringToSign: parsed.stringToSign,
          canonicalRequest: parsed.canonical.canonicalRequest,
        },
      );
    }

    return { parsed, principal };
  } finally {
    principal.derivationKey.fill(0);
  }
}
