import { isIP } from "node:net";
import { S3ProtocolError } from "./errors.js";

export type BucketPolicyEffect = "Allow" | "Deny";

export type BucketPolicyPrincipal =
  | "*"
  | {
      AWS?: string | readonly string[] | undefined;
    };

export interface BucketPolicyStatement {
  Sid?: string | undefined;
  Effect: BucketPolicyEffect;
  Principal?: BucketPolicyPrincipal | undefined;
  NotPrincipal?: BucketPolicyPrincipal | undefined;
  Action?: string | readonly string[] | undefined;
  NotAction?: string | readonly string[] | undefined;
  Resource?: string | readonly string[] | undefined;
  NotResource?: string | readonly string[] | undefined;
  Condition?: Record<string, Record<string, string | readonly string[]>> | undefined;
}

export interface BucketPolicyDocument {
  Version?: string | undefined;
  Id?: string | undefined;
  Statement: BucketPolicyStatement[];
}

export interface BucketPolicyEvalContext {
  organizationId: string;
  accessKeyId: string;
  roleKey: string;
  authScheme: "header" | "presigned";
  actions: readonly string[];
  resources: readonly string[];
  sourceIp?: string | undefined;
  prefix?: string | undefined;
  delimiter?: string | undefined;
  maxKeys?: number | undefined;
}

export interface BucketPolicyEvalOutcome {
  allowed: boolean;
  explicitDeny: boolean;
  matchedAllow: boolean;
  deniedBySid?: string | undefined;
}

const MAX_STATEMENTS = 100;

function malformedPolicy(message: string): S3ProtocolError {
  return new S3ProtocolError("MalformedPolicy", message);
}

function normalizeStringOrArray(
  val: unknown,
  field: string,
  allowEmpty = false,
): string[] {
  if (typeof val === "string") {
    if (!allowEmpty && val.trim().length === 0) {
      throw malformedPolicy(`Policy ${field} cannot be empty`);
    }
    return [val];
  }
  if (Array.isArray(val)) {
    if (!allowEmpty && val.length === 0) {
      throw malformedPolicy(`Policy ${field} array cannot be empty`);
    }
    const out: string[] = [];
    for (const item of val) {
      if (typeof item !== "string" || (!allowEmpty && item.trim().length === 0)) {
        throw malformedPolicy(`Policy ${field} entries must be non-empty strings`);
      }
      out.push(item);
    }
    return out;
  }
  throw malformedPolicy(`Policy ${field} must be a string or array of strings`);
}

function validatePrincipalBlock(raw: unknown, field: string): BucketPolicyPrincipal {
  if (raw === "*") {
    return "*";
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw malformedPolicy(`Policy ${field} must be "*" or { "AWS": ... }`);
  }
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 1 || obj["AWS"] === undefined) {
    throw malformedPolicy(`Policy ${field} only supports "*" or { "AWS": ... }`);
  }
  const aws = normalizeStringOrArray(obj["AWS"], `${field}.AWS`);
  return { AWS: aws.length === 1 && typeof obj["AWS"] === "string" ? aws[0]! : aws };
}

function validateConditionBlock(
  raw: unknown,
): Record<string, Record<string, string | string[]>> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw malformedPolicy("Policy Condition must be an object");
  }
  const result: Record<string, Record<string, string | string[]>> = {};
  for (const [op, opMap] of Object.entries(raw as Record<string, unknown>)) {
    if (!opMap || typeof opMap !== "object" || Array.isArray(opMap)) {
      throw malformedPolicy(`Policy Condition operator '${op}' must map to an object`);
    }
    const entries: Record<string, string | string[]> = {};
    for (const [condKey, condVal] of Object.entries(opMap as Record<string, unknown>)) {
      if (
        typeof condVal === "string" ||
        typeof condVal === "number" ||
        typeof condVal === "boolean"
      ) {
        entries[condKey] = String(condVal);
      } else if (Array.isArray(condVal) && condVal.length > 0) {
        entries[condKey] = condVal.map((item) => {
          if (
            typeof item !== "string" &&
            typeof item !== "number" &&
            typeof item !== "boolean"
          ) {
            throw malformedPolicy(`Condition value for '${condKey}' must be primitive`);
          }
          return String(item);
        });
      } else {
        throw malformedPolicy(`Invalid Condition value for '${condKey}'`);
      }
    }
    result[op] = entries;
  }
  return result;
}

