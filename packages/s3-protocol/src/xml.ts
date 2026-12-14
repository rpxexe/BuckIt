import { createHash } from "node:crypto";
import { S3ProtocolError, type S3ErrorCode, type S3ErrorDetails } from "./errors.js";
import { unescapeXml } from "./xml-utils.js";

const S3_XML_NAMESPACE = "http://s3.amazonaws.com/doc/2006-03-01/";
// XML 1.0 forbids C0 control characters except TAB (0x09), LF (0x0A), and CR (0x0D).
// eslint-disable-next-line no-control-regex
const INVALID_XML_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

export function escapeXml(value: string): string {
  return value
    .replace(INVALID_XML_CONTROL_CHARS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function xmlTag(name: string, value: string | number | bigint | boolean): string {
  return `<${name}>${escapeXml(String(value))}</${name}>`;
}

function formatIsoTimestamp(date: Date): string {
  return date.toISOString();
}

export function encodeS3UrlKey(key: string): string {
  return encodeURIComponent(key).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export interface SerializeS3ErrorInput {
  code: S3ErrorCode;
  message: string;
  resource?: string | undefined;
  requestId: string;
  hostId?: string | undefined;
  details?: S3ErrorDetails | undefined;
}

export function serializeS3ErrorXml(input: SerializeS3ErrorInput): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Error>",
    `  ${xmlTag("Code", input.code)}`,
    `  ${xmlTag("Message", input.message)}`,
  ];

  if (input.resource !== undefined) {
    parts.push(`  ${xmlTag("Resource", input.resource)}`);
  }
  parts.push(`  ${xmlTag("RequestId", input.requestId)}`);
  if (input.hostId !== undefined) {
    parts.push(`  ${xmlTag("HostId", input.hostId)}`);
  }

  const d = input.details;
  if (d?.bucketName !== undefined) {
    parts.push(`  ${xmlTag("BucketName", d.bucketName)}`);
  }
  if (d?.key !== undefined) {
    parts.push(`  ${xmlTag("Key", d.key)}`);
  }
  if (d?.region !== undefined) {
    parts.push(`  ${xmlTag("Region", d.region)}`);
  }
  if (d?.accessKeyId !== undefined) {
    parts.push(`  ${xmlTag("AWSAccessKeyId", d.accessKeyId)}`);
  }
  if (d?.requestTime !== undefined) {
    parts.push(`  ${xmlTag("RequestTime", d.requestTime)}`);
  }
  if (d?.serverTime !== undefined) {
    parts.push(`  ${xmlTag("ServerTime", d.serverTime)}`);
  }
  if (d?.maxAllowedSkewMilliseconds !== undefined) {
    parts.push(`  ${xmlTag("MaxAllowedSkewMilliseconds", d.maxAllowedSkewMilliseconds)}`);
  }

  parts.push("</Error>");
  return parts.join("\n");
}

export interface S3BucketXmlEntry {
  name: string;
  creationDate: Date;
}

export interface SerializeListBucketsInput {
  owner: {
    id: string;
    displayName: string;
  };
  buckets: readonly S3BucketXmlEntry[];
}

export function serializeListAllMyBucketsXml(input: SerializeListBucketsInput): string {
  const bucketsXml = input.buckets
    .map(
      (bucket) =>
        `    <Bucket>\n      ${xmlTag("Name", bucket.name)}\n      ${xmlTag("CreationDate", formatIsoTimestamp(bucket.creationDate))}\n    </Bucket>`,
    )
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<ListAllMyBucketsResult xmlns="${S3_XML_NAMESPACE}">`,
    "  <Owner>",
    `    ${xmlTag("ID", input.owner.id)}`,
    `    ${xmlTag("DisplayName", input.owner.displayName)}`,
    "  </Owner>",
    bucketsXml ? `  <Buckets>\n${bucketsXml}\n  </Buckets>` : "  <Buckets/>",
    "</ListAllMyBucketsResult>",
  ].join("\n");
}

export interface S3ObjectXmlEntry {
  key: string;
  lastModified: Date;
  etag?: string | null | undefined;
  sizeBytes: bigint | number;
  storageClass?: string | undefined;
  owner?: { id: string; displayName: string } | undefined;
}

export interface SerializeListBucketV2Input {
  bucketName: string;
  prefix: string;
  delimiter?: string | undefined;
  maxKeys: number;
  isTruncated: boolean;
  keyCount: number;
  continuationToken?: string | undefined;
  nextContinuationToken?: string | undefined;
  startAfter?: string | undefined;
  encodingType?: "url" | undefined;
  contents: readonly S3ObjectXmlEntry[];
  commonPrefixes: readonly string[];
}

function maybeEncodeKey(value: string, encodingType: "url" | undefined): string {
  return encodingType === "url" ? encodeS3UrlKey(value) : value;
}

function serializeContentsEntry(
  item: S3ObjectXmlEntry,
  encodingType: "url" | undefined,
  includeOwner: boolean,
): string {
  const etag = item.etag
    ? item.etag.startsWith('"')
      ? item.etag
      : `"${item.etag}"`
    : '"d41d8cd98f00b204e9800998ecf8427e"';
  const lines = [
    "  <Contents>",
    `    ${xmlTag("Key", maybeEncodeKey(item.key, encodingType))}`,
    `    ${xmlTag("LastModified", formatIsoTimestamp(item.lastModified))}`,
    `    ${xmlTag("ETag", etag)}`,
    `    ${xmlTag("Size", item.sizeBytes)}`,
    `    ${xmlTag("StorageClass", item.storageClass ?? "STANDARD")}`,
  ];
  if (includeOwner && item.owner) {
    lines.push("    <Owner>");
    lines.push(`      ${xmlTag("ID", item.owner.id)}`);
    lines.push(`      ${xmlTag("DisplayName", item.owner.displayName)}`);
    lines.push("    </Owner>");
  }
  lines.push("  </Contents>");
  return lines.join("\n");
}

export function serializeListBucketV2Xml(input: SerializeListBucketV2Input): string {
  const enc = input.encodingType;
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<ListBucketResult xmlns="${S3_XML_NAMESPACE}">`,
    `  ${xmlTag("Name", input.bucketName)}`,
    `  ${xmlTag("Prefix", maybeEncodeKey(input.prefix, enc))}`,
  ];

  if (input.delimiter !== undefined) {
    parts.push(`  ${xmlTag("Delimiter", maybeEncodeKey(input.delimiter, enc))}`);
  }
  if (input.continuationToken !== undefined) {
    parts.push(`  ${xmlTag("ContinuationToken", input.continuationToken)}`);
  }
  if (input.nextContinuationToken !== undefined) {
    parts.push(`  ${xmlTag("NextContinuationToken", input.nextContinuationToken)}`);
  }
  if (input.startAfter !== undefined) {
    parts.push(`  ${xmlTag("StartAfter", maybeEncodeKey(input.startAfter, enc))}`);
  }
  if (enc !== undefined) {
    parts.push(`  ${xmlTag("EncodingType", enc)}`);
  }
  parts.push(`  ${xmlTag("KeyCount", input.keyCount)}`);
  parts.push(`  ${xmlTag("MaxKeys", input.maxKeys)}`);
  parts.push(`  ${xmlTag("IsTruncated", input.isTruncated)}`);

  for (const item of input.contents) {
    parts.push(serializeContentsEntry(item, enc, false));
  }
  for (const cp of input.commonPrefixes) {
    parts.push("  <CommonPrefixes>");
    parts.push(`    ${xmlTag("Prefix", maybeEncodeKey(cp, enc))}`);
    parts.push("  </CommonPrefixes>");
  }

  parts.push("</ListBucketResult>");
  return parts.join("\n");
}

