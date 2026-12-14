import type { ServerResponse } from "node:http";
import { serializeS3ErrorXml } from "./xml.js";

export type S3ErrorCode =
  | "AccessDenied"
  | "AuthorizationHeaderMalformed"
  | "BadDigest"
  | "BucketAlreadyExists"
  | "BucketAlreadyOwnedByYou"
  | "BucketNotEmpty"
  | "EntityTooLarge"
  | "EntityTooSmall"
  | "ExpiredToken"
  | "InsufficientStorage"
  | "InternalError"
  | "InvalidAccessKeyId"
  | "InvalidArgument"
  | "InvalidBucketName"
  | "InvalidDigest"
  | "InvalidPart"
  | "InvalidPartOrder"
  | "InvalidRange"
  | "InvalidRequest"
  | "InvalidTag"
  | "MalformedPolicy"
  | "MalformedXML"
  | "MethodNotAllowed"
  | "NoSuchBucket"
  | "NoSuchBucketPolicy"
  | "NoSuchCORSConfiguration"
  | "NoSuchKey"
  | "NoSuchLifecycleConfiguration"
  | "NoSuchUpload"
  | "NoSuchVersion"
  | "NotImplemented"
  | "PreconditionFailed"
  | "QuotaExceeded"
  | "RequestTimeTooSkewed"
  | "ServiceUnavailable"
  | "SignatureDoesNotMatch"
  | "SlowDown"
  | "XAmzContentSHA256Mismatch";

export const S3_ERROR_HTTP_STATUS: Readonly<Record<S3ErrorCode, number>> = {
  AccessDenied: 403,
  AuthorizationHeaderMalformed: 400,
  BadDigest: 400,
  BucketAlreadyExists: 409,
  BucketAlreadyOwnedByYou: 409,
  BucketNotEmpty: 409,
  EntityTooLarge: 400,
  EntityTooSmall: 400,
  ExpiredToken: 403,
  InsufficientStorage: 507,
  InternalError: 500,
  InvalidAccessKeyId: 403,
  InvalidArgument: 400,
  InvalidBucketName: 400,
  InvalidDigest: 400,
  InvalidPart: 400,
  InvalidPartOrder: 400,
  InvalidRange: 416,
  InvalidRequest: 400,
  InvalidTag: 400,
  MalformedPolicy: 400,
  MalformedXML: 400,
  MethodNotAllowed: 405,
  NoSuchBucket: 404,
  NoSuchBucketPolicy: 404,
  NoSuchCORSConfiguration: 404,
  NoSuchKey: 404,
  NoSuchLifecycleConfiguration: 404,
  NoSuchUpload: 404,
  NoSuchVersion: 404,
  NotImplemented: 501,
  PreconditionFailed: 412,
  QuotaExceeded: 403,
  RequestTimeTooSkewed: 403,
  ServiceUnavailable: 503,
  SignatureDoesNotMatch: 403,
  SlowDown: 503,
  XAmzContentSHA256Mismatch: 400,
};

export interface S3ErrorDetails {
  bucketName?: string | undefined;
  key?: string | undefined;
  region?: string | undefined;
  requestTime?: string | undefined;
  serverTime?: string | undefined;
  maxAllowedSkewMilliseconds?: number | undefined;
  accessKeyId?: string | undefined;
  stringToSign?: string | undefined;
  canonicalRequest?: string | undefined;
  contentRange?: string | undefined;
}

export class S3ProtocolError extends Error {
  readonly code: S3ErrorCode;
  readonly httpStatus: number;
  readonly resource?: string | undefined;
  readonly details?: S3ErrorDetails | undefined;

  constructor(
    code: S3ErrorCode,
    message: string,
    options?: S3ErrorDetails & {
      httpStatus?: number | undefined;
      resource?: string | undefined;
      details?: S3ErrorDetails | undefined;
    },
  ) {
    super(message);
    this.name = "S3ProtocolError";
    this.code = code;
    this.httpStatus = options?.httpStatus ?? S3_ERROR_HTTP_STATUS[code];
    this.resource = options?.resource;
    const mergedDetails: S3ErrorDetails = {
      ...(options?.details ?? {}),
      ...(options?.bucketName !== undefined ? { bucketName: options.bucketName } : {}),
      ...(options?.key !== undefined ? { key: options.key } : {}),
      ...(options?.region !== undefined ? { region: options.region } : {}),
      ...(options?.requestTime !== undefined ? { requestTime: options.requestTime } : {}),
      ...(options?.serverTime !== undefined ? { serverTime: options.serverTime } : {}),
      ...(options?.maxAllowedSkewMilliseconds !== undefined
        ? { maxAllowedSkewMilliseconds: options.maxAllowedSkewMilliseconds }
        : {}),
      ...(options?.accessKeyId !== undefined ? { accessKeyId: options.accessKeyId } : {}),
      ...(options?.stringToSign !== undefined ? { stringToSign: options.stringToSign } : {}),
      ...(options?.canonicalRequest !== undefined
        ? { canonicalRequest: options.canonicalRequest }
        : {}),
      ...(options?.contentRange !== undefined ? { contentRange: options.contentRange } : {}),
    };
    this.details = Object.keys(mergedDetails).length > 0 ? mergedDetails : undefined;
  }
}

export function createS3HostId(requestId: string): string {
  return Buffer.from(`buckit:${requestId}`, "utf8").toString("base64");
}

export function applyS3ResponseHeaders(
  res: ServerResponse,
  requestId: string,
  extraHeaders?: Record<string, string>,
): void {
  res.setHeader("x-amz-request-id", requestId);
  res.setHeader("x-amz-id-2", createS3HostId(requestId));
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      res.setHeader(name, value);
    }
  }
}

export function writeS3XmlResponse(
  res: ServerResponse,
  statusCode: number,
  xml: string,
  options: {
    requestId: string;
    method?: string | undefined;
    extraHeaders?: Record<string, string> | undefined;
  },
): void {
  res.statusCode = statusCode;
  applyS3ResponseHeaders(res, options.requestId, options.extraHeaders);
  res.setHeader("content-type", "application/xml; charset=utf-8");
  const bodyBuffer = Buffer.from(xml, "utf8");
  res.setHeader("content-length", String(bodyBuffer.byteLength));
  if (options.method?.toUpperCase() === "HEAD") {
    res.end();
    return;
  }
  res.end(bodyBuffer);
}

export function writeS3ErrorResponse(
  res: ServerResponse,
  error: S3ProtocolError,
  options: {
    requestId: string;
    resource?: string | undefined;
    method?: string | undefined;
  },
): void {
  const xml = serializeS3ErrorXml({
    code: error.code,
    message: error.message,
    resource: error.resource ?? options.resource,
    requestId: options.requestId,
    hostId: createS3HostId(options.requestId),
    details: error.details,
  });

  writeS3XmlResponse(res, error.httpStatus, xml, {
    requestId: options.requestId,
    method: options.method,
    ...(error.details?.contentRange !== undefined
      ? { extraHeaders: { "content-range": error.details.contentRange } }
      : {}),
  });
}
