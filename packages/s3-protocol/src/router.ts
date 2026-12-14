import { S3ProtocolError } from "./errors.js";

const S3_BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const IPV4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export type S3RequiredPermission =
  | "bucket:read"
  | "bucket:create"
  | "bucket:update"
  | "bucket:delete"
  | "object:read"
  | "object:write"
  | "object:delete";

export interface ListObjectsV2ParsedQuery {
  prefix: string;
  delimiter?: string | undefined;
  maxKeys: number;
  continuationToken?: string | undefined;
  startAfter?: string | undefined;
  encodingType?: "url" | undefined;
}

export interface ListObjectsV1ParsedQuery {
  prefix: string;
  delimiter?: string | undefined;
  maxKeys: number;
  marker?: string | undefined;
  encodingType?: "url" | undefined;
}

export interface ListPartsParsedQuery {
  partNumberMarker: number;
  maxParts: number;
  encodingType?: "url" | undefined;
}

export interface ListObjectVersionsParsedQuery {
  prefix: string;
  delimiter?: string | undefined;
  maxKeys: number;
  keyMarker?: string | undefined;
  versionIdMarker?: string | undefined;
  encodingType?: "url" | undefined;
}

export interface GetObjectResponseHeaderOverrides {
  contentType?: string | undefined;
  contentDisposition?: string | undefined;
  cacheControl?: string | undefined;
  contentEncoding?: string | undefined;
  contentLanguage?: string | undefined;
  expires?: string | undefined;
}

export type ParsedS3Operation =
  | {
      operation: "ListBuckets";
      resource: "/";
      requiredPermission: "bucket:read";
    }
  | {
      operation: "CorsPreflight";
      bucketName: string;
      key?: string | undefined;
      resource: string;
      requiredPermission: "bucket:read";
    }
  | {
      operation: "HeadBucket";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:read";
    }
  | {
      operation: "CreateBucket";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:create";
    }
  | {
      operation: "DeleteBucket";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:delete";
    }
  | {
      operation: "GetBucketLocation";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:read";
    }
  | {
      operation: "GetBucketCors";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:read";
    }
  | {
      operation: "PutBucketCors";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:update";
    }
  | {
      operation: "DeleteBucketCors";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:update";
    }
  | {
      operation: "GetBucketPolicy";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:read";
    }
  | {
      operation: "PutBucketPolicy";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:update";
    }
  | {
      operation: "DeleteBucketPolicy";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:update";
    }
  | {
      operation: "GetBucketVersioning";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:read";
    }
  | {
      operation: "PutBucketVersioning";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:update";
    }
  | {
      operation: "GetBucketLifecycleConfiguration";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:read";
    }
  | {
      operation: "PutBucketLifecycleConfiguration";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:update";
    }
  | {
      operation: "DeleteBucketLifecycleConfiguration";
      bucketName: string;
      resource: string;
      requiredPermission: "bucket:update";
    }
  | {
      operation: "ListObjectVersions";
      bucketName: string;
      query: ListObjectVersionsParsedQuery;
      resource: string;
      requiredPermission: "bucket:read";
    }
  | {
      operation: "ListObjectsV2";
      bucketName: string;
      query: ListObjectsV2ParsedQuery;
      resource: string;
      requiredPermission: "bucket:read";
    }
  | {
      operation: "ListObjects";
      bucketName: string;
      query: ListObjectsV1ParsedQuery;
      resource: string;
      requiredPermission: "bucket:read";
    }
  | {
      operation: "UnsupportedBucketOperation";
      method: string;
      bucketName: string;
      subresource: string;
      resource: string;
      requiredPermission: S3RequiredPermission;
    }
  | {
      operation: "PutObject";
      bucketName: string;
      key: string;
      resource: string;
      requiredPermission: "object:write";
    }
  | {
      operation: "GetObject";
      bucketName: string;
      key: string;
      versionId?: string | undefined;
      responseOverrides?: GetObjectResponseHeaderOverrides | undefined;
      resource: string;
      requiredPermission: "object:read";
    }
  | {
      operation: "HeadObject";
      bucketName: string;
      key: string;
      versionId?: string | undefined;
      resource: string;
      requiredPermission: "object:read";
    }
  | {
      operation: "DeleteObject";
      bucketName: string;
      key: string;
      versionId?: string | undefined;
      resource: string;
      requiredPermission: "object:delete";
    }
  | {
      operation: "GetObjectTagging";
      bucketName: string;
      key: string;
      versionId?: string | undefined;
      resource: string;
      requiredPermission: "object:read";
    }
  | {
      operation: "PutObjectTagging";
      bucketName: string;
      key: string;
      versionId?: string | undefined;
      resource: string;
      requiredPermission: "object:write";
    }
  | {
      operation: "DeleteObjectTagging";
      bucketName: string;
      key: string;
      versionId?: string | undefined;
      resource: string;
      requiredPermission: "object:delete";
    }
  | {
      operation: "CreateMultipartUpload";
      bucketName: string;
      key: string;
      resource: string;
      requiredPermission: "object:write";
    }
  | {
      operation: "UploadPart";
      bucketName: string;
      key: string;
      uploadId: string;
      partNumber: number;
      resource: string;
      requiredPermission: "object:write";
    }
  | {
      operation: "ListParts";
      bucketName: string;
      key: string;
      uploadId: string;
      query: ListPartsParsedQuery;
      resource: string;
      requiredPermission: "object:read";
    }
  | {
      operation: "CompleteMultipartUpload";
      bucketName: string;
      key: string;
      uploadId: string;
      resource: string;
      requiredPermission: "object:write";
    }
  | {
      operation: "AbortMultipartUpload";
      bucketName: string;
      key: string;
      uploadId: string;
      resource: string;
      requiredPermission: "object:delete";
    }
  | {
      operation: "UnsupportedObjectOperation";
      method: string;
      bucketName: string;
      key: string;
      resource: string;
      requiredPermission: S3RequiredPermission;
    };