export interface SerializeListBucketV1Input {
  bucketName: string;
  prefix: string;
  marker?: string | undefined;
  nextMarker?: string | undefined;
  delimiter?: string | undefined;
  maxKeys: number;
  isTruncated: boolean;
  encodingType?: "url" | undefined;
  contents: readonly S3ObjectXmlEntry[];
  commonPrefixes: readonly string[];
}

export function serializeListBucketV1Xml(input: SerializeListBucketV1Input): string {
  const enc = input.encodingType;
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<ListBucketResult xmlns="${S3_XML_NAMESPACE}">`,
    `  ${xmlTag("Name", input.bucketName)}`,
    `  ${xmlTag("Prefix", maybeEncodeKey(input.prefix, enc))}`,
    `  ${xmlTag("Marker", maybeEncodeKey(input.marker ?? "", enc))}`,
  ];

  if (input.nextMarker !== undefined) {
    parts.push(`  ${xmlTag("NextMarker", maybeEncodeKey(input.nextMarker, enc))}`);
  }
  if (input.delimiter !== undefined) {
    parts.push(`  ${xmlTag("Delimiter", maybeEncodeKey(input.delimiter, enc))}`);
  }
  if (enc !== undefined) {
    parts.push(`  ${xmlTag("EncodingType", enc)}`);
  }
  parts.push(`  ${xmlTag("MaxKeys", input.maxKeys)}`);
  parts.push(`  ${xmlTag("IsTruncated", input.isTruncated)}`);

  for (const item of input.contents) {
    parts.push(serializeContentsEntry(item, enc, true));
  }
  for (const cp of input.commonPrefixes) {
    parts.push("  <CommonPrefixes>");
    parts.push(`    ${xmlTag("Prefix", maybeEncodeKey(cp, enc))}`);
    parts.push("  </CommonPrefixes>");
  }

  parts.push("</ListBucketResult>");
  return parts.join("\n");
}

export function serializeLocationConstraintXml(region: string): string {
  if (region === "us-east-1") {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<LocationConstraint xmlns="${S3_XML_NAMESPACE}"/>`,
    ].join("\n");
  }
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<LocationConstraint xmlns="${S3_XML_NAMESPACE}">${escapeXml(region)}</LocationConstraint>`,
  ].join("\n");
}

export interface DeleteResultEntry {
  key: string;
  versionId?: string | undefined;
  deleteMarker?: boolean | undefined;
  deleteMarkerVersionId?: string | undefined;
}

export interface DeleteErrorEntry {
  key: string;
  versionId?: string | undefined;
  code: string;
  message: string;
}

export function serializeDeleteResultXml(input: {
  deleted: readonly DeleteResultEntry[];
  errors: readonly DeleteErrorEntry[];
}): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<DeleteResult xmlns="${S3_XML_NAMESPACE}">`,
  ];

  for (const item of input.deleted) {
    parts.push("  <Deleted>");
    parts.push(`    ${xmlTag("Key", item.key)}`);
    if (item.versionId !== undefined) {
      parts.push(`    ${xmlTag("VersionId", item.versionId)}`);
    }
    if (item.deleteMarker !== undefined) {
      parts.push(`    ${xmlTag("DeleteMarker", item.deleteMarker)}`);
    }
    if (item.deleteMarkerVersionId !== undefined) {
      parts.push(`    ${xmlTag("DeleteMarkerVersionId", item.deleteMarkerVersionId)}`);
    }
    parts.push("  </Deleted>");
  }

  for (const err of input.errors) {
    parts.push("  <Error>");
    parts.push(`    ${xmlTag("Key", err.key)}`);
    if (err.versionId !== undefined) {
      parts.push(`    ${xmlTag("VersionId", err.versionId)}`);
    }
    parts.push(`    ${xmlTag("Code", err.code)}`);
    parts.push(`    ${xmlTag("Message", err.message)}`);
    parts.push("  </Error>");
  }

  parts.push("</DeleteResult>");
  return parts.join("\n");
}

