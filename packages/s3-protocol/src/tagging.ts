import { S3ProtocolError } from "./errors.js";
import { escapeXml } from "./xml.js";
import {
  S3_XML_NAMESPACE,
  extractElementBlocks,
  extractOptionalScalar,
  extractRootElementBody,
  malformedXmlError,
} from "./xml-utils.js";

const MAX_OBJECT_TAGS = 10;
const MAX_TAG_KEY_LENGTH = 128;
const MAX_TAG_VALUE_LENGTH = 256;

export interface ObjectTag {
  key: string;
  value: string;
}

export function validateObjectTags(tags: readonly ObjectTag[]): ObjectTag[] {
  if (tags.length > MAX_OBJECT_TAGS) {
    throw new S3ProtocolError(
      "InvalidTag",
      `Object tags cannot be greater than ${MAX_OBJECT_TAGS}`,
    );
  }
  const seen = new Set<string>();
  const normalized: ObjectTag[] = [];
  for (const tag of tags) {
    if (tag.key.length === 0 || tag.key.length > MAX_TAG_KEY_LENGTH) {
      throw new S3ProtocolError(
        "InvalidTag",
        `Tag key length must be between 1 and ${MAX_TAG_KEY_LENGTH} characters`,
      );
    }
    if (tag.value.length > MAX_TAG_VALUE_LENGTH) {
      throw new S3ProtocolError(
        "InvalidTag",
        `Tag value length must not exceed ${MAX_TAG_VALUE_LENGTH} characters`,
      );
    }
    if (seen.has(tag.key)) {
      throw new S3ProtocolError("InvalidTag", `Duplicate tag key '${tag.key}'`);
    }
    seen.add(tag.key);
    normalized.push({ key: tag.key, value: tag.value });
  }
  return normalized;
}

export function parseTaggingXml(rawXml: string): ObjectTag[] {
  const inner = extractRootElementBody(rawXml, "Tagging").trim();
  if (!inner) {
    throw malformedXmlError("Tagging must contain a TagSet element");
  }
  const tagSetBlocks = extractElementBlocks(inner, "TagSet");
  if (tagSetBlocks.length !== 1) {
    throw malformedXmlError("Tagging must contain exactly one TagSet element");
  }
  const tagSetInner = tagSetBlocks[0]!.trim();
  if (!tagSetInner) {
    return [];
  }

  const tagBlocks = extractElementBlocks(tagSetInner, "Tag");
  if (tagBlocks.length === 0) {
    throw malformedXmlError("Invalid TagSet content");
  }

  const tags: ObjectTag[] = [];
  for (const block of tagBlocks) {
    const key = extractOptionalScalar(block, "Key");
    const value = extractOptionalScalar(block, "Value");
    if (key === undefined || value === undefined) {
      throw malformedXmlError("Each Tag element must contain Key and Value");
    }
    tags.push({ key, value });
  }

  return validateObjectTags(tags);
}

export function parseTaggingHeader(rawHeader: string | undefined): Record<string, string> {
  if (!rawHeader || !rawHeader.trim()) {
    return {};
  }
  const tags: ObjectTag[] = [];
  for (const pair of rawHeader.split("&")) {
    if (!pair) continue;
    const eqIdx = pair.indexOf("=");
    const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? "" : pair.slice(eqIdx + 1);
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      value = decodeURIComponent(rawVal.replace(/\+/g, " "));
    } catch {
      throw new S3ProtocolError("InvalidTag", "Invalid percent-encoding in x-amz-tagging header");
    }
    tags.push({ key, value });
  }
  return tagsListToRecord(validateObjectTags(tags));
}

export function serializeTaggingXml(tags: readonly ObjectTag[]): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<Tagging xmlns="${S3_XML_NAMESPACE}">`,
  ];
  if (tags.length === 0) {
    parts.push("  <TagSet/>");
  } else {
    parts.push("  <TagSet>");
    for (const tag of tags) {
      parts.push("    <Tag>");
      parts.push(`      <Key>${escapeXml(tag.key)}</Key>`);
      parts.push(`      <Value>${escapeXml(tag.value)}</Value>`);
      parts.push("    </Tag>");
    }
    parts.push("  </TagSet>");
  }
  parts.push("</Tagging>");
  return parts.join("\n");
}

export function tagsRecordToList(raw: unknown): ObjectTag[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return [];
  }
  const out: ObjectTag[] = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") {
      out.push({ key, value });
    }
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export function tagsListToRecord(tags: readonly ObjectTag[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const tag of tags) {
    out[tag.key] = tag.value;
  }
  return out;
}