export function validateS3BucketName(bucketName: string): void {
  if (
    bucketName.length < 3 ||
    bucketName.length > 63 ||
    !S3_BUCKET_NAME_REGEX.test(bucketName) ||
    bucketName.startsWith("xn--") ||
    IPV4_REGEX.test(bucketName)
  ) {
    throw new S3ProtocolError("InvalidBucketName", "The specified bucket is not valid.", {
      bucketName,
    });
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new S3ProtocolError("InvalidRequest", "Request URI contains invalid percent-encoding");
  }
}

function parseQueryMap(rawQuery: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!rawQuery) {
    return map;
  }
  for (const part of rawQuery.split("&")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? "" : part.slice(eqIdx + 1);
    const key = safeDecode(rawKey);
    // S3 query parameters in list/subresource checks often use '+' or '%20' depending on client.
    const val = safeDecode(rawVal.replace(/\+/g, " "));
    if (!map.has(key)) {
      map.set(key, val);
    }
  }
  return map;
}

function parseMaxKeys(raw: string | undefined): number {
  if (raw === undefined) {
    return 1000;
  }
  if (!/^\d+$/.test(raw)) {
    throw new S3ProtocolError("InvalidArgument", "Argument max-keys must be an integer");
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0 || num > 2147483647) {
    throw new S3ProtocolError("InvalidArgument", "Argument max-keys is out of range");
  }
  return Math.min(num, 1000);
}

function parseEncodingType(raw: string | undefined): "url" | undefined {
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (raw === "url") {
    return "url";
  }
  throw new S3ProtocolError("InvalidArgument", `Invalid Encoding Method specified in Request`);
}

function parseNonNegativeIntQuery(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined || raw === "") {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    throw new S3ProtocolError("InvalidArgument", `Argument ${name} must be an integer`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 0 || num > 2147483647) {
    throw new S3ProtocolError("InvalidArgument", `Argument ${name} is out of range`);
  }
  return num;
}

