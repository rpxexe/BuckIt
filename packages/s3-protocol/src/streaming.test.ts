import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { S3ProtocolError } from "./errors.js";
import { EMPTY_SHA256_HEX, deriveSigV4SigningKey } from "./sigv4.js";
import {
  createAwsChunkedDecodeTransform,
  evaluateIfRangeHeader,
  evaluateReadPreconditions,
  parseByteRangeHeader,
} from "./streaming.js";

function encodeAwsChunked(
  chunks: readonly Buffer[],
  signatureCtx?: {
    seedSignature: string;
    amzDateString: string;
    scopeString: string;
    signingKey: Buffer;
  },
): Buffer {
  const parts: Buffer[] = [];
  let prevSig = signatureCtx?.seedSignature ?? "";

  const signChunk = (dataHashHex: string): string => {
    const sts = [
      "AWS4-HMAC-SHA256-PAYLOAD",
      signatureCtx!.amzDateString,
      signatureCtx!.scopeString,
      prevSig,
      EMPTY_SHA256_HEX,
      dataHashHex,
    ].join("\n");
    const sig = createHmac("sha256", signatureCtx!.signingKey).update(sts, "utf8").digest("hex");
    prevSig = sig;
    return sig;
  };

  for (const data of chunks) {
    const lenHex = data.byteLength.toString(16);
    if (signatureCtx) {
      const hash = createHash("sha256").update(data).digest("hex");
      const sig = signChunk(hash);
      parts.push(Buffer.from(`${lenHex};chunk-signature=${sig}\r\n`, "ascii"));
    } else {
      parts.push(Buffer.from(`${lenHex}\r\n`, "ascii"));
    }
    parts.push(data);
    parts.push(Buffer.from("\r\n", "ascii"));
  }

  if (signatureCtx) {
    const endSig = signChunk(EMPTY_SHA256_HEX);
    parts.push(Buffer.from(`0;chunk-signature=${endSig}\r\n\r\n`, "ascii"));
  } else {
    parts.push(Buffer.from("0\r\n\r\n", "ascii"));
  }

  return Buffer.concat(parts);
}

describe("@buckit/s3-protocol streaming helpers", () => {
  it("decodes aws-chunked payloads across arbitrary split boundaries with signature verification", async () => {
    const signingKey = deriveSigV4SigningKey(Buffer.from("AWS4test-secret", "utf8"), {
      dateStamp: "20261213",
      region: "us-east-1",
      service: "s3",
    });
    const ctx = {
      seedSignature: "a".repeat(64),
      amzDateString: "20261213T100000Z",
      scopeString: "20261213/us-east-1/s3/aws4_request",
      signingKey,
    };

    const c1 = Buffer.from("Hello, ", "utf8");
    const c2 = Buffer.from("streaming BuckIt world!", "utf8");
    const encoded = encodeAwsChunked([c1, c2], ctx);

    // Feed 3-byte slices to stress boundary parsing across header/data/CRLF splits
    const source = new Readable({
      read() {
        for (let i = 0; i < encoded.length; i += 3) {
          this.push(encoded.subarray(i, i + 3));
        }
        this.push(null);
      },
    });

    const decoder = createAwsChunkedDecodeTransform({
      expectedDecodedLength: BigInt(c1.byteLength + c2.byteLength),
      signatureContext: ctx,
    });

    const out: Buffer[] = [];
    for await (const chunk of source.pipe(decoder)) {
      out.push(chunk as Buffer);
    }
    expect(Buffer.concat(out).toString("utf8")).toBe("Hello, streaming BuckIt world!");
  });

  it("rejects tampered aws-chunked chunk signatures", async () => {
    const signingKey = deriveSigV4SigningKey(Buffer.from("AWS4test-secret", "utf8"), {
      dateStamp: "20261213",
      region: "us-east-1",
      service: "s3",
    });
    const ctx = {
      seedSignature: "b".repeat(64),
      amzDateString: "20261213T100000Z",
      scopeString: "20261213/us-east-1/s3/aws4_request",
      signingKey,
    };

    const encoded = encodeAwsChunked([Buffer.from("payload")], ctx);
    // Tamper the last byte of payload before CRLF
    const idx = encoded.indexOf("payload");
    encoded[idx] = "X".charCodeAt(0);

    const decoder = createAwsChunkedDecodeTransform({ signatureContext: ctx });
    const source = Readable.from([encoded]);

    await expect(async () => {
      for await (const _chunk of source.pipe(decoder)) {
        // drain
      }
    }).rejects.toMatchObject({ code: "SignatureDoesNotMatch" });
  });

  it("parses valid Range headers and rejects unsatisfiable ranges with 416 InvalidRange", () => {
    expect(parseByteRangeHeader("bytes=0-99", 1000n)).toEqual({ start: 0n, end: 99n });
    expect(parseByteRangeHeader("bytes=500-", 1000n)).toEqual({ start: 500n, end: 999n });
    expect(parseByteRangeHeader("bytes=-100", 1000n)).toEqual({ start: 900n, end: 999n });
    expect(parseByteRangeHeader("bytes=950-5000", 1000n)).toEqual({ start: 950n, end: 999n });
    expect(parseByteRangeHeader("bytes=-2000", 1000n)).toEqual({ start: 0n, end: 999n });

    for (const bad of [
      "bytes=1000-1005",
      "bytes=500-400",
      "bytes=-0",
      "items=0-10",
      "bytes=0-1,2-3",
    ]) {
      expect(() => parseByteRangeHeader(bad, 1000n)).toThrowError(S3ProtocolError);
    }
    expect(() => parseByteRangeHeader("bytes=0-0", 0n)).toThrowError(S3ProtocolError);
  });

  it("evaluates HTTP If-Range and read conditional headers per RFC 9110", () => {
    const lastModified = new Date("2026-12-13T10:00:00.000Z");
    const etag = "9b2cf535f27731c974343645a3985328-3";

    expect(evaluateIfRangeHeader(`"${etag}"`, etag, lastModified)).toBe(true);
    expect(evaluateIfRangeHeader(`"other-etag"`, etag, lastModified)).toBe(false);
    expect(evaluateIfRangeHeader(`W/"${etag}"`, etag, lastModified)).toBe(false);
    expect(evaluateIfRangeHeader("Sun, 13 Dec 2026 10:00:00 GMT", etag, lastModified)).toBe(true);
    expect(evaluateIfRangeHeader("Sun, 13 Dec 2026 10:05:00 GMT", etag, lastModified)).toBe(true);
    expect(evaluateIfRangeHeader("Sun, 13 Dec 2026 09:59:59 GMT", etag, lastModified)).toBe(false);
    expect(evaluateIfRangeHeader("not-an-etag-or-date", etag, lastModified)).toBe(false);

    expect(evaluateReadPreconditions({ ifMatch: `"${etag}"`, etag, lastModified })).toBe("proceed");
    expect(evaluateReadPreconditions({ ifMatch: '"wrong"', etag, lastModified })).toBe(
      "precondition_failed",
    );
    expect(
      evaluateReadPreconditions({
        ifUnmodifiedSince: "Sun, 13 Dec 2026 09:59:00 GMT",
        etag,
        lastModified,
      }),
    ).toBe("precondition_failed");
    expect(evaluateReadPreconditions({ ifNoneMatch: `"${etag}"`, etag, lastModified })).toBe(
      "not_modified",
    );
    expect(
      evaluateReadPreconditions({
        ifModifiedSince: "Sun, 13 Dec 2026 10:00:00 GMT",
        etag,
        lastModified,
      }),
    ).toBe("not_modified");
  });
});
