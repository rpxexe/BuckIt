import { S3ProtocolError } from "./errors.js";
import type { ObjectTag } from "./tagging.js";
import { escapeXml } from "./xml.js";
import {
  S3_XML_NAMESPACE,
  extractElementBlocks,
  extractOptionalScalar,
  extractRootElementBody,
  malformedXmlError,
} from "./xml-utils.js";

const MAX_LIFECYCLE_RULES = 1000;

export interface LifecycleFilter {
  prefix?: string | undefined;
  tags?: ObjectTag[] | undefined;
}

export interface LifecycleExpiration {
  days?: number | undefined;
  date?: string | undefined;
  expiredObjectDeleteMarker?: boolean | undefined;
}

export interface LifecycleNoncurrentExpiration {
  noncurrentDays: number;
  newerNoncurrentVersions?: number | undefined;
}

export interface LifecycleRule {
  id: string;
  status: "Enabled" | "Disabled";
  filter: LifecycleFilter;
  expiration?: LifecycleExpiration | undefined;
  noncurrentVersionExpiration?: LifecycleNoncurrentExpiration | undefined;
  abortIncompleteMultipartUpload?: { daysAfterInitiation: number } | undefined;
}

function parsePositiveInt(raw: string, fieldName: string): number {
  if (!/^\d+$/.test(raw)) {
    throw malformedXmlError(`${fieldName} must be a positive integer`);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 1) {
    throw new S3ProtocolError("InvalidArgument", `${fieldName} must be at least 1`);
  }
  return num;
}

function parseTagsInBlock(block: string): ObjectTag[] {
  const tagBlocks = extractElementBlocks(block, "Tag");
  const tags: ObjectTag[] = [];
  for (const tb of tagBlocks) {
    const key = extractOptionalScalar(tb, "Key");
    const value = extractOptionalScalar(tb, "Value");
    if (key === undefined || value === undefined || key.length === 0) {
      throw malformedXmlError("Lifecycle Tag filter requires Key and Value");
    }
    tags.push({ key, value });
  }
  return tags;
}

function parseFilterBlock(ruleBlock: string): LifecycleFilter {
  const filterBlocks = extractElementBlocks(ruleBlock, "Filter");
  if (filterBlocks.length > 1) {
    throw malformedXmlError("Rule cannot contain multiple Filter elements");
  }
  if (filterBlocks.length === 1) {
    const fBody = filterBlocks[0]!;
    const andBlocks = extractElementBlocks(fBody, "And");
    if (andBlocks.length > 1) {
      throw malformedXmlError("Filter cannot contain multiple And elements");
    }
    if (andBlocks.length === 1) {
      const andBody = andBlocks[0]!;
      const prefix = extractOptionalScalar(andBody, "Prefix");
      const tags = parseTagsInBlock(andBody);
      return {
        ...(prefix !== undefined ? { prefix } : {}),
        ...(tags.length > 0 ? { tags } : {}),
      };
    }
    const prefix = extractOptionalScalar(fBody, "Prefix");
    const tags = parseTagsInBlock(fBody);
    return {
      ...(prefix !== undefined ? { prefix } : {}),
      ...(tags.length > 0 ? { tags } : {}),
    };
  }

  // Legacy S3 <Rule><Prefix>...</Prefix></Rule>
  const legacyPrefix = extractOptionalScalar(ruleBlock, "Prefix");
  if (legacyPrefix !== undefined) {
    return { prefix: legacyPrefix };
  }
  return {};
}

