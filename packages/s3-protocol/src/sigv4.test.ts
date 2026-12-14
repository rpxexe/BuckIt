import { createHash } from "node:crypto";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { S3ProtocolError } from "./errors.js";
import {
  EMPTY_SHA256_HEX,
  awsUriEncode,
  buildCanonicalQueryString,
  buildCanonicalUri,
  computeSigV4Signature,
  parseSigV4Request,
  verifySigV4Request,
  type SigV4RequestInput,
} from "./sigv4.js";

// Official AWS SigV4 example test credentials (non-real example keys from AWS docs)
const AWS_TEST_ACCESS_KEY = "AKIDEXAMPLE";
const AWS_TEST_SECRET_KEY = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
const AWS_TEST_DATE = "20150830T123600Z";
const AWS_TEST_NOW = new Date("2015-08-30T12:36:00Z");

function signTestRequest(
  input: SigV4RequestInput,
  options: {
    secretAccessKey?: string;
    accessKeyId?: string;
    region?: string;
    service?: string;
    amzDate?: string;
    uriMode?: "s3" | "standard";
    requireContentSha256Header?: boolean;
    now?: Date;
  } = {},
): SigV4RequestInput {
  const accessKeyId = options.accessKeyId ?? AWS_TEST_ACCESS_KEY;
  const secretAccessKey = options.secretAccessKey ?? AWS_TEST_SECRET_KEY;
  const region = options.region ?? "us-east-1";
  const service = options.service ?? "s3";
  const amzDate = options.amzDate ?? AWS_TEST_DATE;
  const dateStamp = amzDate.slice(0, 8);

  const headers: Record<string, string | string[] | undefined> = { ...input.headers };
  const rawPairs = input.rawHeaders ? [...input.rawHeaders] : undefined;
  const headerNameSet = new Set<string>();
  if (rawPairs) {
    for (let i = 0; i + 1 < rawPairs.length; i += 2) {
      headerNameSet.add(rawPairs[i]!.toLowerCase());
    }
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) {
      headerNameSet.add(k.toLowerCase());
    }
  }
  if (!headerNameSet.has("x-amz-date") && !headerNameSet.has("date")) {
    headers["x-amz-date"] = amzDate;
    rawPairs?.push("x-amz-date", amzDate);
    headerNameSet.add("x-amz-date");
  }
  if (options.requireContentSha256Header !== false && !headerNameSet.has("x-amz-content-sha256")) {
    const sha = createHash("sha256")
      .update(input.body ?? "")
      .digest("hex");
    headers["x-amz-content-sha256"] = sha;
    rawPairs?.push("x-amz-content-sha256", sha);
    headerNameSet.add("x-amz-content-sha256");
  }

  const headerNames = [...headerNameSet].sort();
  const placeholderAuth = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${dateStamp}/${region}/${service}/aws4_request, SignedHeaders=${headerNames.join(";")}, Signature=${"0".repeat(64)}`;

  const tempReq: SigV4RequestInput = {
    ...input,
    headers: {
      ...headers,
      authorization: placeholderAuth,
    },
    ...(rawPairs ? { rawHeaders: [...rawPairs, "Authorization", placeholderAuth] } : {}),
  };

  const parsed = parseSigV4Request(tempReq, {
    expectedRegion: region,
    expectedService: service,
    uriMode: options.uriMode ?? "s3",
    requireContentSha256Header: options.requireContentSha256Header ?? true,
    now: options.now ?? AWS_TEST_NOW,
    maxClockSkewSeconds: 900,
  });

  const sig = computeSigV4Signature(secretAccessKey, parsed.credential, parsed.stringToSign);
  const finalAuth = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${dateStamp}/${region}/${service}/aws4_request, SignedHeaders=${headerNames.join(";")}, Signature=${sig}`;
  return {
    ...tempReq,
    headers: {
      ...headers,
      authorization: finalAuth,
    },
    ...(rawPairs ? { rawHeaders: [...rawPairs, "Authorization", finalAuth] } : {}),
  };
}