export function parseAndValidateBucketPolicyJson(rawBody: string): BucketPolicyDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw malformedPolicy("This policy contains invalid Json");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw malformedPolicy("Bucket policy must be a JSON object");
  }

  const doc = parsed as Record<string, unknown>;
  if (doc["Version"] !== undefined && typeof doc["Version"] !== "string") {
    throw malformedPolicy("Policy Version must be a string");
  }
  if (doc["Id"] !== undefined && typeof doc["Id"] !== "string") {
    throw malformedPolicy("Policy Id must be a string");
  }
  if (!Array.isArray(doc["Statement"]) || doc["Statement"].length === 0) {
    throw malformedPolicy("Policy must contain a non-empty Statement array");
  }
  if (doc["Statement"].length > MAX_STATEMENTS) {
    throw malformedPolicy(`Policy Statement count cannot exceed ${MAX_STATEMENTS}`);
  }

  const statements: BucketPolicyStatement[] = [];
  for (const rawStmt of doc["Statement"]) {
    if (!rawStmt || typeof rawStmt !== "object" || Array.isArray(rawStmt)) {
      throw malformedPolicy("Each Statement must be an object");
    }
    const stmt = rawStmt as Record<string, unknown>;
    if (stmt["Sid"] !== undefined && typeof stmt["Sid"] !== "string") {
      throw malformedPolicy("Statement Sid must be a string");
    }
    if (stmt["Effect"] !== "Allow" && stmt["Effect"] !== "Deny") {
      throw malformedPolicy("Statement Effect must be 'Allow' or 'Deny'");
    }
    if (stmt["Principal"] === undefined && stmt["NotPrincipal"] === undefined) {
      throw malformedPolicy("Statement must specify Principal or NotPrincipal");
    }
    if (stmt["Principal"] !== undefined && stmt["NotPrincipal"] !== undefined) {
      throw malformedPolicy("Statement cannot specify both Principal and NotPrincipal");
    }
    if (stmt["Action"] === undefined && stmt["NotAction"] === undefined) {
      throw malformedPolicy("Statement must specify Action or NotAction");
    }
    if (stmt["Action"] !== undefined && stmt["NotAction"] !== undefined) {
      throw malformedPolicy("Statement cannot specify both Action and NotAction");
    }
    if (stmt["Resource"] === undefined && stmt["NotResource"] === undefined) {
      throw malformedPolicy("Statement must specify Resource or NotResource");
    }
    if (stmt["Resource"] !== undefined && stmt["NotResource"] !== undefined) {
      throw malformedPolicy("Statement cannot specify both Resource and NotResource");
    }

    const principal =
      stmt["Principal"] !== undefined
        ? validatePrincipalBlock(stmt["Principal"], "Principal")
        : undefined;
    const notPrincipal =
      stmt["NotPrincipal"] !== undefined
        ? validatePrincipalBlock(stmt["NotPrincipal"], "NotPrincipal")
        : undefined;

    if (stmt["Action"] !== undefined) {
      normalizeStringOrArray(stmt["Action"], "Action");
    } else {
      normalizeStringOrArray(stmt["NotAction"], "NotAction");
    }

    if (stmt["Resource"] !== undefined) {
      normalizeStringOrArray(stmt["Resource"], "Resource");
    } else {
      normalizeStringOrArray(stmt["NotResource"], "NotResource");
    }

    const condition = validateConditionBlock(stmt["Condition"]);

    statements.push({
      ...(stmt["Sid"] !== undefined ? { Sid: stmt["Sid"] } : {}),
      Effect: stmt["Effect"],
      ...(principal !== undefined ? { Principal: principal } : {}),
      ...(notPrincipal !== undefined ? { NotPrincipal: notPrincipal } : {}),
      ...(stmt["Action"] !== undefined
        ? { Action: stmt["Action"] as string | string[] }
        : {}),
      ...(stmt["NotAction"] !== undefined
        ? { NotAction: stmt["NotAction"] as string | string[] }
        : {}),
      ...(stmt["Resource"] !== undefined
        ? { Resource: stmt["Resource"] as string | string[] }
        : {}),
      ...(stmt["NotResource"] !== undefined
        ? { NotResource: stmt["NotResource"] as string | string[] }
        : {}),
      ...(condition !== undefined ? { Condition: condition } : {}),
    });
  }

  return {
    ...(doc["Version"] !== undefined ? { Version: doc["Version"] } : {}),
    ...(doc["Id"] !== undefined ? { Id: doc["Id"] } : {}),
    Statement: statements,
  };
}