export function serializeCopyObjectResultXml(input: { etag: string; lastModified: Date }): string {
  const quotedEtag = input.etag.startsWith('"') ? input.etag : `"${input.etag}"`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<CopyObjectResult xmlns="${S3_XML_NAMESPACE}">`,
    `  ${xmlTag("LastModified", formatIsoTimestamp(input.lastModified))}`,
    `  ${xmlTag("ETag", quotedEtag)}`,
    "</CopyObjectResult>",
  ].join("\n");
}

export function serializeInitiateMultipartUploadResultXml(input: {
  bucketName: string;
  key: string;
  uploadId: string;
}): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<InitiateMultipartUploadResult xmlns="${S3_XML_NAMESPACE}">`,
    `  ${xmlTag("Bucket", input.bucketName)}`,
    `  ${xmlTag("Key", input.key)}`,
    `  ${xmlTag("UploadId", input.uploadId)}`,
    "</InitiateMultipartUploadResult>",
  ].join("\n");
}

export function serializeCompleteMultipartUploadResultXml(input: {
  location: string;
  bucketName: string;
  key: string;
  etag: string;
}): string {
  const quotedEtag = input.etag.startsWith('"') ? input.etag : `"${input.etag}"`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<CompleteMultipartUploadResult xmlns="${S3_XML_NAMESPACE}">`,
    `  ${xmlTag("Location", input.location)}`,
    `  ${xmlTag("Bucket", input.bucketName)}`,
    `  ${xmlTag("Key", input.key)}`,
    `  ${xmlTag("ETag", quotedEtag)}`,
    "</CompleteMultipartUploadResult>",
  ].join("\n");
}

/**
 * Parses an optional `<CreateBucketConfiguration>` XML body sent by S3 SDKs.
 */
export function parseCreateBucketConfigurationXml(rawBody: string): {
  locationConstraint?: string | undefined;
} {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    return {};
  }

  const stripped = trimmed.replace(/^<\?xml[^?]*\?>\s*/i, "");
  const rootMatch =
    /^<CreateBucketConfiguration(?:\s+xmlns=["'][^"']*["'])?\s*>([\s\S]*)<\/CreateBucketConfiguration>$/.exec(
      stripped,
    );
  if (!rootMatch) {
    throw new S3ProtocolError(
      "MalformedXML",
      "The XML you provided was not well-formed or did not validate against our published schema",
    );
  }

  const inner = (rootMatch[1] ?? "").trim();
  if (!inner) {
    return {};
  }

  const locMatch = /^<LocationConstraint>([^<]*)<\/LocationConstraint>$/.exec(inner);
  if (!locMatch) {
    throw new S3ProtocolError(
      "MalformedXML",
      "The XML you provided was not well-formed or did not validate against our published schema",
    );
  }

  const location = (locMatch[1] ?? "").trim();
  return location ? { locationConstraint: location } : {};
}

export interface MultipartPartXmlEntry {
  partNumber: number;
  lastModified: Date;
  etag: string;
  sizeBytes: bigint | number;
}

export interface SerializeListPartsResultInput {
  bucketName: string;
  key: string;
  uploadId: string;
  initiator: { id: string; displayName: string };
  owner: { id: string; displayName: string };
  storageClass?: string | undefined;
  partNumberMarker: number;
  nextPartNumberMarker?: number | undefined;
  maxParts: number;
  isTruncated: boolean;
  encodingType?: "url" | undefined;
  parts: readonly MultipartPartXmlEntry[];
}

export function serializeListPartsResultXml(input: SerializeListPartsResultInput): string {
  const enc = input.encodingType;
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<ListPartsResult xmlns="${S3_XML_NAMESPACE}">`,
    `  ${xmlTag("Bucket", input.bucketName)}`,
    `  ${xmlTag("Key", maybeEncodeKey(input.key, enc))}`,
    `  ${xmlTag("UploadId", input.uploadId)}`,
    "  <Initiator>",
    `    ${xmlTag("ID", input.initiator.id)}`,
    `    ${xmlTag("DisplayName", input.initiator.displayName)}`,
    "  </Initiator>",
    "  <Owner>",
    `    ${xmlTag("ID", input.owner.id)}`,
    `    ${xmlTag("DisplayName", input.owner.displayName)}`,
    "  </Owner>",
    `  ${xmlTag("StorageClass", input.storageClass ?? "STANDARD")}`,
    `  ${xmlTag("PartNumberMarker", input.partNumberMarker)}`,
  ];
  if (input.nextPartNumberMarker !== undefined) {
    lines.push(`  ${xmlTag("NextPartNumberMarker", input.nextPartNumberMarker)}`);
  }
  if (enc !== undefined) {
    lines.push(`  ${xmlTag("EncodingType", enc)}`);
  }
  lines.push(`  ${xmlTag("MaxParts", input.maxParts)}`);
  lines.push(`  ${xmlTag("IsTruncated", input.isTruncated)}`);

  for (const part of input.parts) {
    const etag = part.etag.startsWith('"') ? part.etag : `"${part.etag}"`;
    lines.push("  <Part>");
    lines.push(`    ${xmlTag("PartNumber", part.partNumber)}`);
    lines.push(`    ${xmlTag("LastModified", formatIsoTimestamp(part.lastModified))}`);
    lines.push(`    ${xmlTag("ETag", etag)}`);
    lines.push(`    ${xmlTag("Size", part.sizeBytes)}`);
    lines.push("  </Part>");
  }

  lines.push("</ListPartsResult>");
  return lines.join("\n");
}

