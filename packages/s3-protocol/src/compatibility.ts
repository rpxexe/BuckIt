export type CompatibilityProviderId =
  | "AWS_S3"
  | "CLOUDFLARE_R2"
  | "MINIO"
  | "S3_COMPATIBLE"
  | "GOOGLE_DRIVE";

export type ProviderOperationMode = "native" | "emulated" | "unsupported";

export type GatewaySupportLevel = "supported" | "partial" | "unsupported";

export interface S3OperationCompatibilityEntry {
  readonly operation: string;
  readonly category:
    | "Service"
    | "Bucket"
    | "Object"
    | "Multipart"
    | "Presigned"
    | "CORS"
    | "BucketPolicy"
    | "Tagging"
    | "Versioning"
    | "Lifecycle"
    | "Deferred";
  readonly httpMethod: string;
  readonly pathPattern: string;
  readonly gatewaySupport: GatewaySupportLevel;
  readonly providers: Readonly<Record<CompatibilityProviderId, ProviderOperationMode>>;
  readonly notes: string;
}

export interface S3CompatibilityMatrixDocument {
  readonly schemaVersion: "2026-12-14";
  readonly phase: 12;
  readonly product: "BuckIt S3 Gateway";
  readonly universalS3CompatibilityClaimed: false;
  readonly summary: string;
  readonly addressingModes: {
    readonly pathStyle: GatewaySupportLevel;
    readonly virtualHostedStyle: GatewaySupportLevel;
  };
  readonly operations: readonly S3OperationCompatibilityEntry[];
}