function parsePartNumberQuery(raw: string | undefined): number {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new S3ProtocolError(
      "InvalidArgument",
      "Part number must be an integer between 1 and 10000, inclusive",
    );
  }
  const partNumber = Number(raw);
  if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
    throw new S3ProtocolError(
      "InvalidArgument",
      "Part number must be an integer between 1 and 10000, inclusive",
    );
  }
  return partNumber;
}

const DEFERRED_BUCKET_SUBRESOURCES = [
  "accelerate",
  "acl",
  "analytics",
  "delete",
  "encryption",
  "intelligent-tiering",
  "inventory",
  "logging",
  "metrics",
  "notification",
  "object-lock",
  "ownershipControls",
  "policyStatus",
  "publicAccessBlock",
  "replication",
  "requestPayment",
  "tagging",
  "uploads",
  "website",
] as const;

const DEFERRED_OBJECT_SUBRESOURCES = [
  "acl",
  "attributes",
  "legal-hold",
  "partNumber",
  "restore",
  "retention",
  "select",
  "torrent",
  "uploadId",
  "uploads",
] as const;

function parseResponseOverrides(query: Map<string, string>): GetObjectResponseHeaderOverrides | undefined {
  const overrides: GetObjectResponseHeaderOverrides = {};
  const ct = query.get("response-content-type");
  const cd = query.get("response-content-disposition");
  const cc = query.get("response-cache-control");
  const ce = query.get("response-content-encoding");
  const cl = query.get("response-content-language");
  const ex = query.get("response-expires");
  if (ct !== undefined && ct !== "") overrides.contentType = ct;
  if (cd !== undefined && cd !== "") overrides.contentDisposition = cd;
  if (cc !== undefined && cc !== "") overrides.cacheControl = cc;
  if (ce !== undefined && ce !== "") overrides.contentEncoding = ce;
  if (cl !== undefined && cl !== "") overrides.contentLanguage = cl;
  if (ex !== undefined && ex !== "") overrides.expires = ex;
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

function permissionForMethod(method: string, isObject: boolean): S3RequiredPermission {
  switch (method) {
    case "GET":
    case "HEAD":
      return isObject ? "object:read" : "bucket:read";
    case "PUT":
      return isObject ? "object:write" : "bucket:update";
    case "POST":
      return isObject ? "object:write" : "bucket:update";
    case "DELETE":
      return isObject ? "object:delete" : "bucket:delete";
    default:
      return isObject ? "object:read" : "bucket:read";
  }
}

/**
 * Parses an HTTP request using S3 path-style addressing (`/` or `/{bucket}` or `/{bucket}/{key}`).
 * Virtual-hosted-style addressing (`{bucket}.s3.example.com`) is intentionally deferred as a
 * later compatibility decision (see docs/s3-gateway-protocol.md).
 */
export function parsePathStyleS3Request(rawMethod: string, rawUrl: string): ParsedS3Operation {
  const method = rawMethod.toUpperCase();
  const qIdx = rawUrl.indexOf("?");
  const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? "" : rawUrl.slice(qIdx + 1);
  const query = parseQueryMap(rawQuery);

  const normalizedPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;

  if (normalizedPath === "/") {
    if (method === "GET") {
      return {
        operation: "ListBuckets",
        resource: "/",
        requiredPermission: "bucket:read",
      };
    }
    throw new S3ProtocolError(
      "MethodNotAllowed",
      "The specified method is not allowed against this resource.",
      { resource: "/" },
    );
  }

  // Split after leading '/' into bucket and optional key
  const withoutLeading = normalizedPath.slice(1);
  const slashIdx = withoutLeading.indexOf("/");
  const rawBucket = slashIdx === -1 ? withoutLeading : withoutLeading.slice(0, slashIdx);
  const rawKey = slashIdx === -1 ? "" : withoutLeading.slice(slashIdx + 1);

  const bucketName = safeDecode(rawBucket);
  validateS3BucketName(bucketName);

  const resource = normalizedPath;

  // Object-level request (`/{bucket}/{key}`)
  if (slashIdx !== -1 && rawKey.length > 0) {
    const key = safeDecode(rawKey);
    if (key.includes("\0") || Buffer.byteLength(key, "utf8") > 1024) {
      throw new S3ProtocolError("InvalidArgument", "Invalid object key", {
        bucketName,
        key,
      });
    }
    if (method === "OPTIONS") {
      return {
        operation: "CorsPreflight",
        bucketName,
        key,
        resource,
        requiredPermission: "bucket:read",
      };
    }
    if (
      method !== "GET" &&
      method !== "HEAD" &&
      method !== "PUT" &&
      method !== "POST" &&
      method !== "DELETE"
    ) {
      throw new S3ProtocolError(
        "MethodNotAllowed",
        "The specified method is not allowed against this resource.",
        { bucketName, key },
      );
    }

    if (query.has("uploads")) {
      if (method === "POST") {
        return {
          operation: "CreateMultipartUpload",
          bucketName,
          key,
          resource,
          requiredPermission: "object:write",
        };
      }
      throw new S3ProtocolError(
        "MethodNotAllowed",
        "The specified method is not allowed against this resource.",
        { bucketName, key },
      );
    }

    if (query.has("uploadId")) {
      const uploadId = (query.get("uploadId") ?? "").trim();
      if (!uploadId) {
        throw new S3ProtocolError(
          "InvalidRequest",
          "The uploadId query parameter cannot be empty",
          {
            bucketName,
            key,
          },
        );
      }
      if (method === "PUT") {
        const partNumber = parsePartNumberQuery(query.get("partNumber"));
        return {
          operation: "UploadPart",
          bucketName,
          key,
          uploadId,
          partNumber,
          resource,
          requiredPermission: "object:write",
        };
      }
      if (method === "GET") {
        const partNumberMarker = parseNonNegativeIntQuery(
          query.get("part-number-marker"),
          "part-number-marker",
          0,
        );
        const maxPartsRaw = parseNonNegativeIntQuery(query.get("max-parts"), "max-parts", 1000);
        const encodingType = parseEncodingType(query.get("encoding-type"));
        return {
          operation: "ListParts",
          bucketName,
          key,
          uploadId,
          query: {
            partNumberMarker,
            maxParts: Math.min(maxPartsRaw, 1000),
            encodingType,
          },
          resource,
          requiredPermission: "object:read",
        };
      }
      if (method === "POST") {
        return {
          operation: "CompleteMultipartUpload",
          bucketName,
          key,
          uploadId,
          resource,
          requiredPermission: "object:write",
        };
      }
      if (method === "DELETE") {
        return {
          operation: "AbortMultipartUpload",
          bucketName,
          key,
          uploadId,
          resource,
          requiredPermission: "object:delete",
        };
      }
      throw new S3ProtocolError(
        "MethodNotAllowed",
        "The specified method is not allowed against this resource.",
        { bucketName, key },
      );
    }

    if (query.has("partNumber")) {
      throw new S3ProtocolError("InvalidRequest", "partNumber requires an uploadId parameter", {
        bucketName,
        key,
      });
    }

    for (const sub of DEFERRED_OBJECT_SUBRESOURCES) {
      if (query.has(sub)) {
        return {
          operation: "UnsupportedObjectOperation",
          method,
          bucketName,
          key,
          resource,
          requiredPermission: permissionForMethod(method, true),
        };
      }
    }

    const rawVersionId = query.get("versionId");
    const versionId =
      rawVersionId !== undefined
        ? rawVersionId.trim() ||
          (() => {
            throw new S3ProtocolError("InvalidArgument", "Invalid version id specified", {
              bucketName,
              key,
            });
          })()
        : undefined;

    if (query.has("tagging")) {
      if (method === "GET") {
        return {
          operation: "GetObjectTagging",
          bucketName,
          key,
          ...(versionId !== undefined ? { versionId } : {}),
          resource,
          requiredPermission: "object:read",
        };
      }
      if (method === "PUT") {
        return {
          operation: "PutObjectTagging",
          bucketName,
          key,
          ...(versionId !== undefined ? { versionId } : {}),
          resource,
          requiredPermission: "object:write",
        };
      }
      if (method === "DELETE") {
        return {
          operation: "DeleteObjectTagging",
          bucketName,
          key,
          ...(versionId !== undefined ? { versionId } : {}),
          resource,
          requiredPermission: "object:delete",
        };
      }
      throw new S3ProtocolError(
        "MethodNotAllowed",
        "The specified method is not allowed against this resource.",
        { bucketName, key },
      );
    }

    if (method === "PUT") {
      if (versionId !== undefined) {
        throw new S3ProtocolError(
          "InvalidRequest",
          "PUT object does not support the versionId query parameter",
          { bucketName, key },
        );
      }
      return {
        operation: "PutObject",
        bucketName,
        key,
        resource,
        requiredPermission: "object:write",
      };
    }
    if (method === "GET") {
      const responseOverrides = parseResponseOverrides(query);
      return {
        operation: "GetObject",
        bucketName,
        key,
        ...(versionId !== undefined ? { versionId } : {}),
        ...(responseOverrides !== undefined ? { responseOverrides } : {}),
        resource,
        requiredPermission: "object:read",
      };
    }
    if (method === "HEAD") {
      return {
        operation: "HeadObject",
        bucketName,
        key,
        ...(versionId !== undefined ? { versionId } : {}),
        resource,
        requiredPermission: "object:read",
      };
    }
    if (method === "DELETE") {
      return {
        operation: "DeleteObject",
        bucketName,
        key,
        ...(versionId !== undefined ? { versionId } : {}),
        resource,
        requiredPermission: "object:delete",
      };
    }

    return {
      operation: "UnsupportedObjectOperation",
      method,
      bucketName,
      key,
      resource,
      requiredPermission: permissionForMethod(method, true),
    };
  }

  // Bucket-level request (`/{bucket}` or `/{bucket}/`)
  if (method === "OPTIONS") {
    return {
      operation: "CorsPreflight",
      bucketName,
      resource,
      requiredPermission: "bucket:read",
    };
  }

  if (query.has("cors")) {
    if (method === "GET") {
      return { operation: "GetBucketCors", bucketName, resource, requiredPermission: "bucket:read" };
    }
    if (method === "PUT") {
      return {
        operation: "PutBucketCors",
        bucketName,
        resource,
        requiredPermission: "bucket:update",
      };
    }
    if (method === "DELETE") {
      return {
        operation: "DeleteBucketCors",
        bucketName,
        resource,
        requiredPermission: "bucket:update",
      };
    }
    throw new S3ProtocolError(
      "MethodNotAllowed",
      "The specified method is not allowed against this resource.",
      { bucketName },
    );
  }

  if (query.has("policy")) {
    if (method === "GET") {
      return {
        operation: "GetBucketPolicy",
        bucketName,
        resource,
        requiredPermission: "bucket:read",
      };
    }
    if (method === "PUT") {
      return {
        operation: "PutBucketPolicy",
        bucketName,
        resource,
        requiredPermission: "bucket:update",
      };
    }
    if (method === "DELETE") {
      return {
        operation: "DeleteBucketPolicy",
        bucketName,
        resource,
        requiredPermission: "bucket:update",
      };
    }
    throw new S3ProtocolError(
      "MethodNotAllowed",
      "The specified method is not allowed against this resource.",
      { bucketName },
    );
  }

  if (query.has("versioning")) {
    if (method === "GET") {
      return {
        operation: "GetBucketVersioning",
        bucketName,
        resource,
        requiredPermission: "bucket:read",
      };
    }
    if (method === "PUT") {
      return {
        operation: "PutBucketVersioning",
        bucketName,
        resource,
        requiredPermission: "bucket:update",
      };
    }
    throw new S3ProtocolError(
      "MethodNotAllowed",
      "The specified method is not allowed against this resource.",
      { bucketName },
    );
  }

  if (query.has("versions")) {
    if (method === "GET") {
      const prefix = query.get("prefix") ?? "";
      const delimiter = query.get("delimiter");
      const maxKeys = parseMaxKeys(query.get("max-keys"));
      const encodingType = parseEncodingType(query.get("encoding-type"));
      return {
        operation: "ListObjectVersions",
        bucketName,
        query: {
          prefix,
          delimiter: delimiter !== undefined && delimiter !== "" ? delimiter : undefined,
          maxKeys,
          keyMarker: query.get("key-marker"),
          versionIdMarker: query.get("version-id-marker"),
          encodingType,
        },
        resource,
        requiredPermission: "bucket:read",
      };
    }
    throw new S3ProtocolError(
      "MethodNotAllowed",
      "The specified method is not allowed against this resource.",
      { bucketName },
    );
  }

  if (query.has("lifecycle")) {
    if (method === "GET") {
      return {
        operation: "GetBucketLifecycleConfiguration",
        bucketName,
        resource,
        requiredPermission: "bucket:read",
      };
    }
    if (method === "PUT") {
      return {
        operation: "PutBucketLifecycleConfiguration",
        bucketName,
        resource,
        requiredPermission: "bucket:update",
      };
    }
    if (method === "DELETE") {
      return {
        operation: "DeleteBucketLifecycleConfiguration",
        bucketName,
        resource,
        requiredPermission: "bucket:update",
      };
    }
    throw new S3ProtocolError(
      "MethodNotAllowed",
      "The specified method is not allowed against this resource.",
      { bucketName },
    );
  }

  for (const sub of DEFERRED_BUCKET_SUBRESOURCES) {
    if (query.has(sub)) {
      const requiredPermission: S3RequiredPermission =
        sub === "delete"
          ? "object:delete"
          : sub === "uploads"
            ? "object:write"
            : permissionForMethod(method, false);
      return {
        operation: "UnsupportedBucketOperation",
        method,
        bucketName,
        subresource: sub,
        resource,
        requiredPermission,
      };
    }
  }

  if (method === "HEAD") {
    return {
      operation: "HeadBucket",
      bucketName,
      resource,
      requiredPermission: "bucket:read",
    };
  }

  if (method === "PUT") {
    return {
      operation: "CreateBucket",
      bucketName,
      resource,
      requiredPermission: "bucket:create",
    };
  }

  if (method === "DELETE") {
    return {
      operation: "DeleteBucket",
      bucketName,
      resource,
      requiredPermission: "bucket:delete",
    };
  }

  if (method === "GET") {
    if (query.has("location")) {
      return {
        operation: "GetBucketLocation",
        bucketName,
        resource,
        requiredPermission: "bucket:read",
      };
    }

    const prefix = query.get("prefix") ?? "";
    const delimiter = query.get("delimiter");
    const maxKeys = parseMaxKeys(query.get("max-keys"));
    const encodingType = parseEncodingType(query.get("encoding-type"));

    if (query.get("list-type") === "2") {
      return {
        operation: "ListObjectsV2",
        bucketName,
        query: {
          prefix,
          delimiter: delimiter !== undefined && delimiter !== "" ? delimiter : undefined,
          maxKeys,
          continuationToken: query.get("continuation-token"),
          startAfter: query.get("start-after"),
          encodingType,
        },
        resource,
        requiredPermission: "bucket:read",
      };
    }

    return {
      operation: "ListObjects",
      bucketName,
      query: {
        prefix,
        delimiter: delimiter !== undefined && delimiter !== "" ? delimiter : undefined,
        maxKeys,
        marker: query.get("marker"),
        encodingType,
      },
      resource,
      requiredPermission: "bucket:read",
    };
  }

  throw new S3ProtocolError(
    "MethodNotAllowed",
    "The specified method is not allowed against this resource.",
    { bucketName },
  );
}