export interface CompletedMultipartPartInput {
  partNumber: number;
  etag: string;
}

/**
 * Normalizes an S3 ETag string by trimming outer whitespace and surrounding quotes.
 */
export function normalizeS3Etag(raw: string): string {
  return raw
    .trim()
    .replace(/^"+|"+$/g, "")
    .toLowerCase();
}

/**
 * Computes the standard S3 multipart ETag: `<md5(concat(binary part MD5s))>-<partCount>`.
 */
export function computeMultipartEtag(partHexMd5s: readonly string[]): string {
  if (partHexMd5s.length === 0) {
    throw new S3ProtocolError("InvalidRequest", "Cannot compute multipart ETag with zero parts");
  }
  const binaryParts = partHexMd5s.map((hex) => {
    const norm = normalizeS3Etag(hex);
    if (!/^[0-9a-f]{32}$/.test(norm)) {
      throw new S3ProtocolError("InvalidPart", `Invalid part MD5 ETag format: '${hex}'`);
    }
    return Buffer.from(norm, "hex");
  });
  const digestHex = createHash("md5").update(Buffer.concat(binaryParts)).digest("hex");
  return `${digestHex}-${partHexMd5s.length}`;
}

/**
 * Computes an S3 composite SHA-256 checksum over binary per-part SHA-256 digests:
 * `<sha256_hex(concat(binary part SHA256s))>-<partCount>`.
 */