export const S3_COMPATIBILITY_MATRIX: S3CompatibilityMatrixDocument = {
  schemaVersion: "2026-12-14",
  phase: 12,
  product: "BuckIt S3 Gateway",
  universalS3CompatibilityClaimed: false,
  summary:
    "BuckIt provides a tenant-scoped, path-style S3-compatible gateway over heterogeneous storage providers. It explicitly defines native, emulated, and unsupported operations per provider and does not claim universal AWS S3 compatibility.",
  addressingModes: {
    pathStyle: "supported",
    virtualHostedStyle: "unsupported",
  },
  operations: [
    {
      operation: "ListBuckets",
      category: "Service",
      httpMethod: "GET",
      pathPattern: "/",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Returns active BuckIt tenant/project buckets from PostgreSQL metadata.",
    },
    {
      operation: "CreateBucket",
      category: "Bucket",
      httpMethod: "PUT",
      pathPattern: "/{bucket}",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Creates a logical tenant-scoped bucket in BuckIt PostgreSQL.",
    },
    {
      operation: "HeadBucket",
      category: "Bucket",
      httpMethod: "HEAD",
      pathPattern: "/{bucket}",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Validates bucket existence, project scope, and bucket policy.",
    },
    {
      operation: "DeleteBucket",
      category: "Bucket",
      httpMethod: "DELETE",
      pathPattern: "/{bucket}",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Requires ADMIN/OWNER role; fails with BucketNotEmpty if active objects or uploads exist.",
    },
    {
      operation: "GetBucketLocation",
      category: "Bucket",
      httpMethod: "GET",
      pathPattern: "/{bucket}?location",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Returns configured gateway S3_REGION LocationConstraint.",
    },
    {
      operation: "ListObjectsV2",
      category: "Bucket",
      httpMethod: "GET",
      pathPattern: "/{bucket}?list-type=2",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Supports prefix, delimiter, max-keys, continuation-token, start-after, encoding-type=url.",
    },
    {
      operation: "ListObjects",
      category: "Bucket",
      httpMethod: "GET",
      pathPattern: "/{bucket}",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Legacy V1 listing supporting prefix, delimiter, marker, max-keys, encoding-type=url.",
    },
    {
      operation: "PutObject",
      category: "Object",
      httpMethod: "PUT",
      pathPattern: "/{bucket}/{key}",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "native",
        CLOUDFLARE_R2: "native",
        MINIO: "native",
        S3_COMPATIBLE: "native",
        GOOGLE_DRIVE: "emulated",
      },
      notes:
        "Streams directly to upstream S3 or segments at S3_DRIVE_SEGMENT_SIZE_BYTES across Google Drive; supports Content-MD5, x-amz-checksum-sha256, x-amz-meta-*, x-amz-tagging, If-None-Match: *.",
    },
    {
      operation: "GetObject",
      category: "Object",
      httpMethod: "GET",
      pathPattern: "/{bucket}/{key}",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "native",
        CLOUDFLARE_R2: "native",
        MINIO: "native",
        S3_COMPATIBLE: "native",
        GOOGLE_DRIVE: "emulated",
      },
      notes:
        "Supports Range, If-Range, If-Match, If-None-Match, If-Modified-Since, If-Unmodified-Since, ?versionId=..., and response-* header overrides.",
    },
    {
      operation: "HeadObject",
      category: "Object",
      httpMethod: "HEAD",
      pathPattern: "/{bucket}/{key}",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "native",
        CLOUDFLARE_R2: "native",
        MINIO: "native",
        S3_COMPATIBLE: "native",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Supports Range, conditional headers, ?versionId=..., x-amz-version-id, and x-amz-tagging-count.",
    },
    {
      operation: "DeleteObject",
      category: "Object",
      httpMethod: "DELETE",
      pathPattern: "/{bucket}/{key}",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "native",
        CLOUDFLARE_R2: "native",
        MINIO: "native",
        S3_COMPATIBLE: "native",
        GOOGLE_DRIVE: "emulated",
      },
      notes:
        "Deletes unversioned objects immediately; creates delete markers or permanently deletes ?versionId=... on versioned buckets.",
    },
    {
      operation: "PresignedGetObject",
      category: "Presigned",
      httpMethod: "GET",
      pathPattern: "/{bucket}/{key}?X-Amz-Algorithm=AWS4-HMAC-SHA256&...",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes:
        "Routed through BuckIt s3-gateway without exposing upstream provider credentials. Validates SigV4 signature, X-Amz-Expires (1..604800s), credential scope, project scope, RBAC, and bucket policy.",
    },
    {
      operation: "PresignedPutObject",
      category: "Presigned",
      httpMethod: "PUT",
      pathPattern: "/{bucket}/{key}?X-Amz-Algorithm=AWS4-HMAC-SHA256&...",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes:
        "Routed through BuckIt s3-gateway with quota reservation and manifest verification. Validates signature, expiry, scope, RBAC (READONLY keys rejected), and bucket policy.",
    },
    {
      operation: "PresignedHeadObject",
      category: "Presigned",
      httpMethod: "HEAD",
      pathPattern: "/{bucket}/{key}?X-Amz-Algorithm=AWS4-HMAC-SHA256&...",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Supports SigV4 presigned HEAD requests with full signature, expiry, scope, and permission checks.",
    },
    {
      operation: "CreateMultipartUpload",
      category: "Multipart",
      httpMethod: "POST",
      pathPattern: "/{bucket}/{key}?uploads",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "native",
        CLOUDFLARE_R2: "native",
        MINIO: "native",
        S3_COMPATIBLE: "native",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Coordinates multipart upload state in PostgreSQL and segments parts across eligible providers.",
    },
    {
      operation: "UploadPart",
      category: "Multipart",
      httpMethod: "PUT",
      pathPattern: "/{bucket}/{key}?partNumber=N&uploadId=ID",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "native",
        CLOUDFLARE_R2: "native",
        MINIO: "native",
        S3_COMPATIBLE: "native",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Supports part numbers 1..10000, Content-MD5, x-amz-checksum-sha256, and presigned UploadPart.",
    },
    {
      operation: "ListParts",
      category: "Multipart",
      httpMethod: "GET",
      pathPattern: "/{bucket}/{key}?uploadId=ID",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Lists active uploaded parts from BuckIt PostgreSQL manifest.",
    },
    {
      operation: "CompleteMultipartUpload",
      category: "Multipart",
      httpMethod: "POST",
      pathPattern: "/{bucket}/{key}?uploadId=ID",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "native",
        CLOUDFLARE_R2: "native",
        MINIO: "native",
        S3_COMPATIBLE: "native",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Enforces part order, minimum non-trailing part size, ETags, and commits flattened manifest.",
    },
    {
      operation: "AbortMultipartUpload",
      category: "Multipart",
      httpMethod: "DELETE",
      pathPattern: "/{bucket}/{key}?uploadId=ID",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "native",
        CLOUDFLARE_R2: "native",
        MINIO: "native",
        S3_COMPATIBLE: "native",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Releases storage reservations and cleans up uploaded remote segments.",
    },
    {
      operation: "PutBucketCors",
      category: "CORS",
      httpMethod: "PUT",
      pathPattern: "/{bucket}?cors",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Stored on BuckIt bucket metadata (up to 100 rules) and enforced by s3-gateway.",
    },
    {
      operation: "GetBucketCors",
      category: "CORS",
      httpMethod: "GET",
      pathPattern: "/{bucket}?cors",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Returns CORSConfiguration XML or 404 NoSuchCORSConfiguration.",
    },
    {
      operation: "DeleteBucketCors",
      category: "CORS",
      httpMethod: "DELETE",
      pathPattern: "/{bucket}?cors",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Clears bucket CORS rules and returns 204 No Content.",
    },
    {
      operation: "CorsPreflight",
      category: "CORS",
      httpMethod: "OPTIONS",
      pathPattern: "/{bucket}/{key?}",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes:
        "Unauthenticated browser OPTIONS preflight evaluated against bucket CORS rules; CORS headers also attached to matching Origin requests.",
    },
    {
      operation: "PutBucketPolicy",
      category: "BucketPolicy",
      httpMethod: "PUT",
      pathPattern: "/{bucket}?policy",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes:
        "Validates IAM-style JSON policy statements and stores them on BuckIt bucket metadata (evaluated alongside RBAC; explicit Deny always wins).",
    },
    {
      operation: "GetBucketPolicy",
      category: "BucketPolicy",
      httpMethod: "GET",
      pathPattern: "/{bucket}?policy",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Returns JSON bucket policy or 404 NoSuchBucketPolicy.",
    },
    {
      operation: "DeleteBucketPolicy",
      category: "BucketPolicy",
      httpMethod: "DELETE",
      pathPattern: "/{bucket}?policy",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Clears bucket policy and returns 204 No Content.",
    },
    {
      operation: "PutObjectTagging",
      category: "Tagging",
      httpMethod: "PUT",
      pathPattern: "/{bucket}/{key}?tagging",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Stores up to 10 key/value tags per object or object version in PostgreSQL.",
    },
    {
      operation: "GetObjectTagging",
      category: "Tagging",
      httpMethod: "GET",
      pathPattern: "/{bucket}/{key}?tagging",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Returns Tagging XML for current object or ?versionId=...",
    },
    {
      operation: "DeleteObjectTagging",
      category: "Tagging",
      httpMethod: "DELETE",
      pathPattern: "/{bucket}/{key}?tagging",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Clears tags on current object or ?versionId=... and returns 204.",
    },
    {
      operation: "PutBucketVersioning",
      category: "Versioning",
      httpMethod: "PUT",
      pathPattern: "/{bucket}?versioning",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Switches bucket versioning between Enabled and Suspended in BuckIt PostgreSQL.",
    },
    {
      operation: "GetBucketVersioning",
      category: "Versioning",
      httpMethod: "GET",
      pathPattern: "/{bucket}?versioning",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Returns VersioningConfiguration XML (empty when unconfigured, or Enabled/Suspended).",
    },
    {
      operation: "ListObjectVersions",
      category: "Versioning",
      httpMethod: "GET",
      pathPattern: "/{bucket}?versions",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Lists Version and DeleteMarker entries with prefix, delimiter, key-marker, version-id-marker.",
    },
    {
      operation: "PutBucketLifecycleConfiguration",
      category: "Lifecycle",
      httpMethod: "PUT",
      pathPattern: "/{bucket}?lifecycle",
      gatewaySupport: "partial",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes:
        "Supports Expiration (Days, Date, ExpiredObjectDeleteMarker), NoncurrentVersionExpiration, and AbortIncompleteMultipartUpload; storage class Transitions return 501 NotImplemented.",
    },
    {
      operation: "GetBucketLifecycleConfiguration",
      category: "Lifecycle",
      httpMethod: "GET",
      pathPattern: "/{bucket}?lifecycle",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Returns LifecycleConfiguration XML or 404 NoSuchLifecycleConfiguration.",
    },
    {
      operation: "DeleteBucketLifecycleConfiguration",
      category: "Lifecycle",
      httpMethod: "DELETE",
      pathPattern: "/{bucket}?lifecycle",
      gatewaySupport: "supported",
      providers: {
        AWS_S3: "emulated",
        CLOUDFLARE_R2: "emulated",
        MINIO: "emulated",
        S3_COMPATIBLE: "emulated",
        GOOGLE_DRIVE: "emulated",
      },
      notes: "Clears bucket lifecycle configuration and returns 204.",
    },
    {
      operation: "CopyObject",
      category: "Deferred",
      httpMethod: "PUT",
      pathPattern: "/{bucket}/{key} (x-amz-copy-source)",
      gatewaySupport: "unsupported",
      providers: {
        AWS_S3: "unsupported",
        CLOUDFLARE_R2: "unsupported",
        MINIO: "unsupported",
        S3_COMPATIBLE: "unsupported",
        GOOGLE_DRIVE: "unsupported",
      },
      notes: "Returns 501 NotImplemented.",
    },
    {
      operation: "DeleteObjects",
      category: "Deferred",
      httpMethod: "POST",
      pathPattern: "/{bucket}?delete",
      gatewaySupport: "unsupported",
      providers: {
        AWS_S3: "unsupported",
        CLOUDFLARE_R2: "unsupported",
        MINIO: "unsupported",
        S3_COMPATIBLE: "unsupported",
        GOOGLE_DRIVE: "unsupported",
      },
      notes: "Batch multi-object delete returns 501 NotImplemented; use single DeleteObject.",
    },
    {
      operation: "ListMultipartUploads",
      category: "Deferred",
      httpMethod: "GET",
      pathPattern: "/{bucket}?uploads",
      gatewaySupport: "unsupported",
      providers: {
        AWS_S3: "unsupported",
        CLOUDFLARE_R2: "unsupported",
        MINIO: "unsupported",
        S3_COMPATIBLE: "unsupported",
        GOOGLE_DRIVE: "unsupported",
      },
      notes: "Returns 501 NotImplemented.",
    },
    {
      operation: "BucketAndObjectACLs",
      category: "Deferred",
      httpMethod: "GET/PUT",
      pathPattern: "/{bucket}/{key?}?acl",
      gatewaySupport: "unsupported",
      providers: {
        AWS_S3: "unsupported",
        CLOUDFLARE_R2: "unsupported",
        MINIO: "unsupported",
        S3_COMPATIBLE: "unsupported",
        GOOGLE_DRIVE: "unsupported",
      },
      notes: "Legacy S3 ACLs are unsupported (use RBAC + bucket policies); returns 501 NotImplemented.",
    },
    {
      operation: "ObjectLockAndLegalHold",
      category: "Deferred",
      httpMethod: "GET/PUT",
      pathPattern: "/{bucket}/{key?}?object-lock|retention|legal-hold",
      gatewaySupport: "unsupported",
      providers: {
        AWS_S3: "unsupported",
        CLOUDFLARE_R2: "unsupported",
        MINIO: "unsupported",
        S3_COMPATIBLE: "unsupported",
        GOOGLE_DRIVE: "unsupported",
      },
      notes: "WORM Object Lock / Retention / Legal Hold is unsupported; returns 501 NotImplemented.",
    },
    {
      operation: "LifecycleStorageClassTransitions",
      category: "Deferred",
      httpMethod: "PUT",
      pathPattern: "/{bucket}?lifecycle (<Transition>)",
      gatewaySupport: "unsupported",
      providers: {
        AWS_S3: "unsupported",
        CLOUDFLARE_R2: "unsupported",
        MINIO: "unsupported",
        S3_COMPATIBLE: "unsupported",
        GOOGLE_DRIVE: "unsupported",
      },
      notes: "Tiering transitions (e.g., Glacier/Deep Archive) are unsupported; returns 501 NotImplemented.",
    },
    {
      operation: "BucketReplicationAndNotifications",
      category: "Deferred",
      httpMethod: "GET/PUT/DELETE",
      pathPattern: "/{bucket}?replication|notification|website|accelerate",
      gatewaySupport: "unsupported",
      providers: {
        AWS_S3: "unsupported",
        CLOUDFLARE_R2: "unsupported",
        MINIO: "unsupported",
        S3_COMPATIBLE: "unsupported",
        GOOGLE_DRIVE: "unsupported",
      },
      notes: "Returns 501 NotImplemented.",
    },
    {
      operation: "PresignedPostFormUpload",
      category: "Deferred",
      httpMethod: "POST",
      pathPattern: "/{bucket}",
      gatewaySupport: "unsupported",
      providers: {
        AWS_S3: "unsupported",
        CLOUDFLARE_R2: "unsupported",
        MINIO: "unsupported",
        S3_COMPATIBLE: "unsupported",
        GOOGLE_DRIVE: "unsupported",
      },
      notes: "Browser multipart/form-data POST policy uploads are unsupported; use PresignedPutObject.",
    },
  ],
};

export function getS3CompatibilityMatrix(): S3CompatibilityMatrixDocument {
  return S3_COMPATIBILITY_MATRIX;
}