export function parseLifecycleConfigurationXml(rawXml: string): LifecycleRule[] {
  const inner = extractRootElementBody(rawXml, "LifecycleConfiguration").trim();
  if (!inner) {
    throw malformedXmlError("LifecycleConfiguration must contain at least one Rule");
  }

  const ruleBlocks = extractElementBlocks(inner, "Rule");
  if (ruleBlocks.length === 0 || ruleBlocks.length > MAX_LIFECYCLE_RULES) {
    throw malformedXmlError(`Rule count must be between 1 and ${MAX_LIFECYCLE_RULES}`);
  }

  const rules: LifecycleRule[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < ruleBlocks.length; i += 1) {
    const block = ruleBlocks[i]!;
    if (
      /<Transition\b/i.test(block) ||
      /<NoncurrentVersionTransition\b/i.test(block)
    ) {
      throw new S3ProtocolError(
        "NotImplemented",
        "Storage class transitions are not implemented; only Expiration, NoncurrentVersionExpiration, and AbortIncompleteMultipartUpload are supported",
      );
    }

    const rawId = extractOptionalScalar(block, "ID");
    const id = rawId && rawId.length > 0 ? rawId : `rule-${i + 1}`;
    if (seenIds.has(id)) {
      throw new S3ProtocolError("InvalidRequest", `Duplicate lifecycle rule ID '${id}'`);
    }
    seenIds.add(id);

    const status = extractOptionalScalar(block, "Status");
    if (status !== "Enabled" && status !== "Disabled") {
      throw malformedXmlError("Lifecycle Rule Status must be Enabled or Disabled");
    }

    const filter = parseFilterBlock(block);

    let expiration: LifecycleExpiration | undefined;
    const expBlocks = extractElementBlocks(block, "Expiration");
    if (expBlocks.length > 1) {
      throw malformedXmlError("Rule cannot contain multiple Expiration elements");
    }
    if (expBlocks.length === 1) {
      const eBody = expBlocks[0]!;
      const rawDays = extractOptionalScalar(eBody, "Days");
      const rawDate = extractOptionalScalar(eBody, "Date");
      const rawDelMarker = extractOptionalScalar(eBody, "ExpiredObjectDeleteMarker");

      const exp: LifecycleExpiration = {};
      if (rawDays !== undefined && rawDays !== "") {
        exp.days = parsePositiveInt(rawDays, "Expiration.Days");
      }
      if (rawDate !== undefined && rawDate !== "") {
        const parsedDate = Date.parse(rawDate);
        if (!Number.isFinite(parsedDate)) {
          throw malformedXmlError("Expiration.Date must be a valid ISO-8601 date");
        }
        exp.date = new Date(parsedDate).toISOString();
      }
      if (rawDelMarker !== undefined && rawDelMarker !== "") {
        if (rawDelMarker !== "true" && rawDelMarker !== "false") {
          throw malformedXmlError("ExpiredObjectDeleteMarker must be true or false");
        }
        exp.expiredObjectDeleteMarker = rawDelMarker === "true";
      }
      if (
        exp.days === undefined &&
        exp.date === undefined &&
        exp.expiredObjectDeleteMarker === undefined
      ) {
        throw malformedXmlError(
          "Expiration must specify Days, Date, or ExpiredObjectDeleteMarker",
        );
      }
      if (
        (exp.days !== undefined && exp.date !== undefined) ||
        (exp.expiredObjectDeleteMarker !== undefined &&
          (exp.days !== undefined || exp.date !== undefined))
      ) {
        throw malformedXmlError(
          "Expiration cannot combine Days, Date, and ExpiredObjectDeleteMarker",
        );
      }
      expiration = exp;
    }

    let noncurrentVersionExpiration: LifecycleNoncurrentExpiration | undefined;
    const nveBlocks = extractElementBlocks(block, "NoncurrentVersionExpiration");
    if (nveBlocks.length > 1) {
      throw malformedXmlError("Rule cannot contain multiple NoncurrentVersionExpiration elements");
    }
    if (nveBlocks.length === 1) {
      const nBody = nveBlocks[0]!;
      const rawDays = extractOptionalScalar(nBody, "NoncurrentDays");
      if (rawDays === undefined || rawDays === "") {
        throw malformedXmlError("NoncurrentVersionExpiration requires NoncurrentDays");
      }
      const rawNewer = extractOptionalScalar(nBody, "NewerNoncurrentVersions");
      noncurrentVersionExpiration = {
        noncurrentDays: parsePositiveInt(rawDays, "NoncurrentDays"),
        ...(rawNewer !== undefined && rawNewer !== ""
          ? { newerNoncurrentVersions: parsePositiveInt(rawNewer, "NewerNoncurrentVersions") }
          : {}),
      };
    }

    let abortIncompleteMultipartUpload: { daysAfterInitiation: number } | undefined;
    const abortBlocks = extractElementBlocks(block, "AbortIncompleteMultipartUpload");
    if (abortBlocks.length > 1) {
      throw malformedXmlError("Rule cannot contain multiple AbortIncompleteMultipartUpload elements");
    }
    if (abortBlocks.length === 1) {
      const aBody = abortBlocks[0]!;
      const rawDays = extractOptionalScalar(aBody, "DaysAfterInitiation");
      if (rawDays === undefined || rawDays === "") {
        throw malformedXmlError("AbortIncompleteMultipartUpload requires DaysAfterInitiation");
      }
      abortIncompleteMultipartUpload = {
        daysAfterInitiation: parsePositiveInt(rawDays, "DaysAfterInitiation"),
      };
    }

    if (!expiration && !noncurrentVersionExpiration && !abortIncompleteMultipartUpload) {
      throw malformedXmlError(
        "Lifecycle Rule must specify at least one action (Expiration, NoncurrentVersionExpiration, or AbortIncompleteMultipartUpload)",
      );
    }

    rules.push({
      id,
      status,
      filter,
      ...(expiration ? { expiration } : {}),
      ...(noncurrentVersionExpiration ? { noncurrentVersionExpiration } : {}),
      ...(abortIncompleteMultipartUpload ? { abortIncompleteMultipartUpload } : {}),
    });
  }

  return rules;
}

