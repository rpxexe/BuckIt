import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCorsResponseHeaders,
  evaluateBucketPolicy,
  evaluateCorsRequest,
  getS3CompatibilityMatrix,
  parseAndValidateBucketPolicyJson,
  parseCorsConfigurationXml,
  parseLifecycleConfigurationXml,
  parsePathStyleS3Request,
  parseTaggingHeader,
  parseTaggingXml,
  parseVersioningConfigurationXml,
  serializeCorsConfigurationXml,
  serializeLifecycleConfigurationXml,
  serializeListVersionsResultXml,
  serializeTaggingXml,
  serializeVersioningConfigurationXml,
} from "./index.js";

describe("Phase 12 S3 protocol extensions", () => {
  it("parses, serializes, and evaluates bucket CORS configuration and preflights", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<CORSConfiguration>
  <CORSRule>
    <ID>web-app</ID>
    <AllowedOrigin>https://*.buckit.test</AllowedOrigin>
    <AllowedMethod>GET</AllowedMethod>
    <AllowedMethod>PUT</AllowedMethod>
    <AllowedHeader>content-type</AllowedHeader>
    <AllowedHeader>x-amz-*</AllowedHeader>
    <ExposeHeader>ETag</ExposeHeader>
    <ExposeHeader>x-amz-version-id</ExposeHeader>
    <MaxAgeSeconds>3600</MaxAgeSeconds>
  </CORSRule>
</CORSConfiguration>`;

    const rules = parseCorsConfigurationXml(xml);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      id: "web-app",
      allowedOrigins: ["https://*.buckit.test"],
      allowedMethods: ["GET", "PUT"],
      maxAgeSeconds: 3600,
    });

    const roundTripped = parseCorsConfigurationXml(serializeCorsConfigurationXml(rules));
    expect(roundTripped).toEqual(rules);

    const okEval = evaluateCorsRequest(rules, {
      origin: "https://console.buckit.test",
      method: "PUT",
      requestHeaders: "Content-Type, x-amz-meta-foo",
    });
    expect(okEval.allowed).toBe(true);
    expect(buildCorsResponseHeaders(okEval, true)).toMatchObject({
      "access-control-allow-origin": "https://console.buckit.test",
      "access-control-allow-methods": "GET, PUT",
      "access-control-allow-headers": "content-type, x-amz-meta-foo",
      "access-control-expose-headers": "ETag, x-amz-version-id",
      "access-control-max-age": "3600",
    });

    const badOrigin = evaluateCorsRequest(rules, {
      origin: "https://evil.example.com",
      method: "GET",
    });
    expect(badOrigin.allowed).toBe(false);
  });

  it("validates and evaluates IAM bucket policies including Deny, CIDR IP, and presigned conditions", () => {
    const policy = parseAndValidateBucketPolicyJson(
      JSON.stringify({
        Version: "2012-10-17",
        Statement: [
          {
            Sid: "DenyPresignedPut",
            Effect: "Deny",
            Principal: "*",
            Action: "s3:PutObject",
            Resource: "arn:aws:s3:::my-bucket/locked/*",
            Condition: {
              StringEquals: {
                "buckit:AuthScheme": "presigned",
              },
            },
          },
          {
            Sid: "DenyOutsideOfficeIp",
            Effect: "Deny",
            Principal: "*",
            Action: "s3:DeleteObject",
            Resource: "arn:aws:s3:::my-bucket/*",
            Condition: {
              NotIpAddress: {
                "aws:SourceIp": "10.20.0.0/16",
              },
            },
          },
        ],
      }),
    );

    expect(
      evaluateBucketPolicy(policy, {
        organizationId: "org-1",
        accessKeyId: "BKIA1234",
        roleKey: "MEMBER",
        authScheme: "presigned",
        actions: ["s3:PutObject"],
        resources: ["arn:aws:s3:::my-bucket/locked/file.txt"],
      }),
    ).toMatchObject({ allowed: false, explicitDeny: true, deniedBySid: "DenyPresignedPut" });

    expect(
      evaluateBucketPolicy(policy, {
        organizationId: "org-1",
        accessKeyId: "BKIA1234",
        roleKey: "MEMBER",
        authScheme: "header",
        actions: ["s3:PutObject"],
        resources: ["arn:aws:s3:::my-bucket/locked/file.txt"],
      }),
    ).toMatchObject({ allowed: true, explicitDeny: false });

    expect(
      evaluateBucketPolicy(policy, {
        organizationId: "org-1",
        accessKeyId: "BKIA1234",
        roleKey: "MEMBER",
        authScheme: "header",
        actions: ["s3:DeleteObject"],
        resources: ["arn:aws:s3:::my-bucket/a.txt"],
        sourceIp: "192.168.1.5",
      }),
    ).toMatchObject({ allowed: false, explicitDeny: true, deniedBySid: "DenyOutsideOfficeIp" });

    expect(
      evaluateBucketPolicy(policy, {
        organizationId: "org-1",
        accessKeyId: "BKIA1234",
        roleKey: "MEMBER",
        authScheme: "header",
        actions: ["s3:DeleteObject"],
        resources: ["arn:aws:s3:::my-bucket/a.txt"],
        sourceIp: "10.20.5.9",
      }),
    ).toMatchObject({ allowed: true, explicitDeny: false });

    expect(() => parseAndValidateBucketPolicyJson("{bad-json")).toThrowError(/invalid Json/i);
  });

  it("parses and validates object tags XML and x-amz-tagging headers", () => {
    const tags = parseTaggingXml(
      `<Tagging><TagSet><Tag><Key>env</Key><Value>prod</Value></Tag><Tag><Key>team</Key><Value>core</Value></Tag></TagSet></Tagging>`,
    );
    expect(tags).toEqual([
      { key: "env", value: "prod" },
      { key: "team", value: "core" },
    ]);
    expect(parseTaggingXml(serializeTaggingXml(tags))).toEqual(tags);
    expect(parseTaggingHeader("env=prod&team=core+infra")).toEqual({
      env: "prod",
      team: "core infra",
    });

    const tooMany = Array.from({ length: 11 }, (_, i) => `<Tag><Key>k${i}</Key><Value>v</Value></Tag>`).join("");
    expect(() => parseTaggingXml(`<Tagging><TagSet>${tooMany}</TagSet></Tagging>`)).toThrowError(
      /cannot be greater than 10/i,
    );
  });

  it("parses versioning and lifecycle XML and rejects unsupported Transition rules", () => {
    expect(
      parseVersioningConfigurationXml(
        `<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>`,
      ),
    ).toBe("ENABLED");
    expect(serializeVersioningConfigurationXml("DISABLED")).toContain("<VersioningConfiguration");
    expect(serializeVersioningConfigurationXml("SUSPENDED")).toContain("<Status>Suspended</Status>");

    const versionsXml = serializeListVersionsResultXml({
      bucketName: "bkt",
      prefix: "",
      maxKeys: 1000,
      isTruncated: false,
      versions: [
        {
          key: "a.txt",
          versionId: "v2",
          isLatest: true,
          isDeleteMarker: true,
          lastModified: new Date("2026-12-14T00:00:00Z"),
          sizeBytes: 0n,
        },
        {
          key: "a.txt",
          versionId: "v1",
          isLatest: false,
          isDeleteMarker: false,
          lastModified: new Date("2026-12-13T00:00:00Z"),
          etag: "abc",
          sizeBytes: 12n,
        },
      ],
      commonPrefixes: [],
    });
    expect(versionsXml).toContain("<DeleteMarker>");
    expect(versionsXml).toContain("<Version>");

    const lifecycleXml = `<LifecycleConfiguration>
      <Rule>
        <ID>expire-logs</ID>
        <Filter><And><Prefix>logs/</Prefix><Tag><Key>tier</Key><Value>temp</Value></Tag></And></Filter>
        <Status>Enabled</Status>
        <Expiration><Days>30</Days></Expiration>
        <NoncurrentVersionExpiration><NoncurrentDays>7</NoncurrentDays><NewerNoncurrentVersions>2</NewerNoncurrentVersions></NoncurrentVersionExpiration>
        <AbortIncompleteMultipartUpload><DaysAfterInitiation>3</DaysAfterInitiation></AbortIncompleteMultipartUpload>
      </Rule>
    </LifecycleConfiguration>`;
    const rules = parseLifecycleConfigurationXml(lifecycleXml);
    expect(rules[0]).toMatchObject({
      id: "expire-logs",
      status: "Enabled",
      filter: { prefix: "logs/", tags: [{ key: "tier", value: "temp" }] },
      expiration: { days: 30 },
      noncurrentVersionExpiration: { noncurrentDays: 7, newerNoncurrentVersions: 2 },
      abortIncompleteMultipartUpload: { daysAfterInitiation: 3 },
    });
    expect(parseLifecycleConfigurationXml(serializeLifecycleConfigurationXml(rules))).toEqual(rules);

    expect(() =>
      parseLifecycleConfigurationXml(
        `<LifecycleConfiguration><Rule><ID>glacier</ID><Filter/><Status>Enabled</Status><Transition><Days>30</Days><StorageClass>GLACIER</StorageClass></Transition></Rule></LifecycleConfiguration>`,
      ),
    ).toThrowError(/Storage class transitions are not implemented/i);
  });

  it("routes all Phase 12 S3 subresources and OPTIONS preflights", () => {
    expect(parsePathStyleS3Request("OPTIONS", "/my-bucket/file.txt").operation).toBe("CorsPreflight");
    expect(parsePathStyleS3Request("PUT", "/my-bucket?cors").operation).toBe("PutBucketCors");
    expect(parsePathStyleS3Request("GET", "/my-bucket?policy").operation).toBe("GetBucketPolicy");
    expect(parsePathStyleS3Request("PUT", "/my-bucket?versioning").operation).toBe("PutBucketVersioning");
    expect(parsePathStyleS3Request("GET", "/my-bucket?versions").operation).toBe("ListObjectVersions");
    expect(parsePathStyleS3Request("PUT", "/my-bucket?lifecycle").operation).toBe(
      "PutBucketLifecycleConfiguration",
    );
    expect(parsePathStyleS3Request("PUT", "/my-bucket/obj.txt?tagging&versionId=v1")).toMatchObject({
      operation: "PutObjectTagging",
      versionId: "v1",
    });
    expect(
      parsePathStyleS3Request("GET", "/my-bucket/obj.txt?versionId=v1&response-content-type=text/plain"),
    ).toMatchObject({
      operation: "GetObject",
      versionId: "v1",
      responseOverrides: { contentType: "text/plain" },
    });
  });

  it("keeps published docs/s3-compatibility-matrix.json in sync with code and makes no universal S3 claim", () => {
    const matrix = getS3CompatibilityMatrix();
    expect(matrix.universalS3CompatibilityClaimed).toBe(false);
    expect(matrix.addressingModes.virtualHostedStyle).toBe("unsupported");

    for (const op of matrix.operations) {
      expect(["native", "emulated", "unsupported"]).toContain(op.providers.AWS_S3);
      expect(["native", "emulated", "unsupported"]).toContain(op.providers.CLOUDFLARE_R2);
      expect(["native", "emulated", "unsupported"]).toContain(op.providers.MINIO);
      expect(["native", "emulated", "unsupported"]).toContain(op.providers.S3_COMPATIBLE);
      expect(["native", "emulated", "unsupported"]).toContain(op.providers.GOOGLE_DRIVE);
    }

    const publishedPath = path.resolve(process.cwd(), "../../docs/s3-compatibility-matrix.json");
    const published = JSON.parse(readFileSync(publishedPath, "utf8")) as unknown;
    expect(published).toEqual(matrix);
  });
});
