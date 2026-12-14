import { S3ProtocolError } from "./errors.js";
import { encodeS3UrlKey, escapeXml } from "./xml.js";
import { S3_XML_NAMESPACE, extractOptionalScalar, extractRootElementBody, malformedXmlError } from "./xml-utils.js";

export type BucketVersioningStatusValue = "DISABLED" | "ENABLED" | "SUSPENDED";

export function parseVersioningConfigurationXml(rawXml: string): "ENABLED" | "SUSPENDED" {
  const inner = extractRootElementBody(rawXml, "VersioningConfiguration").trim();
  const status = extractOptionalScalar(inner, "Status");
  if (status === "Enabled") {
    return "ENABLED";
  }
  if (status === "Suspended") {
    return "SUSPENDED";
  }
  throw malformedXmlError("VersioningConfiguration Status must be Enabled or Suspended");
}

export function serializeVersioningConfigurationXml(status: BucketVersioningStatusValue): string {
  if (status === "DISABLED") {
    return [
      '<?xml version="1.0" encoding="UTF-8"?>',
      `<VersioningConfiguration xmlns="${S3_XML_NAMESPACE}"/>`,
    ].join("\n");
  }
  const s3Status = status === "ENABLED" ? "Enabled" : "Suspended";
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<VersioningConfiguration xmlns="${S3_XML_NAMESPACE}">`,
    `  <Status>${s3Status}</Status>`,
    "</VersioningConfiguration>",
  ].join("\n");
}

export interface ObjectVersionXmlEntry {
  key: string;
  versionId: string;
  isLatest: boolean;
  isDeleteMarker: boolean;
  lastModified: Date;
  etag?: string | null | undefined;
  sizeBytes: bigint | number;
  owner?: { id: string; displayName: string } | undefined;
}

export interface SerializeListVersionsInput {
  bucketName: string;
  prefix: string;
  keyMarker?: string | undefined;
  versionIdMarker?: string | undefined;
  nextKeyMarker?: string | undefined;
  nextVersionIdMarker?: string | undefined;
  delimiter?: string | undefined;
  maxKeys: number;
  isTruncated: boolean;
  encodingType?: "url" | undefined;
  versions: readonly ObjectVersionXmlEntry[];
  commonPrefixes: readonly string[];
}

function maybeEncode(val: string, encodingType: "url" | undefined): string {
  return encodingType === "url" ? encodeS3UrlKey(val) : val;
}

export function serializeListVersionsResultXml(input: SerializeListVersionsInput): string {
  const enc = input.encodingType;
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<ListVersionsResult xmlns="${S3_XML_NAMESPACE}">`,
    `  <Name>${escapeXml(input.bucketName)}</Name>`,
    `  <Prefix>${escapeXml(maybeEncode(input.prefix, enc))}</Prefix>`,
    `  <KeyMarker>${escapeXml(maybeEncode(input.keyMarker ?? "", enc))}</KeyMarker>`,
    `  <VersionIdMarker>${escapeXml(input.versionIdMarker ?? "")}</VersionIdMarker>`,
  ];

  if (input.nextKeyMarker !== undefined) {
    parts.push(`  <NextKeyMarker>${escapeXml(maybeEncode(input.nextKeyMarker, enc))}</NextKeyMarker>`);
  }
  if (input.nextVersionIdMarker !== undefined) {
    parts.push(`  <NextVersionIdMarker>${escapeXml(input.nextVersionIdMarker)}</NextVersionIdMarker>`);
  }
  if (input.delimiter !== undefined) {
    parts.push(`  <Delimiter>${escapeXml(maybeEncode(input.delimiter, enc))}</Delimiter>`);
  }
  if (enc !== undefined) {
    parts.push(`  <EncodingType>${enc}</EncodingType>`);
  }
  parts.push(`  <MaxKeys>${input.maxKeys}</MaxKeys>`);
  parts.push(`  <IsTruncated>${input.isTruncated}</IsTruncated>`);

  for (const item of input.versions) {
    if (item.isDeleteMarker) {
      parts.push("  <DeleteMarker>");
      parts.push(`    <Key>${escapeXml(maybeEncode(item.key, enc))}</Key>`);
      parts.push(`    <VersionId>${escapeXml(item.versionId)}</VersionId>`);
      parts.push(`    <IsLatest>${item.isLatest}</IsLatest>`);
      parts.push(`    <LastModified>${item.lastModified.toISOString()}</LastModified>`);
      if (item.owner) {
        parts.push("    <Owner>");
        parts.push(`      <ID>${escapeXml(item.owner.id)}</ID>`);
        parts.push(`      <DisplayName>${escapeXml(item.owner.displayName)}</DisplayName>`);
        parts.push("    </Owner>");
      }
      parts.push("  </DeleteMarker>");
      continue;
    }

    const etag = item.etag
      ? item.etag.startsWith('"')
        ? item.etag
        : `"${item.etag}"`
      : '"d41d8cd98f00b204e9800998ecf8427e"';
    parts.push("  <Version>");
    parts.push(`    <Key>${escapeXml(maybeEncode(item.key, enc))}</Key>`);
    parts.push(`    <VersionId>${escapeXml(item.versionId)}</VersionId>`);
    parts.push(`    <IsLatest>${item.isLatest}</IsLatest>`);
    parts.push(`    <LastModified>${item.lastModified.toISOString()}</LastModified>`);
    parts.push(`    <ETag>${escapeXml(etag)}</ETag>`);
    parts.push(`    <Size>${item.sizeBytes.toString()}</Size>`);
    parts.push("    <StorageClass>STANDARD</StorageClass>");
    if (item.owner) {
      parts.push("    <Owner>");
      parts.push(`      <ID>${escapeXml(item.owner.id)}</ID>`);
      parts.push(`      <DisplayName>${escapeXml(item.owner.displayName)}</DisplayName>`);
      parts.push("    </Owner>");
    }
    parts.push("  </Version>");
  }

  for (const cp of input.commonPrefixes) {
    parts.push("  <CommonPrefixes>");
    parts.push(`    <Prefix>${escapeXml(maybeEncode(cp, enc))}</Prefix>`);
    parts.push("  </CommonPrefixes>");
  }

  parts.push("</ListVersionsResult>");
  return parts.join("\n");
}

export function validateVersionId(versionId: string | undefined): string | undefined {
  if (versionId === undefined) return undefined;
  const trimmed = versionId.trim();
  if (!trimmed) {
    throw new S3ProtocolError("InvalidArgument", "Invalid version id specified");
  }
  return trimmed;
}