export function serializeLifecycleConfigurationXml(rules: readonly LifecycleRule[]): string {
  const parts: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<LifecycleConfiguration xmlns="${S3_XML_NAMESPACE}">`,
  ];

  for (const rule of rules) {
    parts.push("  <Rule>");
    parts.push(`    <ID>${escapeXml(rule.id)}</ID>`);

    const tags = rule.filter.tags ?? [];
    const hasPrefix = rule.filter.prefix !== undefined;
    if (!hasPrefix && tags.length === 0) {
      parts.push("    <Filter/>");
    } else if ((hasPrefix && tags.length > 0) || tags.length > 1) {
      parts.push("    <Filter>");
      parts.push("      <And>");
      if (hasPrefix) {
        parts.push(`        <Prefix>${escapeXml(rule.filter.prefix!)}</Prefix>`);
      }
      for (const tag of tags) {
        parts.push("        <Tag>");
        parts.push(`          <Key>${escapeXml(tag.key)}</Key>`);
        parts.push(`          <Value>${escapeXml(tag.value)}</Value>`);
        parts.push("        </Tag>");
      }
      parts.push("      </And>");
      parts.push("    </Filter>");
    } else if (hasPrefix) {
      parts.push("    <Filter>");
      parts.push(`      <Prefix>${escapeXml(rule.filter.prefix!)}</Prefix>`);
      parts.push("    </Filter>");
    } else {
      const tag = tags[0]!;
      parts.push("    <Filter>");
      parts.push("      <Tag>");
      parts.push(`        <Key>${escapeXml(tag.key)}</Key>`);
      parts.push(`        <Value>${escapeXml(tag.value)}</Value>`);
      parts.push("      </Tag>");
      parts.push("    </Filter>");
    }

    parts.push(`    <Status>${rule.status}</Status>`);

    if (rule.expiration) {
      parts.push("    <Expiration>");
      if (rule.expiration.days !== undefined) {
        parts.push(`      <Days>${rule.expiration.days}</Days>`);
      }
      if (rule.expiration.date !== undefined) {
        parts.push(`      <Date>${escapeXml(rule.expiration.date)}</Date>`);
      }
      if (rule.expiration.expiredObjectDeleteMarker !== undefined) {
        parts.push(
          `      <ExpiredObjectDeleteMarker>${rule.expiration.expiredObjectDeleteMarker}</ExpiredObjectDeleteMarker>`,
        );
      }
      parts.push("    </Expiration>");
    }

    if (rule.noncurrentVersionExpiration) {
      parts.push("    <NoncurrentVersionExpiration>");
      parts.push(
        `      <NoncurrentDays>${rule.noncurrentVersionExpiration.noncurrentDays}</NoncurrentDays>`,
      );
      if (rule.noncurrentVersionExpiration.newerNoncurrentVersions !== undefined) {
        parts.push(
          `      <NewerNoncurrentVersions>${rule.noncurrentVersionExpiration.newerNoncurrentVersions}</NewerNoncurrentVersions>`,
        );
      }
      parts.push("    </NoncurrentVersionExpiration>");
    }

    if (rule.abortIncompleteMultipartUpload) {
      parts.push("    <AbortIncompleteMultipartUpload>");
      parts.push(
        `      <DaysAfterInitiation>${rule.abortIncompleteMultipartUpload.daysAfterInitiation}</DaysAfterInitiation>`,
      );
      parts.push("    </AbortIncompleteMultipartUpload>");
    }

    parts.push("  </Rule>");
  }

  parts.push("</LifecycleConfiguration>");
  return parts.join("\n");
}