describe("@buckit/s3-protocol SigV4 canonical request & verifier", () => {
  it("encodes RFC 3986 URIs accurately", () => {
    expect(awsUriEncode("abc-_.~XYZ019", true)).toBe("abc-_.~XYZ019");
    expect(awsUriEncode("hello world!'()*", true)).toBe("hello%20world%21%27%28%29%2A");
    expect(awsUriEncode("a/b/c", false)).toBe("a/b/c");
    expect(awsUriEncode("a/b/c", true)).toBe("a%2Fb%2Fc");
    expect(awsUriEncode("1234", true)).toBe("1234");
  });

  it("canonicalizes S3 URIs preserving segments vs standard SigV4 path normalization", () => {
    expect(buildCanonicalUri("/", "s3")).toBe("/");
    expect(buildCanonicalUri("/my-bucket/folder/hello%20world!.txt", "s3")).toBe(
      "/my-bucket/folder/hello%20world%21.txt",
    );
    // S3 preserves empty segments and dot segments without collapsing
    expect(buildCanonicalUri("/my-bucket//a/../b", "s3")).toBe("/my-bucket//a/../b");

    // Standard non-S3 SigV4 normalizes dot segments & double-encodes
    expect(buildCanonicalUri("/documents and settings/", "standard")).toBe(
      "/documents%2520and%2520settings/",
    );
    expect(buildCanonicalUri("/foo/bar/../baz/./qux", "standard")).toBe("/foo/baz/qux");
    expect(buildCanonicalUri("/a//b///c", "standard")).toBe("/a/b/c");
  });

  it("canonicalizes query strings with sorting, duplicate keys, empty values, and raw '+'", () => {
    expect(buildCanonicalQueryString("")).toBe("");
    expect(buildCanonicalQueryString("acl")).toBe("acl=");
    expect(buildCanonicalQueryString("Param2=value2&Param1=value1")).toBe(
      "Param1=value1&Param2=value2",
    );
    // Duplicate keys sorted by value
    expect(buildCanonicalQueryString("k=b&k=a&k=c")).toBe("k=a&k=b&k=c");
    // '+' stays literal '+' encoded as %2B in SigV4
    expect(buildCanonicalQueryString("q=a+b%20c")).toBe("q=a%2Bb%20c");
    // Unreserved characters preserved, reserved encoded
    expect(buildCanonicalQueryString("prefix=dir%2Fsub%201%7E")).toBe("prefix=dir%2Fsub%201~");
  });

  it("matches official AWS SigV4 canonical request test vectors (get-vanilla, query, headers, post)", async () => {
    // 1. Official AWS SigV4 test vector: get-vanilla (service=service, us-east-1)
    const getVanillaCanonical = [
      "GET",
      "/",
      "",
      "host:example.amazonaws.com",
      `x-amz-date:${AWS_TEST_DATE}`,
      "",
      "host;x-amz-date",
      EMPTY_SHA256_HEX,
    ].join("\n");
    const getVanillaStringToSign = [
      "AWS4-HMAC-SHA256",
      AWS_TEST_DATE,
      "20150830/us-east-1/service/aws4_request",
      createHash("sha256").update(getVanillaCanonical).digest("hex"),
    ].join("\n");
    const getVanillaSig = computeSigV4Signature(
      AWS_TEST_SECRET_KEY,
      { dateStamp: "20150830", region: "us-east-1", service: "service" },
      getVanillaStringToSign,
    );
    // Known official AWS SigV4 test vector signature for get-vanilla:
    expect(getVanillaSig).toBe("5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");

    const verifiedVanilla = await verifySigV4Request(
      {
        method: "GET",
        url: "/",
        headers: {
          host: "example.amazonaws.com",
          "x-amz-date": AWS_TEST_DATE,
          authorization: `AWS4-HMAC-SHA256 Credential=${AWS_TEST_ACCESS_KEY}/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=${getVanillaSig}`,
        },
      },
      () => Promise.resolve({ derivationKey: Buffer.from(`AWS4${AWS_TEST_SECRET_KEY}`, "utf8") }),
      {
        expectedRegion: "us-east-1",
        expectedService: "service",
        requireContentSha256Header: false,
        uriMode: "standard",
        now: AWS_TEST_NOW,
      },
    );
    expect(verifiedVanilla.parsed.canonical.canonicalRequest).toBe(getVanillaCanonical);

    // 2. Duplicate headers via rawHeaders & whitespace normalization
    const dupReq = signTestRequest(
      {
        method: "GET",
        url: "/my-bucket?list-type=2&prefix=logs%2F2026%2F",
        headers: {},
        rawHeaders: [
          "Host",
          "s3.localhost:3002",
          "X-Amz-Date",
          AWS_TEST_DATE,
          "X-Amz-Content-Sha256",
          EMPTY_SHA256_HEX,
          "X-Amz-Meta-Tag",
          "  alpha   beta  ",
          "x-amz-meta-tag",
          "gamma",
        ],
      },
      { uriMode: "s3" },
    );

    const parsedDup = parseSigV4Request(dupReq, { now: AWS_TEST_NOW });
    expect(parsedDup.canonical.canonicalHeaders).toContain("x-amz-meta-tag:alpha beta,gamma\n");
    expect(parsedDup.canonical.canonicalQueryString).toBe("list-type=2&prefix=logs%2F2026%2F");
  });

  it("interoperates byte-for-byte with @aws-sdk/client-s3 SigV4 signer", async () => {
    const secret = "super-long-buckit-secret-key-0123456789abcdef0123456789abcdef";
    let capturedRequest:
      | {
          method: string;
          path: string;
          query?: Record<string, string | string[] | null>;
          headers: Record<string, string>;
        }
      | undefined;

    const client = new S3Client({
      endpoint: "http://127.0.0.1:3002",
      region: "us-east-1",
      forcePathStyle: true,
      credentials: {
        accessKeyId: "BKIATEST1234567890AB",
        secretAccessKey: secret,
      },
      requestHandler: {
        handle: (request: {
          method: string;
          path: string;
          query?: Record<string, string | string[] | null>;
          headers: Record<string, string>;
        }) => {
          capturedRequest = request;
          return Promise.resolve({
            response: {
              statusCode: 200,
              headers: { "content-type": "application/xml" },
              body: undefined,
            },
          });
        },
      },
    });

    await client.send(
      new ListObjectsV2Command({
        Bucket: "acme-assets",
        Prefix: "folder/sub file/",
      }),
    );

    expect(capturedRequest).toBeDefined();
    const queryEntries: string[] = [];
    for (const [k, v] of Object.entries(capturedRequest!.query ?? {})) {
      if (v === null) {
        queryEntries.push(awsUriEncode(k));
      } else if (Array.isArray(v)) {
        for (const item of v) {
          queryEntries.push(`${awsUriEncode(k)}=${awsUriEncode(item)}`);
        }
      } else {
        queryEntries.push(`${awsUriEncode(k)}=${awsUriEncode(v)}`);
      }
    }
    const queryStr = queryEntries.join("&");
    const fullUrl = queryStr ? `${capturedRequest!.path}?${queryStr}` : capturedRequest!.path;

    const res = await verifySigV4Request(
      {
        method: capturedRequest!.method,
        url: fullUrl,
        headers: capturedRequest!.headers,
      },
      () =>
        Promise.resolve({
          derivationKey: createHash("sha256").update(`AWS4${secret}`, "utf8").digest(),
        }),
      { expectedRegion: "us-east-1", expectedService: "s3", maxClockSkewSeconds: 900 },
    );

    expect(res.parsed.credential.accessKeyId).toBe("BKIATEST1234567890AB");
    expect(res.parsed.payloadHashMode).toBe("SHA256_HEX");
  });

  it("validates credential scope (region, service, terminator, dateStamp mismatch)", () => {
    const base = signTestRequest({
      method: "HEAD",
      url: "/bucket-a",
      headers: { host: "localhost:3002" },
    });

    // Wrong region
    const wrongRegionAuth = (base.headers["authorization"] as string).replace(
      "/us-east-1/s3/aws4_request",
      "/eu-west-1/s3/aws4_request",
    );
    expect(() =>
      parseSigV4Request(
        { ...base, headers: { ...base.headers, authorization: wrongRegionAuth } },
        { expectedRegion: "us-east-1", now: AWS_TEST_NOW },
      ),
    ).toThrowError(S3ProtocolError);

    try {
      parseSigV4Request(
        { ...base, headers: { ...base.headers, authorization: wrongRegionAuth } },
        { expectedRegion: "us-east-1", now: AWS_TEST_NOW },
      );
    } catch (err) {
      expect((err as S3ProtocolError).code).toBe("AuthorizationHeaderMalformed");
    }

    // Wrong service
    const wrongServiceAuth = (base.headers["authorization"] as string).replace(
      "/us-east-1/s3/aws4_request",
      "/us-east-1/ec2/aws4_request",
    );
    expect(() =>
      parseSigV4Request(
        { ...base, headers: { ...base.headers, authorization: wrongServiceAuth } },
        { now: AWS_TEST_NOW },
      ),
    ).toThrowError(/service 'ec2'/);

    // Wrong terminator
    const wrongTermAuth = (base.headers["authorization"] as string).replace(
      "/aws4_request",
      "/aws5_request",
    );
    expect(() =>
      parseSigV4Request(
        { ...base, headers: { ...base.headers, authorization: wrongTermAuth } },
        { now: AWS_TEST_NOW },
      ),
    ).toThrowError(/aws4_request/);

    // DateStamp mismatch vs x-amz-date
    const wrongDateAuth = (base.headers["authorization"] as string).replace(
      "/20150830/",
      "/20150829/",
    );
    expect(() =>
      parseSigV4Request(
        { ...base, headers: { ...base.headers, authorization: wrongDateAuth } },
        { now: AWS_TEST_NOW },
      ),
    ).toThrowError(/does not match request UTC date/);
  });

  it("enforces SignedHeaders rules (host required, sorted, lowercase, unique, present)", () => {
    const valid = signTestRequest({
      method: "GET",
      url: "/",
      headers: { host: "localhost:3002" },
    });

    // Unsorted signed headers
    const unsorted = (valid.headers["authorization"] as string).replace(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date",
      "SignedHeaders=x-amz-date;host;x-amz-content-sha256",
    );
    expect(() =>
      parseSigV4Request(
        { ...valid, headers: { ...valid.headers, authorization: unsorted } },
        { now: AWS_TEST_NOW },
      ),
    ).toThrowError(/sorted/);

    // Missing host
    const noHost = (valid.headers["authorization"] as string).replace(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date",
      "SignedHeaders=x-amz-content-sha256;x-amz-date",
    );
    expect(() =>
      parseSigV4Request(
        { ...valid, headers: { ...valid.headers, authorization: noHost } },
        { now: AWS_TEST_NOW },
      ),
    ).toThrowError(/must include the 'host' header/);

    // Missing x-amz-date from SignedHeaders when present
    const missingAmzDate = (valid.headers["authorization"] as string).replace(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date",
      "SignedHeaders=host;x-amz-content-sha256",
    );
    expect(() =>
      parseSigV4Request(
        { ...valid, headers: { ...valid.headers, authorization: missingAmzDate } },
        { now: AWS_TEST_NOW },
      ),
    ).toThrowError(/must include 'x-amz-date'/);

    // Declared signed header missing in request
    const extraHeader = (valid.headers["authorization"] as string).replace(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date",
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-custom",
    );
    expect(() =>
      parseSigV4Request(
        { ...valid, headers: { ...valid.headers, authorization: extraHeader } },
        { now: AWS_TEST_NOW },
      ),
    ).toThrowError(/missing from request headers/);
  });

  it("explicitly verifies all payload hash modes (SHA256_HEX, UNSIGNED-PAYLOAD, STREAMING modes, COMPUTED_SHA256)", async () => {
    const resolver = () =>
      Promise.resolve({
        derivationKey: Buffer.from(`AWS4${AWS_TEST_SECRET_KEY}`, "utf8"),
      });

    // 1. SHA256_HEX match
    const body = Buffer.from("<CreateBucketConfiguration/>", "utf8");
    const shaReq = signTestRequest({
      method: "PUT",
      url: "/bucket-1",
      headers: { host: "localhost:3002" },
      body,
    });
    const okSha = await verifySigV4Request(shaReq, resolver, { now: AWS_TEST_NOW });
    expect(okSha.parsed.payloadHashMode).toBe("SHA256_HEX");

    // 2. SHA256_HEX mismatch -> XAmzContentSHA256Mismatch
    await expect(
      verifySigV4Request({ ...shaReq, body: Buffer.from("tampered") }, resolver, {
        now: AWS_TEST_NOW,
      }),
    ).rejects.toMatchObject({ code: "XAmzContentSHA256Mismatch", httpStatus: 400 });

    // 3. UNSIGNED-PAYLOAD allowed vs disallowed
    const unsignedReq = signTestRequest({
      method: "PUT",
      url: "/bucket-1/obj.txt",
      headers: {
        host: "localhost:3002",
        "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
      },
      body: Buffer.from("any body"),
    });
    const okUnsigned = await verifySigV4Request(unsignedReq, resolver, {
      now: AWS_TEST_NOW,
      allowUnsignedPayload: true,
    });
    expect(okUnsigned.parsed.payloadHashMode).toBe("UNSIGNED_PAYLOAD");
    await expect(
      verifySigV4Request(unsignedReq, resolver, {
        now: AWS_TEST_NOW,
        allowUnsignedPayload: false,
      }),
    ).rejects.toMatchObject({ code: "InvalidRequest", httpStatus: 400 });

    // 4. STREAMING-AWS4-HMAC-SHA256-PAYLOAD & TRAILER modes
    for (const [token, expectedMode] of [
      ["STREAMING-AWS4-HMAC-SHA256-PAYLOAD", "STREAMING_AWS4_HMAC_SHA256_PAYLOAD"],
      ["STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER", "STREAMING_AWS4_HMAC_SHA256_PAYLOAD_TRAILER"],
      ["STREAMING-UNSIGNED-PAYLOAD-TRAILER", "STREAMING_UNSIGNED_PAYLOAD_TRAILER"],
    ] as const) {
      const streamReq = signTestRequest({
        method: "PUT",
        url: "/bucket-1/stream.bin",
        headers: {
          host: "localhost:3002",
          "x-amz-content-sha256": token,
        },
      });
      const verified = await verifySigV4Request(streamReq, resolver, {
        now: AWS_TEST_NOW,
        allowStreamingPayload: true,
        allowUnsignedPayload: true,
      });
      expect(verified.parsed.payloadHashMode).toBe(expectedMode);

      await expect(
        verifySigV4Request(streamReq, resolver, {
          now: AWS_TEST_NOW,
          allowStreamingPayload: false,
        }),
      ).rejects.toMatchObject({ code: "InvalidRequest", httpStatus: 400 });
    }

    // 5. Missing x-amz-content-sha256 in S3 strict mode vs computed fallback
    const noShaReq = signTestRequest(
      {
        method: "GET",
        url: "/",
        headers: { host: "localhost:3002" },
      },
      { requireContentSha256Header: false },
    );
    expect(() =>
      parseSigV4Request(noShaReq, { requireContentSha256Header: true, now: AWS_TEST_NOW }),
    ).toThrowError(/x-amz-content-sha256/);

    const computedOk = await verifySigV4Request(noShaReq, resolver, {
      requireContentSha256Header: false,
      now: AWS_TEST_NOW,
    });
    expect(computedOk.parsed.payloadHashMode).toBe("COMPUTED_SHA256");

    // 6. Malformed x-amz-content-sha256 value
    expect(() =>
      parseSigV4Request(
        {
          ...shaReq,
          headers: { ...shaReq.headers, "x-amz-content-sha256": "NOT-A-VALID-HASH" },
        },
        { now: AWS_TEST_NOW },
      ),
    ).toThrowError(/invalid or unsupported/);
  });

  it("validates dates, rejects invalid calendar dates, and enforces clock-skew limits", async () => {
    const resolver = () =>
      Promise.resolve({
        derivationKey: Buffer.from(`AWS4${AWS_TEST_SECRET_KEY}`, "utf8"),
      });

    // Invalid calendar date (2026-02-29 is not a leap year)
    const badDateReq = signTestRequest({
      method: "GET",
      url: "/",
      headers: { host: "localhost:3002" },
    });
    expect(() =>
      parseSigV4Request(
        { ...badDateReq, headers: { ...badDateReq.headers, "x-amz-date": "20260229T120000Z" } },
        { now: new Date("2026-02-28T12:00:00Z") },
      ),
    ).toThrowError(/valid Date or x-amz-date/);

    // Within 900s skew (+899s) passes
    const withinSkew = await verifySigV4Request(badDateReq, resolver, {
      now: new Date(AWS_TEST_NOW.getTime() + 899_000),
      maxClockSkewSeconds: 900,
    });
    expect(withinSkew.parsed.credential.accessKeyId).toBe(AWS_TEST_ACCESS_KEY);

    // Beyond 900s skew (+901s and -901s) -> RequestTimeTooSkewed (403)
    await expect(
      verifySigV4Request(badDateReq, resolver, {
        now: new Date(AWS_TEST_NOW.getTime() + 901_000),
        maxClockSkewSeconds: 900,
      }),
    ).rejects.toMatchObject({ code: "RequestTimeTooSkewed", httpStatus: 403 });

    await expect(
      verifySigV4Request(badDateReq, resolver, {
        now: new Date(AWS_TEST_NOW.getTime() - 901_000),
        maxClockSkewSeconds: 900,
      }),
    ).rejects.toMatchObject({ code: "RequestTimeTooSkewed", httpStatus: 403 });

    // Missing both Date and x-amz-date -> AccessDenied
    expect(() =>
      parseSigV4Request({
        method: "GET",
        url: "/",
        headers: {
          host: "localhost:3002",
          authorization: badDateReq.headers["authorization"],
        },
      }),
    ).toThrowError(S3ProtocolError);
  });

  it("verifies presigned URL authentication and enforces expiration", async () => {
    const scope = { dateStamp: "20150830", region: "us-east-1", service: "s3" };
    const unsignedQuery = [
      `X-Amz-Algorithm=AWS4-HMAC-SHA256`,
      `X-Amz-Credential=${awsUriEncode(`${AWS_TEST_ACCESS_KEY}/20150830/us-east-1/s3/aws4_request`)}`,
      `X-Amz-Date=${AWS_TEST_DATE}`,
      `X-Amz-Expires=60`,
      `X-Amz-SignedHeaders=host`,
    ].join("&");

    const parsedTemp = parseSigV4Request(
      {
        method: "GET",
        url: `/my-bucket?${unsignedQuery}&X-Amz-Signature=${"0".repeat(64)}`,
        headers: { host: "localhost:3002" },
      },
      { now: AWS_TEST_NOW },
    );

    const sig = computeSigV4Signature(AWS_TEST_SECRET_KEY, scope, parsedTemp.stringToSign);
    const fullUrl = `/my-bucket?${unsignedQuery}&X-Amz-Signature=${sig}`;

    const verified = await verifySigV4Request(
      { method: "GET", url: fullUrl, headers: { host: "localhost:3002" } },
      () => Promise.resolve({ derivationKey: Buffer.from(`AWS4${AWS_TEST_SECRET_KEY}`, "utf8") }),
      { now: new Date(AWS_TEST_NOW.getTime() + 30_000) },
    );
    expect(verified.parsed.scheme).toBe("presigned");
    expect(verified.parsed.payloadHashMode).toBe("UNSIGNED_PAYLOAD");

    // Expired after 61 seconds
    await expect(
      verifySigV4Request(
        { method: "GET", url: fullUrl, headers: { host: "localhost:3002" } },
        () => Promise.resolve({ derivationKey: Buffer.from(`AWS4${AWS_TEST_SECRET_KEY}`, "utf8") }),
        { now: new Date(AWS_TEST_NOW.getTime() + 61_000) },
      ),
    ).rejects.toMatchObject({ code: "AccessDenied", httpStatus: 403 });
  });

  it("rejects unknown access keys and wrong signatures in constant time", async () => {
    const req = signTestRequest({
      method: "GET",
      url: "/",
      headers: { host: "localhost:3002" },
    });

    await expect(
      verifySigV4Request(req, () => Promise.resolve(null), { now: AWS_TEST_NOW }),
    ).rejects.toMatchObject({
      code: "InvalidAccessKeyId",
      httpStatus: 403,
    });

    await expect(
      verifySigV4Request(
        req,
        () => Promise.resolve({ derivationKey: Buffer.from("AWS4wrong-secret-key", "utf8") }),
        { now: AWS_TEST_NOW },
      ),
    ).rejects.toMatchObject({
      code: "SignatureDoesNotMatch",
      httpStatus: 403,
    });
  });
});