function globMatch(pattern: string, value: string, caseSensitive: boolean): boolean {
  const p = caseSensitive ? pattern : pattern.toLowerCase();
  const v = caseSensitive ? value : value.toLowerCase();
  if (p === "*") return true;
  const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`).test(v);
}

function matchesPrincipal(principal: BucketPolicyPrincipal, ctx: BucketPolicyEvalContext): boolean {
  if (principal === "*") return true;
  const rawList: readonly string[] =
    typeof principal.AWS === "string" ? [principal.AWS] : (principal.AWS ?? []);
  const candidates = [
    ctx.accessKeyId,
    ctx.organizationId,
    `arn:aws:iam::${ctx.organizationId}:root`,
    `arn:aws:iam::${ctx.organizationId}:user/${ctx.accessKeyId}`,
    `arn:buckit:iam::${ctx.organizationId}:key/${ctx.accessKeyId}`,
  ];
  return rawList.some((pat) => candidates.some((c) => globMatch(pat, c, true)));
}

function matchesActionOrResourceList(
  patterns: string | readonly string[],
  targets: readonly string[],
  caseSensitive: boolean,
): boolean {
  const list = typeof patterns === "string" ? [patterns] : patterns;
  return targets.some((target) => list.some((pat) => globMatch(pat, target, caseSensitive)));
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = (num * 256 + octet) >>> 0;
  }
  return num;
}

function matchIpv4Cidr(ip: string, cidr: string): boolean {
  const normalizedIp = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(normalizedIp) !== 4) return false;
  const [net, prefixStr] = cidr.split("/");
  if (!net || isIP(net) !== 4) return false;
  const prefix = prefixStr === undefined ? 32 : Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const ipInt = ipv4ToUint32(normalizedIp);
  const netInt = ipv4ToUint32(net);
  if (ipInt === null || netInt === null) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (netInt & mask);
}

function resolveConditionKey(key: string, ctx: BucketPolicyEvalContext): string | undefined {
  switch (key.toLowerCase()) {
    case "aws:sourceip":
      return ctx.sourceIp;
    case "aws:userid":
    case "buckit:accesskeyid":
      return ctx.accessKeyId;
    case "buckit:organizationid":
      return ctx.organizationId;
    case "buckit:rolekey":
      return ctx.roleKey;
    case "buckit:authscheme":
      return ctx.authScheme;
    case "buckit:ispresigned":
      return ctx.authScheme === "presigned" ? "true" : "false";
    case "s3:authtype":
      return ctx.authScheme === "presigned" ? "REST-QUERY-STRING" : "REST-HEADER";
    case "s3:prefix":
      return ctx.prefix;
    case "s3:delimiter":
      return ctx.delimiter;
    case "s3:max-keys":
      return ctx.maxKeys !== undefined ? String(ctx.maxKeys) : undefined;
    default:
      return undefined;
  }
}

function evaluateConditions(
  condition: Record<string, Record<string, string | readonly string[]>> | undefined,
  ctx: BucketPolicyEvalContext,
): boolean {
  if (!condition) return true;

  for (const [rawOp, condMap] of Object.entries(condition)) {
    const op = rawOp.toLowerCase();
    for (const [condKey, rawExpected] of Object.entries(condMap)) {
      const actual = resolveConditionKey(condKey, ctx);
      const expectedList = typeof rawExpected === "string" ? [rawExpected] : [...rawExpected];

      if (op === "stringequals" || op === "bool") {
        if (actual === undefined || !expectedList.some((e) => e === actual)) return false;
      } else if (op === "stringnotequals") {
        if (actual !== undefined && expectedList.some((e) => e === actual)) return false;
      } else if (op === "stringequalsignorecase") {
        if (
          actual === undefined ||
          !expectedList.some((e) => e.toLowerCase() === actual.toLowerCase())
        ) {
          return false;
        }
      } else if (op === "stringlike") {
        if (actual === undefined || !expectedList.some((e) => globMatch(e, actual, true))) {
          return false;
        }
      } else if (op === "stringnotlike") {
        if (actual !== undefined && expectedList.some((e) => globMatch(e, actual, true))) {
          return false;
        }
      } else if (op === "ipaddress") {
        if (actual === undefined || !expectedList.some((cidr) => matchIpv4Cidr(actual, cidr))) {
          return false;
        }
      } else if (op === "notipaddress") {
        if (actual !== undefined && expectedList.some((cidr) => matchIpv4Cidr(actual, cidr))) {
          return false;
        }
      } else if (
        op === "numericequals" ||
        op === "numericlessthan" ||
        op === "numericlessthanequals" ||
        op === "numericgreaterthan" ||
        op === "numericgreaterthanequals"
      ) {
        if (actual === undefined || actual === "") return false;
        const actualNum = Number(actual);
        if (!Number.isFinite(actualNum)) return false;
        const matched = expectedList.some((rawNum) => {
          const expNum = Number(rawNum);
          if (!Number.isFinite(expNum)) return false;
          if (op === "numericequals") return actualNum === expNum;
          if (op === "numericlessthan") return actualNum < expNum;
          if (op === "numericlessthanequals") return actualNum <= expNum;
          if (op === "numericgreaterthan") return actualNum > expNum;
          return actualNum >= expNum;
        });
        if (!matched) return false;
      } else {
        // Unknown condition operator never evaluates to true (fail closed for Allow; conservative for Deny)
        return false;
      }
    }
  }

  return true;
}

function statementMatches(stmt: BucketPolicyStatement, ctx: BucketPolicyEvalContext): boolean {
  const principalMatched =
    stmt.Principal !== undefined
      ? matchesPrincipal(stmt.Principal, ctx)
      : stmt.NotPrincipal !== undefined
        ? !matchesPrincipal(stmt.NotPrincipal, ctx)
        : false;
  if (!principalMatched) return false;

  const actionMatched =
    stmt.Action !== undefined
      ? matchesActionOrResourceList(stmt.Action, ctx.actions, false)
      : stmt.NotAction !== undefined
        ? !matchesActionOrResourceList(stmt.NotAction, ctx.actions, false)
        : false;
  if (!actionMatched) return false;

  const resourceMatched =
    stmt.Resource !== undefined
      ? matchesActionOrResourceList(stmt.Resource, ctx.resources, true)
      : stmt.NotResource !== undefined
        ? !matchesActionOrResourceList(stmt.NotResource, ctx.resources, true)
        : false;
  if (!resourceMatched) return false;

  return evaluateConditions(stmt.Condition, ctx);
}

/**
 * Evaluates a BuckIt bucket policy alongside the principal's RBAC permissions.
 * - Explicit `Deny` always denies access.
 * - Within the tenant/project RBAC boundary, `Allow` statements or same-org RBAC allow the request.
 */
export function evaluateBucketPolicy(
  policy: BucketPolicyDocument | null | undefined,
  ctx: BucketPolicyEvalContext,
): BucketPolicyEvalOutcome {
  if (!policy || !Array.isArray(policy.Statement) || policy.Statement.length === 0) {
    return { allowed: true, explicitDeny: false, matchedAllow: false };
  }

  let matchedAllow = false;
  for (const stmt of policy.Statement) {
    if (!statementMatches(stmt, ctx)) {
      continue;
    }
    if (stmt.Effect === "Deny") {
      return {
        allowed: false,
        explicitDeny: true,
        matchedAllow,
        ...(stmt.Sid ? { deniedBySid: stmt.Sid } : {}),
      };
    }
    matchedAllow = true;
  }

  return { allowed: true, explicitDeny: false, matchedAllow };
}

export function s3ActionsForOperation(operation: string, hasVersionId = false): string[] {
  switch (operation) {
    case "HeadBucket":
    case "ListObjects":
    case "ListObjectsV2":
      return ["s3:ListBucket"];
    case "ListObjectVersions":
      return ["s3:ListBucketVersions", "s3:ListBucket"];
    case "GetBucketLocation":
      return ["s3:GetBucketLocation"];
    case "DeleteBucket":
      return ["s3:DeleteBucket"];
    case "GetBucketCors":
      return ["s3:GetBucketCORS"];
    case "PutBucketCors":
    case "DeleteBucketCors":
      return ["s3:PutBucketCORS"];
    case "GetBucketPolicy":
      return ["s3:GetBucketPolicy"];
    case "PutBucketPolicy":
      return ["s3:PutBucketPolicy"];
    case "DeleteBucketPolicy":
      return ["s3:DeleteBucketPolicy"];
    case "GetBucketVersioning":
      return ["s3:GetBucketVersioning"];
    case "PutBucketVersioning":
      return ["s3:PutBucketVersioning"];
    case "GetBucketLifecycleConfiguration":
      return ["s3:GetLifecycleConfiguration"];
    case "PutBucketLifecycleConfiguration":
    case "DeleteBucketLifecycleConfiguration":
      return ["s3:PutLifecycleConfiguration"];
    case "GetObject":
    case "HeadObject":
      return hasVersionId ? ["s3:GetObjectVersion", "s3:GetObject"] : ["s3:GetObject"];
    case "PutObject":
    case "CreateMultipartUpload":
    case "UploadPart":
    case "CompleteMultipartUpload":
      return ["s3:PutObject"];
    case "ListParts":
      return ["s3:ListMultipartUploadParts"];
    case "AbortMultipartUpload":
      return ["s3:AbortMultipartUpload"];
    case "DeleteObject":
      return hasVersionId ? ["s3:DeleteObjectVersion", "s3:DeleteObject"] : ["s3:DeleteObject"];
    case "GetObjectTagging":
      return hasVersionId ? ["s3:GetObjectVersionTagging", "s3:GetObjectTagging"] : ["s3:GetObjectTagging"];
    case "PutObjectTagging":
      return hasVersionId ? ["s3:PutObjectVersionTagging", "s3:PutObjectTagging"] : ["s3:PutObjectTagging"];
    case "DeleteObjectTagging":
      return hasVersionId
        ? ["s3:DeleteObjectVersionTagging", "s3:DeleteObjectTagging"]
        : ["s3:DeleteObjectTagging"];
    default:
      return [`s3:${operation}`];
  }
}

export function s3ResourcesForOperation(bucketName: string, key?: string): string[] {
  const bucketArn = `arn:aws:s3:::${bucketName}`;
  if (key === undefined) {
    return [bucketArn];
  }
  const normalizedKey = key.startsWith("/") ? key.slice(1) : key;
  return [`${bucketArn}/${normalizedKey}`];
}
