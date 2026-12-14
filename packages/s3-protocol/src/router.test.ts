import { describe, expect, it } from "vitest";
import { S3ProtocolError } from "./errors.js";
import { parsePathStyleS3Request, validateS3BucketName } from "./router.js";

describe("@buckit/s3-protocol path-style router", () => {
  it("classifies bucket and deferred object operations using path-style addressing", () => {
    expect(parsePathStyleS3Request("GET", "/")).toMatchObject({
      operation: "ListBuckets",
      requiredPermission: "bucket:read",
    });

    expect(parsePathStyleS3Request("HEAD", "/my-bucket")).toMatchObject({
      operation: "HeadBucket",
      bucketName: "my-bucket",
      requiredPermission: "bucket:read",
    });

    expect(parsePathStyleS3Request("PUT", "/my-bucket")).toMatchObject({
      operation: "CreateBucket",
      bucketName: "my-bucket",
      requiredPermission: "bucket:create",
    });

    expect(parsePathStyleS3Request("DELETE", "/my-bucket")).toMatchObject({
      operation: "DeleteBucket",
      bucketName: "my-bucket",
      requiredPermission: "bucket:delete",
    });

    expect(parsePathStyleS3Request("GET", "/my-bucket?location")).toMatchObject({
      operation: "GetBucketLocation",
      bucketName: "my-bucket",
    });

    expect(
      parsePathStyleS3Request(
        "GET",
        "/my-bucket?list-type=2&prefix=logs%2F&delimiter=%2F&max-keys=50",
      ),
    ).toMatchObject({
      operation: "ListObjectsV2",
      bucketName: "my-bucket",
      query: {
        prefix: "logs/",
        delimiter: "/",
        maxKeys: 50,
      },
    });

    expect(parsePathStyleS3Request("GET", "/my-bucket?marker=a")).toMatchObject({
      operation: "ListObjects",
      bucketName: "my-bucket",
      query: {
        marker: "a",
        maxKeys: 1000,
      },
    });

    expect(parsePathStyleS3Request("PUT", "/my-bucket/path/to/file.txt")).toMatchObject({
      operation: "PutObject",
      bucketName: "my-bucket",
      key: "path/to/file.txt",
      requiredPermission: "object:write",
    });

    expect(parsePathStyleS3Request("GET", "/my-bucket/file.txt")).toMatchObject({
      operation: "GetObject",
      bucketName: "my-bucket",
      key: "file.txt",
      requiredPermission: "object:read",
    });

    expect(parsePathStyleS3Request("HEAD", "/my-bucket/file.txt")).toMatchObject({
      operation: "HeadObject",
      bucketName: "my-bucket",
      key: "file.txt",
      requiredPermission: "object:read",
    });

    expect(parsePathStyleS3Request("DELETE", "/my-bucket/file.txt")).toMatchObject({
      operation: "DeleteObject",
      bucketName: "my-bucket",
      key: "file.txt",
      requiredPermission: "object:delete",
    });

    expect(parsePathStyleS3Request("POST", "/my-bucket/file.txt?uploads")).toMatchObject({
      operation: "CreateMultipartUpload",
      bucketName: "my-bucket",
      key: "file.txt",
      requiredPermission: "object:write",
    });

    expect(
      parsePathStyleS3Request("PUT", "/my-bucket/file.txt?partNumber=3&uploadId=up-1"),
    ).toMatchObject({
      operation: "UploadPart",
      bucketName: "my-bucket",
      key: "file.txt",
      uploadId: "up-1",
      partNumber: 3,
      requiredPermission: "object:write",
    });

    expect(
      parsePathStyleS3Request(
        "GET",
        "/my-bucket/file.txt?uploadId=up-1&max-parts=25&part-number-marker=2&encoding-type=url",
      ),
    ).toMatchObject({
      operation: "ListParts",
      bucketName: "my-bucket",
      key: "file.txt",
      uploadId: "up-1",
      query: {
        partNumberMarker: 2,
        maxParts: 25,
        encodingType: "url",
      },
      requiredPermission: "object:read",
    });

    expect(parsePathStyleS3Request("POST", "/my-bucket/file.txt?uploadId=up-1")).toMatchObject({
      operation: "CompleteMultipartUpload",
      bucketName: "my-bucket",
      key: "file.txt",
      uploadId: "up-1",
      requiredPermission: "object:write",
    });

    expect(parsePathStyleS3Request("DELETE", "/my-bucket/file.txt?uploadId=up-1")).toMatchObject({
      operation: "AbortMultipartUpload",
      bucketName: "my-bucket",
      key: "file.txt",
      uploadId: "up-1",
      requiredPermission: "object:delete",
    });

    expect(parsePathStyleS3Request("GET", "/my-bucket/file.txt?acl")).toMatchObject({
      operation: "UnsupportedObjectOperation",
      requiredPermission: "object:read",
    });

    expect(() =>
      parsePathStyleS3Request("PUT", "/my-bucket/file.txt?partNumber=10001&uploadId=up-1"),
    ).toThrowError(S3ProtocolError);
    expect(() =>
      parsePathStyleS3Request("PUT", "/my-bucket/file.txt?partNumber=0&uploadId=up-1"),
    ).toThrowError(S3ProtocolError);
    expect(() =>
      parsePathStyleS3Request("GET", "/my-bucket/file.txt?uploadId=up-1&max-parts=-1"),
    ).toThrowError(S3ProtocolError);
    expect(() => parsePathStyleS3Request("PUT", "/my-bucket/file.txt?partNumber=1")).toThrowError(
      S3ProtocolError,
    );
  });

  it("rejects invalid bucket names, invalid query args, and unsupported root methods", () => {
    expect(() => validateS3BucketName("ab")).toThrowError(S3ProtocolError);
    expect(() => validateS3BucketName("Bad_Bucket")).toThrowError(S3ProtocolError);
    expect(() => validateS3BucketName("192.168.1.1")).toThrowError(S3ProtocolError);

    expect(() => parsePathStyleS3Request("POST", "/")).toThrowError(S3ProtocolError);
    expect(() => parsePathStyleS3Request("GET", "/my-bucket?max-keys=abc")).toThrowError(
      S3ProtocolError,
    );
    expect(() => parsePathStyleS3Request("GET", "/my-bucket?encoding-type=base64")).toThrowError(
      S3ProtocolError,
    );
  });
});
