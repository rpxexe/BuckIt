import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Transform, type TransformCallback } from "node:stream";
import { S3ProtocolError } from "./errors.js";
import { EMPTY_SHA256_HEX } from "./sigv4.js";

export interface AwsChunkedSignatureContext {
  seedSignature: string;
  amzDateString: string;
  scopeString: string;
  signingKey: Buffer;
}

export interface AwsChunkedDecodeOptions {
  expectedDecodedLength?: bigint | undefined;
  signatureContext?: AwsChunkedSignatureContext | undefined;
  highWaterMark?: number | undefined;
}

const CRLF = Buffer.from("\r\n", "ascii");

/**
 * Streaming `aws-chunked` decoder (`Transform`) operating in bounded O(1) memory
 * (at most one active chunk header + current payload slice). Supports optional
 * SigV4 per-chunk signature verification (`STREAMING-AWS4-HMAC-SHA256-PAYLOAD`).
 */
export function createAwsChunkedDecodeTransform(options: AwsChunkedDecodeOptions = {}): Transform {
  let state: "header" | "data" | "data_crlf" | "trailers" | "done" = "header";
  let headerBuf = Buffer.alloc(0);
  let remainingChunkBytes = 0;
  let totalDecodedBytes = 0n;
  let currentChunkHasher = options.signatureContext ? createHash("sha256") : null;
  let expectedChunkSig: string | undefined;
  let previousSig = options.signatureContext?.seedSignature ?? "";

  function verifyChunkSignature(dataSha256Hex: string, providedHex: string): void {
    const ctx = options.signatureContext;
    if (!ctx) return;

    const stringToSign = [
      "AWS4-HMAC-SHA256-PAYLOAD",
      ctx.amzDateString,
      ctx.scopeString,
      previousSig,
      EMPTY_SHA256_HEX,
      dataSha256Hex,
    ].join("\n");

    const expectedBuf = createHmac("sha256", ctx.signingKey).update(stringToSign, "utf8").digest();
    const providedBuf = Buffer.from(providedHex, "hex");
    if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
      throw new S3ProtocolError(
        "SignatureDoesNotMatch",
        "The chunk signature we calculated does not match the signature you provided.",
      );
    }
    previousSig = providedHex;
  }

  function parseHeaderLine(line: string): { size: number; signature?: string | undefined } {
    const semiIdx = line.indexOf(";");
    const sizeHex = (semiIdx === -1 ? line : line.slice(0, semiIdx)).trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeHex)) {
      throw new S3ProtocolError("InvalidRequest", "Malformed aws-chunked chunk size");
    }
    const size = Number.parseInt(sizeHex, 16);
    if (!Number.isSafeInteger(size) || size < 0 || size > 64 * 1024 * 1024) {
      throw new S3ProtocolError("InvalidRequest", "Invalid aws-chunked chunk size");
    }

    let signature: string | undefined;
    if (semiIdx !== -1) {
      const rest = line.slice(semiIdx + 1);
      for (const param of rest.split(";")) {
        const eqIdx = param.indexOf("=");
        if (eqIdx === -1) continue;
        const k = param.slice(0, eqIdx).trim();
        const v = param.slice(eqIdx + 1).trim();
        if (k === "chunk-signature") {
          if (!/^[0-9a-f]{64}$/.test(v)) {
            throw new S3ProtocolError("SignatureDoesNotMatch", "Malformed chunk-signature");
          }
          signature = v;
        }
      }
    }

    return { size, signature };
  }

  return new Transform({
    highWaterMark: options.highWaterMark ?? 64 * 1024,
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
      try {
        let buf = headerBuf.length > 0 ? Buffer.concat([headerBuf, chunk]) : chunk;
        headerBuf = Buffer.alloc(0);
        let offset = 0;

        while (offset < buf.length) {
          if (state === "done") {
            break;
          }

          if (state === "header") {
            const crlfIdx = buf.indexOf(CRLF, offset);
            if (crlfIdx === -1) {
              if (buf.length - offset > 4096) {
                throw new S3ProtocolError("InvalidRequest", "aws-chunked header line too long");
              }
              headerBuf = Buffer.from(buf.subarray(offset));
              break;
            }
            const line = buf.subarray(offset, crlfIdx).toString("ascii");
            offset = crlfIdx + 2;
            const parsed = parseHeaderLine(line);
            if (options.signatureContext && !parsed.signature) {
              throw new S3ProtocolError("SignatureDoesNotMatch", "Missing chunk-signature");
            }
            expectedChunkSig = parsed.signature;
            remainingChunkBytes = parsed.size;
            if (remainingChunkBytes === 0) {
              if (options.signatureContext && expectedChunkSig) {
                verifyChunkSignature(EMPTY_SHA256_HEX, expectedChunkSig);
              }
              state = "trailers";
            } else {
              currentChunkHasher = options.signatureContext ? createHash("sha256") : null;
              state = "data";
            }
            continue;
          }

          if (state === "data") {
            const available = buf.length - offset;
            const take = Math.min(available, remainingChunkBytes);
            const slice = buf.subarray(offset, offset + take);
            offset += take;
            remainingChunkBytes -= take;
            totalDecodedBytes += BigInt(take);
            currentChunkHasher?.update(slice);
            this.push(slice);

            if (remainingChunkBytes === 0) {
              if (currentChunkHasher && expectedChunkSig) {
                verifyChunkSignature(currentChunkHasher.digest("hex"), expectedChunkSig);
              }
              state = "data_crlf";
            }
            continue;
          }

          if (state === "data_crlf") {
            if (buf.length - offset < 2) {
              headerBuf = Buffer.from(buf.subarray(offset));
              break;
            }
            if (buf[offset] !== 0x0d || buf[offset + 1] !== 0x0a) {
              throw new S3ProtocolError("InvalidRequest", "Expected CRLF after aws-chunked data");
            }
            offset += 2;
            state = "header";
            continue;
          }

          if (state === "trailers") {
            const crlfIdx = buf.indexOf(CRLF, offset);
            if (crlfIdx === -1) {
              if (buf.length - offset > 16384) {
                throw new S3ProtocolError("InvalidRequest", "aws-chunked trailers too large");
              }
              headerBuf = Buffer.from(buf.subarray(offset));
              break;
            }
            const trailerLine = buf.subarray(offset, crlfIdx).toString("utf8");
            offset = crlfIdx + 2;
            if (trailerLine.length === 0) {
              state = "done";
            }
          }
        }

        buf = Buffer.alloc(0);
        callback();
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
    flush(callback: TransformCallback) {
      try {
        if (state !== "done" && state !== "trailers") {
          throw new S3ProtocolError("InvalidRequest", "Incomplete aws-chunked request body");
        }
        if (
          options.expectedDecodedLength !== undefined &&
          totalDecodedBytes !== options.expectedDecodedLength
        ) {
          throw new S3ProtocolError(
            "InvalidRequest",
            `Decoded payload length ${totalDecodedBytes.toString()} does not match x-amz-decoded-content-length ${options.expectedDecodedLength.toString()}`,
          );
        }
        callback();
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });
}

export interface ByteRange {
  start: bigint;
  end: bigint;
}

/**
 * Parses a single HTTP `Range: bytes=...` header against an object of `totalBytes`.
 * Throws `416 InvalidRange` when out of bounds or unsatisfiable.
 */
export function parseByteRangeHeader(rawRange: string, totalBytes: bigint): ByteRange {
  if (totalBytes <= 0n) {
    throw new S3ProtocolError("InvalidRange", "The requested range is not satisfiable");
  }

  const trimmed = rawRange.trim();
  const match = /^bytes=([^,]+)$/i.exec(trimmed);
  if (!match) {
    throw new S3ProtocolError("InvalidRange", "The requested range is not satisfiable");
  }

  const spec = match[1]!.trim();
  const dashIdx = spec.indexOf("-");
  if (dashIdx === -1) {
    throw new S3ProtocolError("InvalidRange", "The requested range is not satisfiable");
  }

  const left = spec.slice(0, dashIdx).trim();
  const right = spec.slice(dashIdx + 1).trim();

  if (left === "" && right === "") {
    throw new S3ProtocolError("InvalidRange", "The requested range is not satisfiable");
  }

  if (left === "") {
    if (!/^\d+$/.test(right)) {
      throw new S3ProtocolError("InvalidRange", "The requested range is not satisfiable");
    }
    const suffix = BigInt(right);
    if (suffix <= 0n) {
      throw new S3ProtocolError("InvalidRange", "The requested range is not satisfiable");
    }
    const start = suffix >= totalBytes ? 0n : totalBytes - suffix;
    return { start, end: totalBytes - 1n };
  }

  if (!/^\d+$/.test(left)) {
    throw new S3ProtocolError("InvalidRange", "The requested range is not satisfiable");
  }
  const start = BigInt(left);
  if (start >= totalBytes) {
    throw new S3ProtocolError("InvalidRange", "The requested range is not satisfiable");
  }

  if (right === "") {
    return { start, end: totalBytes - 1n };
  }

  if (!/^\d+$/.test(right)) {
    throw new S3ProtocolError("InvalidRange", "The requested range is not satisfiable");
  }
  const parsedEnd = BigInt(right);
  if (parsedEnd < start) {
    throw new S3ProtocolError("InvalidRange", "The requested range is not satisfiable");
  }

  const end = parsedEnd >= totalBytes ? totalBytes - 1n : parsedEnd;
  return { start, end };
}

function stripOptionalQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function matchesEntityTagList(headerVal: string, currentEtag: string): boolean {
  const trimmed = headerVal.trim();
  if (trimmed === "*") {
    return true;
  }
  const normalizedTarget = stripOptionalQuotes(currentEtag);
  for (const part of trimmed.split(",")) {
    const candidate = part.trim();
    if (!candidate) continue;
    // Weak entity tags never satisfy strong comparison unless stripped on If-None-Match; handle exact ETag values
    const clean = candidate.startsWith("W/") ? candidate.slice(2).trim() : candidate;
    if (stripOptionalQuotes(clean) === normalizedTarget) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates an HTTP `If-Range` header against the object's ETag and Last-Modified timestamp (RFC 9110 §13.1.5).
 * Returns `true` when the `Range` header should be honored (`206 Partial Content`),
 * or `false` when the `Range` header must be ignored and the full `200 OK` representation returned.
 */
export function evaluateIfRangeHeader(
  rawIfRange: string,
  etag: string,
  lastModified: Date,
): boolean {
  const trimmed = rawIfRange.trim();
  if (!trimmed) {
    return false;
  }

  // Weak ETags MUST NOT match in If-Range (RFC 9110 §13.1.5)
  if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) {
    return false;
  }

  // Entity-tag form (strong comparison; accept quoted or bare hex ETag tokens)
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    /^[0-9a-f]{32}(?:-\d+)?$/i.test(trimmed)
  ) {
    return stripOptionalQuotes(trimmed).toLowerCase() === stripOptionalQuotes(etag).toLowerCase();
  }

  // HTTP-date form (1-second resolution)
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    const objSec = Math.floor(lastModified.getTime() / 1000);
    const ifRangeSec = Math.floor(parsedDateMs / 1000);
    return objSec <= ifRangeSec;
  }

  return false;
}

/**
 * Evaluates standard HTTP conditional request headers (`If-Match`, `If-Unmodified-Since`,
 * `If-None-Match`, `If-Modified-Since`) for GetObject / HeadObject per RFC 9110.
 */
export function evaluateReadPreconditions(headers: {
  ifMatch?: string | undefined;
  ifUnmodifiedSince?: string | undefined;
  ifNoneMatch?: string | undefined;
  ifModifiedSince?: string | undefined;
  etag: string;
  lastModified: Date;
}): "proceed" | "not_modified" | "precondition_failed" {
  const objSec = Math.floor(headers.lastModified.getTime() / 1000);

  if (headers.ifMatch !== undefined) {
    if (!matchesEntityTagList(headers.ifMatch, headers.etag)) {
      return "precondition_failed";
    }
  } else if (headers.ifUnmodifiedSince !== undefined) {
    const ms = Date.parse(headers.ifUnmodifiedSince.trim());
    if (!Number.isNaN(ms) && objSec > Math.floor(ms / 1000)) {
      return "precondition_failed";
    }
  }

  if (headers.ifNoneMatch !== undefined) {
    if (matchesEntityTagList(headers.ifNoneMatch, headers.etag)) {
      return "not_modified";
    }
  } else if (headers.ifModifiedSince !== undefined) {
    const ms = Date.parse(headers.ifModifiedSince.trim());
    if (!Number.isNaN(ms) && objSec <= Math.floor(ms / 1000)) {
      return "not_modified";
    }
  }

  return "proceed";
}
