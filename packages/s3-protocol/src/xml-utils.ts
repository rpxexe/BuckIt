import { S3ProtocolError } from "./errors.js";

export const S3_XML_NAMESPACE = "http://s3.amazonaws.com/doc/2006-03-01/";

export function unescapeXml(value: string): string {
  return value.replace(
    /&(lt|gt|quot|apos|amp|#(\d+)|#x([0-9a-fA-F]+));/g,
    (full, name: string, dec?: string, hex?: string) => {
      switch (name) {
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "amp":
          return "&";
        default: {
          const code = dec ? Number.parseInt(dec, 10) : hex ? Number.parseInt(hex, 16) : NaN;
          if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) {
            return full;
          }
          return String.fromCodePoint(code);
        }
      }
    },
  );
}

export function malformedXmlError(
  message = "The XML you provided was not well-formed or did not validate against our published schema",
): S3ProtocolError {
  return new S3ProtocolError("MalformedXML", message);
}

/**
 * Extracts the inner XML of a required/optional root element `<RootTag ...>...</RootTag>`
 * (including self-closing `<RootTag .../>` -> empty string).
 */
export function extractRootElementBody(rawXml: string, rootTag: string): string {
  const trimmed = rawXml.trim();
  if (!trimmed) {
    throw malformedXmlError();
  }
  const stripped = trimmed.replace(/^<\?xml[^?]*\?>\s*/i, "");
  const selfClosing = new RegExp(`^<${rootTag}(?:\\s+xmlns=["'][^"']*["'])?\\s*/>$`).exec(
    stripped,
  );
  if (selfClosing) {
    return "";
  }
  const openClose = new RegExp(
    `^<${rootTag}(?:\\s+xmlns=["'][^"']*["'])?\\s*>([\\s\\S]*)</${rootTag}>$`,
  ).exec(stripped);
  if (!openClose) {
    throw malformedXmlError();
  }
  return openClose[1] ?? "";
}

/**
 * Extracts all direct or matched blocks `<Tag>...</Tag>` (or `<Tag/>` as empty string).
 */
export function extractElementBlocks(xml: string, tagName: string): string[] {
  const blocks: string[] = [];
  const regex = new RegExp(`<${tagName}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${tagName}>)`, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    blocks.push(match[1] ?? "");
  }
  return blocks;
}

/**
 * Extracts a single optional scalar element text value (unescaped & trimmed).
 * Throws MalformedXML if repeated.
 */
export function extractOptionalScalar(xml: string, tagName: string): string | undefined {
  const values = extractAllScalars(xml, tagName);
  if (values.length === 0) return undefined;
  if (values.length > 1) {
    throw malformedXmlError(`Duplicate <${tagName}> element`);
  }
  return values[0];
}

export function extractAllScalars(xml: string, tagName: string): string[] {
  const results: string[] = [];
  const regex = new RegExp(`<${tagName}(?:\\s[^>]*)?(?:/>|>([^<]*)</${tagName}>)`, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    results.push(unescapeXml(match[1] ?? "").trim());
  }
  return results;
}