export function computeCompositeSha256(partHexSha256s: readonly string[]): string {
  if (partHexSha256s.length === 0) {
    throw new S3ProtocolError(
      "InvalidRequest",
      "Cannot compute multipart composite SHA-256 with zero parts",
    );
  }
  const binaryParts = partHexSha256s.map((hex) => {
    const norm = hex.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(norm)) {
      throw new S3ProtocolError("InvalidPart", `Invalid part SHA-256 digest: '${hex}'`);
    }
    return Buffer.from(norm, "hex");
  });
  const digestHex = createHash("sha256").update(Buffer.concat(binaryParts)).digest("hex");
  return `${digestHex}-${partHexSha256s.length}`;
}

/**
 * Parses `<CompleteMultipartUpload>` XML body sent by S3 SDKs and validates part entries.
 */
export function parseCompleteMultipartUploadXml(rawBody: string): CompletedMultipartPartInput[] {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    throw new S3ProtocolError(
      "MalformedXML",
      "The XML you provided was not well-formed or did not validate against our published schema",
    );
  }

  const stripped = trimmed.replace(/^<\?xml[^?]*\?>\s*/i, "");
  const rootMatch =
    /^<CompleteMultipartUpload(?:\s+xmlns=["'][^"']*["'])?\s*>([\s\S]*)<\/CompleteMultipartUpload>$/.exec(
      stripped,
    );
  if (!rootMatch) {
    throw new S3ProtocolError(
      "MalformedXML",
      "The XML you provided was not well-formed or did not validate against our published schema",
    );
  }

  const inner = (rootMatch[1] ?? "").trim();
  if (!inner) {
    throw new S3ProtocolError(
      "MalformedXML",
      "The XML you provided was not well-formed or did not validate against our published schema",
    );
  }

  const parts: CompletedMultipartPartInput[] = [];
  const partBlockRegex = /<Part>([\s\S]*?)<\/Part>/g;
  let consumedLength = 0;
  let match: RegExpExecArray | null;
  let lastIndex = 0;

  while ((match = partBlockRegex.exec(inner)) !== null) {
    const between = inner.slice(lastIndex, match.index).trim();
    if (between.length > 0) {
      throw new S3ProtocolError(
        "MalformedXML",
        "The XML you provided was not well-formed or did not validate against our published schema",
      );
    }
    lastIndex = partBlockRegex.lastIndex;
    consumedLength += match[0].length;

    const partBody = match[1] ?? "";
    const partNumberMatches = [...partBody.matchAll(/<PartNumber>([^<]*)<\/PartNumber>/g)];
    const etagMatches = [...partBody.matchAll(/<ETag>([^<]*)<\/ETag>/g)];
    if (partNumberMatches.length !== 1 || etagMatches.length !== 1) {
      throw new S3ProtocolError(
        "MalformedXML",
        "The XML you provided was not well-formed or did not validate against our published schema",
      );
    }

    const rawPartNum = (partNumberMatches[0]![1] ?? "").trim();
    if (!/^\d+$/.test(rawPartNum)) {
      throw new S3ProtocolError(
        "MalformedXML",
        "The XML you provided was not well-formed or did not validate against our published schema",
      );
    }
    const partNumber = Number(rawPartNum);
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > 10000) {
      throw new S3ProtocolError(
        "InvalidArgument",
        "Part number must be an integer between 1 and 10000, inclusive",
      );
    }

    const rawEtag = unescapeXml((etagMatches[0]![1] ?? "").trim());
    const etag = normalizeS3Etag(rawEtag);
    if (!etag) {
      throw new S3ProtocolError(
        "MalformedXML",
        "The XML you provided was not well-formed or did not validate against our published schema",
      );
    }

    parts.push({ partNumber, etag });
  }

  const trailing = inner.slice(lastIndex).trim();
  if (consumedLength === 0 || trailing.length > 0 || parts.length === 0) {
    throw new S3ProtocolError(
      "MalformedXML",
      "The XML you provided was not well-formed or did not validate against our published schema",
    );
  }

  return parts;
}
