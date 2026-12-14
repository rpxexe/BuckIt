import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { S3ProtocolError, writeS3ErrorResponse } from "./errors.js";
import {
  computeCompositeSha256,
  computeMultipartEtag,
  escapeXml,
  parseCompleteMultipartUploadXml,
  parseCreateBucketConfigurationXml,
  serializeCompleteMultipartUploadResultXml,
  serializeCopyObjectResultXml,
  serializeDeleteResultXml,
  serializeInitiateMultipartUploadResultXml,
  serializeListAllMyBucketsXml,
  serializeListBucketV1Xml,
  serializeListBucketV2Xml,
  serializeListPartsResultXml,
  serializeLocationConstraintXml,
  serializeS3ErrorXml,
} from "./xml.js";

function createMockResponse() {
  const headers = new Map<string, string>();
  let endedBody = "";
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string) {
      headers.set(name.toLowerCase(), value);
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        endedBody += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : chunk;
      }
    },
  } as unknown as ServerResponse;

  return {
    res,
    headers,
    getBody: () => endedBody,
  };
}

describe("@buckit/s3-protocol XML serializers and error responses", () => {
  it("escapes XML entities and strips invalid XML 1.0 control characters", () => {
    expect(escapeXml(`a&b<c>"d"'e'\u0000\u0007`)).toBe(
      "a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;",
    );
  });

  it("serializes ListAllMyBucketsResult XML", () => {
    const xml = serializeListAllMyBucketsXml({
      owner: { id: "org-1", displayName: "Acme <Storage>" },
      buckets: [
        { name: "assets", creationDate: new Date("2026-12-13T10:00:00.000Z") },
        { name: "logs", creationDate: new Date("2026-12-13T11:00:00.000Z") },
      ],
    });
    expect(xml).toContain(
      '<ListAllMyBucketsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
    );
    expect(xml).toContain("<DisplayName>Acme &lt;Storage&gt;</DisplayName>");
    expect(xml).toContain("<Name>assets</Name>");
    expect(xml).toContain("<CreationDate>2026-12-13T10:00:00.000Z</CreationDate>");
  });

  it("serializes ListBucketResult v2 and v1 with CommonPrefixes and URL encoding", () => {
    const v2 = serializeListBucketV2Xml({
      bucketName: "acme-assets",
      prefix: "docs/",
      delimiter: "/",
      maxKeys: 100,
      isTruncated: true,
      keyCount: 2,
      continuationToken: "tok-1",
      nextContinuationToken: "tok-2",
      startAfter: "docs/a.txt",
      encodingType: "url",
      contents: [
        {
          key: "docs/hello world.txt",
          lastModified: new Date("2026-12-13T10:00:00.000Z"),
          etag: "abc123",
          sizeBytes: 42n,
        },
      ],
      commonPrefixes: ["docs/sub dir/"],
    });
    expect(v2).toContain("<KeyCount>2</KeyCount>");
    expect(v2).toContain("<EncodingType>url</EncodingType>");
    expect(v2).toContain("<Key>docs%2Fhello%20world.txt</Key>");
    expect(v2).toContain("<Prefix>docs%2Fsub%20dir%2F</Prefix>");
    expect(v2).toContain("<ETag>&quot;abc123&quot;</ETag>");
    expect(v2).toContain("<NextContinuationToken>tok-2</NextContinuationToken>");

    const v1 = serializeListBucketV1Xml({
      bucketName: "acme-assets",
      prefix: "",
      marker: "a",
      nextMarker: "b",
      maxKeys: 10,
      isTruncated: false,
      contents: [
        {
          key: "b.txt",
          lastModified: new Date("2026-12-13T10:00:00.000Z"),
          etag: '"deadbeef"',
          sizeBytes: 5,
          owner: { id: "org-1", displayName: "Acme" },
        },
      ],
      commonPrefixes: [],
    });
    expect(v1).toContain("<Marker>a</Marker>");
    expect(v1).toContain("<NextMarker>b</NextMarker>");
    expect(v1).toContain("<DisplayName>Acme</DisplayName>");
  });

  it("serializes LocationConstraint, DeleteResult, CopyObjectResult, and Multipart XML", () => {
    expect(serializeLocationConstraintXml("us-east-1")).toContain(
      '<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/"/>',
    );
    expect(serializeLocationConstraintXml("eu-central-1")).toContain(
      '<LocationConstraint xmlns="http://s3.amazonaws.com/doc/2006-03-01/">eu-central-1</LocationConstraint>',
    );

    const delXml = serializeDeleteResultXml({
      deleted: [{ key: "a.txt" }],
      errors: [{ key: "b.txt", code: "AccessDenied", message: "Denied" }],
    });
    expect(delXml).toContain("<Key>a.txt</Key>");
    expect(delXml).toContain("<Code>AccessDenied</Code>");

    expect(
      serializeCopyObjectResultXml({
        etag: "1234",
        lastModified: new Date("2026-12-13T10:00:00.000Z"),
      }),
    ).toContain("<ETag>&quot;1234&quot;</ETag>");

    expect(
      serializeInitiateMultipartUploadResultXml({
        bucketName: "b",
        key: "k",
        uploadId: "up-1",
      }),
    ).toContain("<UploadId>up-1</UploadId>");

    expect(
      serializeCompleteMultipartUploadResultXml({
        location: "http://localhost:3002/b/k",
        bucketName: "b",
        key: "k",
        etag: "etag-1",
      }),
    ).toContain("<Location>http://localhost:3002/b/k</Location>");
  });

  it("parses CreateBucketConfiguration XML and rejects malformed XML", () => {
    expect(parseCreateBucketConfigurationXml("")).toEqual({});
    expect(
      parseCreateBucketConfigurationXml(
        '<?xml version="1.0" encoding="UTF-8"?><CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>eu-west-1</LocationConstraint></CreateBucketConfiguration>',
      ),
    ).toEqual({ locationConstraint: "eu-west-1" });

    expect(() => parseCreateBucketConfigurationXml("<Broken><Xml/>")).toThrowError(S3ProtocolError);
  });

  it("writes standard S3 Error XML responses and omits body on HEAD", () => {
    const err = new S3ProtocolError("NoSuchBucket", "The specified bucket does not exist.", {
      bucketName: "missing-bucket",
      resource: "/missing-bucket",
    });

    const getMock = createMockResponse();
    writeS3ErrorResponse(getMock.res, err, { requestId: "req-1", method: "GET" });
    expect(getMock.res.statusCode).toBe(404);
    expect(getMock.headers.get("content-type")).toBe("application/xml; charset=utf-8");
    expect(getMock.headers.get("x-amz-request-id")).toBe("req-1");
    expect(getMock.headers.get("x-amz-id-2")).toBeTruthy();
    expect(getMock.getBody()).toContain("<Code>NoSuchBucket</Code>");
    expect(getMock.getBody()).toContain("<BucketName>missing-bucket</BucketName>");

    const headMock = createMockResponse();
    writeS3ErrorResponse(headMock.res, err, { requestId: "req-2", method: "HEAD" });
    expect(headMock.res.statusCode).toBe(404);
    expect(headMock.getBody()).toBe("");

    const skewXml = serializeS3ErrorXml({
      code: "RequestTimeTooSkewed",
      message: "Skewed",
      requestId: "req-3",
      details: {
        requestTime: "2026-12-13T10:00:00.000Z",
        serverTime: "2026-12-13T11:00:00.000Z",
        maxAllowedSkewMilliseconds: 900000,
      },
    });
    expect(skewXml).toContain("<MaxAllowedSkewMilliseconds>900000</MaxAllowedSkewMilliseconds>");
  });

  it("serializes ListPartsResult XML, parses CompleteMultipartUpload XML, and computes multipart ETag/checksums", () => {
    const listPartsXml = serializeListPartsResultXml({
      bucketName: "b",
      key: "dir/file 1.bin",
      uploadId: "up-1",
      initiator: { id: "org-1", displayName: "Acme" },
      owner: { id: "org-1", displayName: "Acme" },
      partNumberMarker: 1,
      nextPartNumberMarker: 3,
      maxParts: 2,
      isTruncated: true,
      encodingType: "url",
      parts: [
        {
          partNumber: 2,
          lastModified: new Date("2026-12-13T10:00:00.000Z"),
          etag: "0123456789abcdef0123456789abcdef",
          sizeBytes: 5242880n,
        },
        {
          partNumber: 3,
          lastModified: new Date("2026-12-13T10:01:00.000Z"),
          etag: '"fedcba9876543210fedcba9876543210"',
          sizeBytes: 1024n,
        },
      ],
    });
    expect(listPartsXml).toContain("<ListPartsResult");
    expect(listPartsXml).toContain("<Key>dir%2Ffile%201.bin</Key>");
    expect(listPartsXml).toContain("<NextPartNumberMarker>3</NextPartNumberMarker>");
    expect(listPartsXml).toContain("<IsTruncated>true</IsTruncated>");
    expect(listPartsXml).toContain("<Size>5242880</Size>");

    const parsed = parseCompleteMultipartUploadXml(
      `<?xml version="1.0" encoding="UTF-8"?>
      <CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
        <Part><PartNumber>1</PartNumber><ETag>"0123456789abcdef0123456789abcdef"</ETag><ChecksumSHA256>abc</ChecksumSHA256></Part>
        <Part><PartNumber>2</PartNumber><ETag>fedcba9876543210fedcba9876543210</ETag></Part>
      </CompleteMultipartUpload>`,
    );
    expect(parsed).toEqual([
      { partNumber: 1, etag: "0123456789abcdef0123456789abcdef" },
      { partNumber: 2, etag: "fedcba9876543210fedcba9876543210" },
    ]);

    expect(() => parseCompleteMultipartUploadXml("<CompleteMultipartUpload/>")).toThrowError(
      S3ProtocolError,
    );

    const mpEtag = computeMultipartEtag([
      "0123456789abcdef0123456789abcdef",
      "fedcba9876543210fedcba9876543210",
    ]);
    expect(mpEtag).toMatch(/^[0-9a-f]{32}-2$/);

    const compSha = computeCompositeSha256(["11".repeat(32), "22".repeat(32)]);
    expect(compSha).toMatch(/^[0-9a-f]{64}-2$/);
  });
});
