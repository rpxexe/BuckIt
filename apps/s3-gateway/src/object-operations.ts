import { createHash } from "node:crypto";
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough, Readable } from "node:stream";
import type {
  Bucket,
  ObjectSegment,
  ProviderType,
  StorageProviderConnection,
  StorageReservation,
} from "@buckit/db";
import type { S3AccessKeyPrincipal } from "@buckit/identity";
import type { BuckItLogger } from "@buckit/logger";
import {
  PlanQuotaExceededError,
  classifyS3Operation,
  type UsageMeteringService,
} from "@buckit/metering";
import {
  GoogleDriveTransportError,
  ProviderOperationError,
  isS3ProviderType,
  type GoogleDriveDataTransport,
  type ProviderCredentialResolver,
  type S3DataTransport,
} from "@buckit/providers";
import {
  S3ProtocolError,
  applyS3ResponseHeaders,
  createAwsChunkedDecodeTransform,
  encodeS3UrlKey,
  evaluateIfRangeHeader,
  evaluateReadPreconditions,
  parseByteRangeHeader,
  parseCompleteMultipartUploadXml,
  parseTaggingHeader,
  parseTaggingXml,
  serializeCompleteMultipartUploadResultXml,
  serializeInitiateMultipartUploadResultXml,
  serializeListPartsResultXml,
  serializeTaggingXml,
  tagsListToRecord,
  tagsRecordToList,
  writeS3XmlResponse,
  type ByteRange,
  type GetObjectResponseHeaderOverrides,
  type ListPartsParsedQuery,
  type ParsedSigV4Request,
} from "@buckit/s3-protocol";
import {
  MultipartUploadError,
  ObjectPreconditionFailedError,
  PlacementError,
  type ObjectDataPlaneService,
  type ObjectSegmentWithConnection,
  type StreamingSegmentReservationResult,
} from "@buckit/storage";
import type { TelemetryRegistry } from "@buckit/telemetry";

export interface ObjectOperationsContext {
  dataPlane: ObjectDataPlaneService;
  metering?: UsageMeteringService | undefined;
  credentialResolver: ProviderCredentialResolver;
  driveTransport: GoogleDriveDataTransport;
  s3Transport: S3DataTransport;
  driveSegmentSizeBytes: number;
  s3PartSizeBytes: number;
  minMultipartPartSizeBytes: number;
  maxObjectSizeBytes?: bigint | undefined;
  maxPartSizeBytes?: bigint | undefined;
  maxMultipartParts?: number | undefined;
  uploadConcurrency: number;
  metrics?: TelemetryRegistry | undefined;
  logger: BuckItLogger;
}

interface UploadedRemoteArtifact {
  segmentId: string;
  providerConnectionId: string;
  connectionRow: StorageProviderConnection;
  remoteFileId?: string | undefined;
  remoteObjectKey?: string | undefined;
  multipartUploadId?: string | undefined;
}

interface StreamPlacementSeed {
  uploadId: string;
  segment: ObjectSegment;
  reservation: StorageReservation;
  connectionRow: StorageProviderConnection;
  storagePolicyId: string;
}

interface StreamWriteOutcome {
  totalBytes: bigint;
  computedSha256: string;
  computedMd5: string;
  providerEtag?: string | undefined;
}

function headerString(val: string | string[] | undefined): string | undefined {
  if (Array.isArray(val)) return val[0];
  return val;
}

function extractUserMetadata(headers: IncomingMessage["headers"]): Record<string, string> {
  const meta: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!lower.startsWith("x-amz-meta-") || value === undefined) continue;
    const metaKey = lower.slice("x-amz-meta-".length);
    if (!metaKey) continue;
    meta[metaKey] = Array.isArray(value) ? value.join(",") : value;
  }
  return meta;
}

function formatQuotedEtag(rawEtag: string | null | undefined): string {
  if (!rawEtag) {
    return '"d41d8cd98f00b204e9800998ecf8427e"';
  }
  return rawEtag.startsWith('"') ? rawEtag : `"${rawEtag}"`;
}

function formatSha256ChecksumHeader(
  checksumSha256: string | null | undefined,
): { value: string; isComposite: boolean } | undefined {
  if (!checksumSha256) return undefined;
  const trimmed = checksumSha256.trim();
  const compositeMatch = /^([0-9a-f]{64})-(\d+)$/i.exec(trimmed);
  if (compositeMatch) {
    const b64 = Buffer.from(compositeMatch[1]!, "hex").toString("base64");
    return { value: `${b64}-${compositeMatch[2]!}`, isComposite: true };
  }
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return { value: Buffer.from(trimmed, "hex").toString("base64"), isComposite: false };
  }
  return undefined;
}

function buildSafeRemoteObjectKey(
  bucketId: string,
  uploadOperationId: string,
  objectKey: string,
  partSuffix?: string,
): string {
  const sanitized = objectKey.replace(/[^a-zA-Z0-9._/-]/g, "_");
  if (partSuffix) {
    return `buckit/${bucketId}/${uploadOperationId}/${partSuffix}/${sanitized}`;
  }
  return `buckit/${bucketId}/${uploadOperationId}/${sanitized}`;
}

function mapStorageErrorToS3(error: unknown, bucketName: string, key: string): S3ProtocolError {
  if (error instanceof S3ProtocolError) {
    return error;
  }
  if (error instanceof PlanQuotaExceededError) {
    if (error.resourceType === "STORAGE_BYTES") {
      return new S3ProtocolError("InsufficientStorage", error.message, { bucketName, key });
    }
    return new S3ProtocolError("QuotaExceeded", error.message, { bucketName, key });
  }
  if (error instanceof ObjectPreconditionFailedError) {
    return new S3ProtocolError("PreconditionFailed", error.message, { bucketName, key });
  }
  if (error instanceof MultipartUploadError) {
    switch (error.code) {
      case "NO_SUCH_UPLOAD":
        return new S3ProtocolError("NoSuchUpload", error.message, { bucketName, key });
      case "INVALID_PART":
        return new S3ProtocolError("InvalidPart", error.message, { bucketName, key });
      case "INVALID_PART_ORDER":
        return new S3ProtocolError("InvalidPartOrder", error.message, { bucketName, key });
      case "ENTITY_TOO_SMALL":
        return new S3ProtocolError("EntityTooSmall", error.message, { bucketName, key });
      case "INVALID_PART_NUMBER":
        return new S3ProtocolError("InvalidArgument", error.message, { bucketName, key });
    }
  }
  if (error instanceof PlacementError) {
    if (error.code === "NO_STORAGE_POLICY") {
      return new S3ProtocolError("InvalidRequest", error.message, { bucketName, key });
    }
    if (
      error.code === "PLACEMENT_QUOTA_STALE" ||
      error.code === "PINNED_PROVIDER_QUOTA_STALE" ||
      error.code === "PINNED_PROVIDER_UNAVAILABLE" ||
      error.code === "PREFERRED_PROVIDER_UNAVAILABLE" ||
      error.code === "POOL_PAUSED"
    ) {
      return new S3ProtocolError("ServiceUnavailable", error.message, { bucketName, key });
    }
    return new S3ProtocolError("InsufficientStorage", error.message, { bucketName, key });
  }
  if (error instanceof ProviderOperationError) {
    return new S3ProtocolError("ServiceUnavailable", error.message, {
      httpStatus: error.httpStatus === 429 ? 503 : 502,
      bucketName,
      key,
    });
  }
  if (error instanceof GoogleDriveTransportError) {
    return new S3ProtocolError("ServiceUnavailable", "Upstream storage provider error", {
      httpStatus: error.httpStatus === 429 ? 503 : 502,
      bucketName,
      key,
    });
  }
  const msg = error instanceof Error ? error.message : String(error);
  return new S3ProtocolError("InternalError", msg || "Unexpected storage error", {
    bucketName,
    key,
  });
}

function parseKnownDecodedLength(headers: IncomingMessage["headers"]): bigint | undefined {
  const decodedHeader = headerString(headers["x-amz-decoded-content-length"]);
  if (decodedHeader && /^\d+$/.test(decodedHeader.trim())) {
    return BigInt(decodedHeader.trim());
  }
  const shaHeader = headerString(headers["x-amz-content-sha256"]);
  if (shaHeader?.startsWith("STREAMING-")) {
    return undefined;
  }
  const contentLength = headerString(headers["content-length"]);
  if (contentLength && /^\d+$/.test(contentLength.trim())) {
    return BigInt(contentLength.trim());
  }
  return undefined;
}

function createDecodedInputStream(
  req: IncomingMessage,
  parsedSigV4: ParsedSigV4Request,
  streamingSigningKey?: Buffer,
  prebufferedBody?: Buffer,
): Readable {
  if (prebufferedBody !== undefined) {
    streamingSigningKey?.fill(0);
    return Readable.from(prebufferedBody.byteLength > 0 ? [prebufferedBody] : []);
  }
  const mode = parsedSigV4.payloadHashMode;
  if (
    mode === "STREAMING_AWS4_HMAC_SHA256_PAYLOAD" ||
    mode === "STREAMING_AWS4_HMAC_SHA256_PAYLOAD_TRAILER" ||
    mode === "STREAMING_UNSIGNED_PAYLOAD_TRAILER"
  ) {
    const decodedLenHeader = headerString(req.headers["x-amz-decoded-content-length"]);
    const expectedDecodedLength =
      decodedLenHeader && /^\d+$/.test(decodedLenHeader.trim())
        ? BigInt(decodedLenHeader.trim())
        : undefined;

    const decoder = createAwsChunkedDecodeTransform({
      expectedDecodedLength,
      ...(streamingSigningKey
        ? {
            signatureContext: {
              seedSignature: parsedSigV4.providedSignature,
              amzDateString: parsedSigV4.amzDateString,
              scopeString: parsedSigV4.credential.scopeString,
              signingKey: streamingSigningKey,
            },
          }
        : {}),
    });

    const onEnd = () => {
      streamingSigningKey?.fill(0);
    };
    decoder.once("close", onEnd);
    decoder.once("end", onEnd);

    req.on("error", (err) => decoder.destroy(err));
    req.pipe(decoder);
    return decoder;
  }

  streamingSigningKey?.fill(0);
  return req;
}

async function cleanupUploadedArtifacts(
  ctx: ObjectOperationsContext,
  artifacts: readonly UploadedRemoteArtifact[],
): Promise<boolean> {
  let allCleaned = true;
  for (const item of artifacts) {
    try {
      const runtime = await ctx.credentialResolver.resolve(item.connectionRow);
      if (runtime.providerType === "GOOGLE_DRIVE" && item.remoteFileId) {
        await ctx.driveTransport.deleteFile({
          accessToken: runtime.credentials.accessToken,
          fileId: item.remoteFileId,
        });
      } else if (runtime.providerType !== "GOOGLE_DRIVE" && item.remoteObjectKey) {
        if (item.multipartUploadId) {
          await ctx.s3Transport.abortMultipartUpload({
            providerType: runtime.providerType,
            config: runtime.config,
            credentials: runtime.credentials,
            key: item.remoteObjectKey,
            uploadId: item.multipartUploadId,
          });
        } else {
          await ctx.s3Transport.deleteObject({
            providerType: runtime.providerType,
            config: runtime.config,
            credentials: runtime.credentials,
            key: item.remoteObjectKey,
          });
        }
      }
    } catch (err) {
      ctx.logger.warn(
        { err, segmentId: item.segmentId, providerConnectionId: item.providerConnectionId },
        "failed cleaning up remote artifact after interrupted upload",
      );
      allCleaned = false;
    }
  }
  return allCleaned;
}

async function deleteManifestSegmentsBestEffort(
  ctx: ObjectOperationsContext,
  segments: readonly ObjectSegmentWithConnection[],
  logContext: { bucketName: string; key: string; operation: string },
): Promise<Array<{ providerConnectionId: string; sizeBytes: bigint }>> {
  const reclaimedDriveSegments: Array<{ providerConnectionId: string; sizeBytes: bigint }> = [];
  if (segments.length === 0) {
    return reclaimedDriveSegments;
  }

  const queue = [...segments];
  const workers = Array.from(
    { length: Math.min(ctx.uploadConcurrency, queue.length) },
    async () => {
      while (queue.length > 0) {
        const seg = queue.shift();
        if (!seg) break;
        try {
          const runtime = await ctx.credentialResolver.resolve(seg.providerConnection);
          if (runtime.providerType === "GOOGLE_DRIVE" && seg.remoteFileId) {
            await ctx.driveTransport.deleteFile({
              accessToken: runtime.credentials.accessToken,
              fileId: seg.remoteFileId,
            });
            reclaimedDriveSegments.push({
              providerConnectionId: seg.providerConnectionId,
              sizeBytes: seg.sizeBytes,
            });
          } else if (runtime.providerType !== "GOOGLE_DRIVE" && seg.remoteObjectKey) {
            await ctx.s3Transport.deleteObject({
              providerType: runtime.providerType,
              config: runtime.config,
              credentials: runtime.credentials,
              key: seg.remoteObjectKey,
            });
          }
        } catch (err) {
          ctx.logger.warn(
            { err, segmentId: seg.id, ...logContext },
            "failed deleting remote segment; segment remains orphaned",
          );
        }
      }
    },
  );
  await Promise.all(workers);
  return reclaimedDriveSegments;
}

function validateStreamChecksums(params: {
  parsedSigV4: ParsedSigV4Request;
  computedSha256: string;
  computedMd5: string;
  expectedMd5Header?: string | undefined;
  expectedSha256Header?: string | undefined;
}): void {
  if (
    params.parsedSigV4.payloadHashMode === "SHA256_HEX" &&
    params.computedSha256 !== params.parsedSigV4.hashedPayload
  ) {
    throw new S3ProtocolError(
      "XAmzContentSHA256Mismatch",
      "The provided 'x-amz-content-sha256' header does not match what was computed.",
    );
  }
  if (
    params.expectedMd5Header &&
    Buffer.from(params.computedMd5, "hex").toString("base64") !== params.expectedMd5Header
  ) {
    throw new S3ProtocolError(
      "InvalidDigest",
      "The Content-MD5 you specified did not match what we received.",
    );
  }
  if (
    params.expectedSha256Header &&
    Buffer.from(params.computedSha256, "hex").toString("base64") !== params.expectedSha256Header
  ) {
    throw new S3ProtocolError(
      "BadDigest",
      "The Content-SHA256 you specified did not match what we received.",
    );
  }
}

/**
 * Streams a decoded S3 upload stream to either a single S3_COMPATIBLE connection
 * or across segmented GOOGLE_DRIVE connections with O(1) memory and bounded concurrency.
 */
async function streamPayloadToProviders(
  ctx: ObjectOperationsContext,
  params: {
    organizationId: string;
    bucketId: string;
    decodedStream: Readable;
    knownLength?: bigint | undefined;
    contentType: string;
    initialPlacement: StreamPlacementSeed;
    remoteKey: string;
    driveFileNamePrefix: string;
    parsedSigV4: ParsedSigV4Request;
    expectedMd5Header?: string | undefined;
    expectedSha256Header?: string | undefined;
    abortController: AbortController;
    artifacts: UploadedRemoteArtifact[];
    remoteWriteState: { hadRemoteWrites: boolean };
    maxBytes?: bigint | undefined;
    reserveNextDriveSegment: (
      segmentIndex: number,
      byteOffset: bigint,
      requiredBytes: bigint,
    ) => Promise<StreamingSegmentReservationResult>;
  },
): Promise<StreamWriteOutcome> {
  const {
    organizationId,
    decodedStream,
    knownLength,
    contentType,
    initialPlacement,
    remoteKey,
    driveFileNamePrefix,
    parsedSigV4,
    expectedMd5Header,
    expectedSha256Header,
    abortController,
    artifacts,
    remoteWriteState,
  } = params;

  const totalSha256 = createHash("sha256");
  const totalMd5 = createHash("md5");
  let totalBytes = 0n;

  if (isS3ProviderType(initialPlacement.connectionRow.providerType)) {
    const runtime = await ctx.credentialResolver.resolve(initialPlacement.connectionRow);
    if (runtime.providerType === "GOOGLE_DRIVE") {
      throw new Error("Expected S3-family runtime");
    }
    const s3Runtime = runtime;
    let providerEtag: string | undefined;

    if (knownLength !== undefined && knownLength <= BigInt(ctx.s3PartSizeBytes)) {
      const pt = new PassThrough({ highWaterMark: 64 * 1024 });
      remoteWriteState.hadRemoteWrites = true;
      const uploadPromise = ctx.s3Transport.putObjectStream({
        providerType: s3Runtime.providerType,
        config: s3Runtime.config,
        credentials: s3Runtime.credentials,
        key: remoteKey,
        body: pt,
        contentLength: Number(knownLength),
        contentType,
        abortSignal: abortController.signal,
      });

      try {
        for await (const rawChunk of decodedStream) {
          if (abortController.signal.aborted) {
            throw new S3ProtocolError("InvalidRequest", "Upload stream was aborted");
          }
          const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
          totalBytes += BigInt(chunk.byteLength);
          if (params.maxBytes !== undefined && totalBytes > params.maxBytes) {
            ctx.metrics?.incCounter(
              "buckit_upload_limit_rejections_total",
              "Uploads rejected due to size or part limit",
              1,
              { reason: "stream_exceeded_max_bytes" },
            );
            throw new S3ProtocolError(
              "EntityTooLarge",
              "Your proposed upload exceeds the maximum allowed object size.",
            );
          }
          totalSha256.update(chunk);
          totalMd5.update(chunk);
          if (!pt.write(chunk)) {
            await once(pt, "drain");
          }
        }
        pt.end();
      } catch (err) {
        pt.destroy(err instanceof Error ? err : new Error(String(err)));
        await uploadPromise.catch(() => {});
        throw err;
      }

      const putRes = await uploadPromise;
      providerEtag = putRes.etag;
      artifacts.push({
        segmentId: initialPlacement.segment.id,
        providerConnectionId: initialPlacement.connectionRow.id,
        connectionRow: initialPlacement.connectionRow,
        remoteObjectKey: remoteKey,
      });
    } else {
      const mp = await ctx.s3Transport.createMultipartUpload({
        providerType: s3Runtime.providerType,
        config: s3Runtime.config,
        credentials: s3Runtime.credentials,
        key: remoteKey,
        contentType,
        abortSignal: abortController.signal,
      });
      remoteWriteState.hadRemoteWrites = true;
      const mpArtifact: UploadedRemoteArtifact = {
        segmentId: initialPlacement.segment.id,
        providerConnectionId: initialPlacement.connectionRow.id,
        connectionRow: initialPlacement.connectionRow,
        remoteObjectKey: remoteKey,
        multipartUploadId: mp.uploadId,
      };
      artifacts.push(mpArtifact);

      const partLimit = ctx.s3PartSizeBytes;
      const inFlight = new Set<Promise<void>>();
      const partFailure: { error: Error | undefined } = { error: undefined };
      const throwIfPartFailed = (): void => {
        if (partFailure.error !== undefined) {
          throw partFailure.error;
        }
      };
      const completedParts: Array<{ partNumber: number; etag: string }> = [];
      let partChunks: Buffer[] = [];
      let partBytes = 0;
      let partNumber = 1;

      const flushPart = async (partBuf: Uint8Array, num: number) => {
        throwIfPartFailed();
        if (inFlight.size >= ctx.uploadConcurrency) {
          await Promise.race(inFlight);
          throwIfPartFailed();
        }
        const task = (async () => {
          const resPart = await ctx.s3Transport.uploadPart({
            providerType: s3Runtime.providerType,
            config: s3Runtime.config,
            credentials: s3Runtime.credentials,
            key: remoteKey,
            uploadId: mp.uploadId,
            partNumber: num,
            body: partBuf,
            abortSignal: abortController.signal,
          });
          completedParts.push({ partNumber: num, etag: resPart.etag });
        })()
          .catch((err: unknown) => {
            const normalized = err instanceof Error ? err : new Error(String(err));
            if (partFailure.error === undefined) {
              partFailure.error = normalized;
            }
            abortController.abort(normalized);
            throw normalized;
          })
          .finally(() => {
            inFlight.delete(task);
          });
        task.catch(() => undefined);
        inFlight.add(task);
      };

      for await (const rawChunk of decodedStream) {
        throwIfPartFailed();
        if (abortController.signal.aborted) {
          throw new S3ProtocolError("InvalidRequest", "Upload stream was aborted");
        }
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
        totalBytes += BigInt(chunk.byteLength);
        if (params.maxBytes !== undefined && totalBytes > params.maxBytes) {
          ctx.metrics?.incCounter(
            "buckit_upload_limit_rejections_total",
            "Uploads rejected due to size or part limit",
            1,
            { reason: "stream_exceeded_max_bytes" },
          );
          throw new S3ProtocolError(
            "EntityTooLarge",
            "Your proposed upload exceeds the maximum allowed object size.",
          );
        }
        totalSha256.update(chunk);
        totalMd5.update(chunk);

        let offset = 0;
        while (offset < chunk.byteLength) {
          throwIfPartFailed();
          const room = partLimit - partBytes;
          const take = Math.min(room, chunk.byteLength - offset);
          partChunks.push(chunk.subarray(offset, offset + take));
          partBytes += take;
          offset += take;

          if (partBytes === partLimit) {
            const fullPart = Buffer.concat(partChunks, partBytes);
            partChunks = [];
            partBytes = 0;
            await flushPart(fullPart, partNumber++);
          }
        }
      }

      if (partBytes > 0 || completedParts.length === 0) {
        const finalPart = Buffer.concat(partChunks, partBytes);
        partChunks = [];
        await flushPart(finalPart, partNumber++);
      }

      await Promise.allSettled(inFlight);
      throwIfPartFailed();

      const preSha = totalSha256.digest("hex");
      const preMd5 = totalMd5.digest("hex");
      validateStreamChecksums({
        parsedSigV4,
        computedSha256: preSha,
        computedMd5: preMd5,
        expectedMd5Header,
        expectedSha256Header,
      });

      const completed = await ctx.s3Transport.completeMultipartUpload({
        providerType: s3Runtime.providerType,
        config: s3Runtime.config,
        credentials: s3Runtime.credentials,
        key: remoteKey,
        uploadId: mp.uploadId,
        parts: completedParts,
        abortSignal: abortController.signal,
      });
      mpArtifact.multipartUploadId = undefined;
      providerEtag = completed.etag;

      await ctx.dataPlane.recordVerifiedSegmentUpload({
        organizationId,
        uploadOperationId: initialPlacement.uploadId,
        segmentId: initialPlacement.segment.id,
        reservationId: initialPlacement.reservation.id,
        providerConnectionId: initialPlacement.connectionRow.id,
        actualBytes: totalBytes,
        remoteObjectKey: remoteKey,
        remoteEtag: providerEtag ?? preMd5,
        checksumSha256: preSha,
      });

      return {
        totalBytes,
        computedSha256: preSha,
        computedMd5: preMd5,
        providerEtag,
      };
    }

    const computedSha256 = totalSha256.digest("hex");
    const computedMd5 = totalMd5.digest("hex");
    validateStreamChecksums({
      parsedSigV4,
      computedSha256,
      computedMd5,
      expectedMd5Header,
      expectedSha256Header,
    });

    await ctx.dataPlane.recordVerifiedSegmentUpload({
      organizationId,
      uploadOperationId: initialPlacement.uploadId,
      segmentId: initialPlacement.segment.id,
      reservationId: initialPlacement.reservation.id,
      providerConnectionId: initialPlacement.connectionRow.id,
      actualBytes: totalBytes,
      remoteObjectKey: remoteKey,
      remoteEtag: providerEtag ?? computedMd5,
      checksumSha256: computedSha256,
    });

    return {
      totalBytes,
      computedSha256,
      computedMd5,
      providerEtag,
    };
  }

  // ── Google Drive Transparent Multi-Account Segmented Streaming ──────────
  const segmentSizeBig = BigInt(ctx.driveSegmentSizeBytes);
  const inFlight = new Set<Promise<void>>();
  const activePassThroughs = new Set<PassThrough>();
  const segmentFailure: { error: Error | undefined } = { error: undefined };
  const throwIfSegmentFailed = (): void => {
    if (segmentFailure.error !== undefined) {
      throw segmentFailure.error;
    }
  };

  const launchDriveSegment = async (segMeta: {
    segmentId: string;
    segmentIndex: number;
    reservationId: string;
    connectionRow: StorageProviderConnection;
    expectedBytes?: bigint | undefined;
  }) => {
    const runtime = await ctx.credentialResolver.resolve(segMeta.connectionRow);
    if (runtime.providerType !== "GOOGLE_DRIVE") {
      throw new Error("Expected GOOGLE_DRIVE runtime");
    }

    const pt = new PassThrough({ highWaterMark: 64 * 1024 });
    activePassThroughs.add(pt);
    const segSha256 = createHash("sha256");
    const segMd5 = createHash("md5");
    let segBytes = 0n;
    let sealed = false;

    remoteWriteState.hadRemoteWrites = true;
    const uploadPromise = (async () => {
      const result = await ctx.driveTransport.uploadFileStream({
        accessToken: runtime.credentials.accessToken,
        name: `${driveFileNamePrefix}-${segMeta.segmentIndex}`,
        mimeType: "application/octet-stream",
        stream: pt,
        knownLength: segMeta.expectedBytes,
        abortSignal: abortController.signal,
      });

      artifacts.push({
        segmentId: segMeta.segmentId,
        providerConnectionId: runtime.connection.id,
        connectionRow: runtime.connection,
        remoteFileId: result.fileId,
      });

      if (result.sizeBytes !== segBytes) {
        throw new PlacementError(
          "SEGMENT_VERIFICATION_FAILED",
          `Segment ${segMeta.segmentIndex} provider size ${result.sizeBytes.toString()} does not match streamed size ${segBytes.toString()}`,
        );
      }
      const expectedSegMd5 = segMd5.digest("hex");
      if (result.md5Checksum && result.md5Checksum.toLowerCase() !== expectedSegMd5) {
        throw new PlacementError(
          "SEGMENT_VERIFICATION_FAILED",
          `Segment ${segMeta.segmentIndex} MD5 checksum mismatch`,
        );
      }
      const expectedSegSha = segSha256.digest("hex");

      await ctx.dataPlane.recordVerifiedSegmentUpload({
        organizationId,
        uploadOperationId: initialPlacement.uploadId,
        segmentId: segMeta.segmentId,
        reservationId: segMeta.reservationId,
        providerConnectionId: runtime.connection.id,
        actualBytes: segBytes,
        remoteFileId: result.fileId,
        remoteEtag: result.md5Checksum ?? expectedSegMd5,
        checksumSha256: expectedSegSha,
      });
    })();

    const tracked = uploadPromise
      .catch((err: unknown) => {
        const normalized = err instanceof Error ? err : new Error(String(err));
        if (segmentFailure.error === undefined) {
          segmentFailure.error = normalized;
        }
        abortController.abort(normalized);
        throw normalized;
      })
      .finally(() => {
        activePassThroughs.delete(pt);
        inFlight.delete(tracked);
      });
    tracked.catch(() => undefined);
    inFlight.add(tracked);

    return {
      pt,
      writeSlice: async (slice: Buffer) => {
        segBytes += BigInt(slice.byteLength);
        segSha256.update(slice);
        segMd5.update(slice);
        if (!pt.write(slice)) {
          await once(pt, "drain");
        }
      },
      getBytes: () => segBytes,
      seal: () => {
        if (!sealed) {
          sealed = true;
          pt.end();
        }
      },
    };
  };

  let segmentIndex = 0;
  let currentOffset = 0n;
  let currentSeg = await launchDriveSegment({
    segmentId: initialPlacement.segment.id,
    segmentIndex: 0,
    reservationId: initialPlacement.reservation.id,
    connectionRow: initialPlacement.connectionRow,
    expectedBytes:
      knownLength !== undefined && knownLength <= segmentSizeBig ? knownLength : undefined,
  });

  try {
    for await (const rawChunk of decodedStream) {
      throwIfSegmentFailed();
      if (abortController.signal.aborted) {
        throw new S3ProtocolError("InvalidRequest", "Upload stream was aborted");
      }
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      totalBytes += BigInt(chunk.byteLength);
      if (params.maxBytes !== undefined && totalBytes > params.maxBytes) {
        ctx.metrics?.incCounter(
          "buckit_upload_limit_rejections_total",
          "Uploads rejected due to size or part limit",
          1,
          { reason: "stream_exceeded_max_bytes" },
        );
        throw new S3ProtocolError(
          "EntityTooLarge",
          "Your proposed upload exceeds the maximum allowed object size.",
        );
      }
      totalSha256.update(chunk);
      totalMd5.update(chunk);

      let offset = 0;
      while (offset < chunk.byteLength) {
        throwIfSegmentFailed();
        if (currentSeg.getBytes() >= segmentSizeBig) {
          currentSeg.seal();
          if (inFlight.size >= ctx.uploadConcurrency) {
            await Promise.race(inFlight);
            throwIfSegmentFailed();
          }

          currentOffset += currentSeg.getBytes();
          segmentIndex += 1;
          const remainingKnown =
            knownLength !== undefined && knownLength > currentOffset
              ? knownLength - currentOffset
              : undefined;
          const nextReserve =
            remainingKnown !== undefined && remainingKnown < segmentSizeBig
              ? remainingKnown
              : segmentSizeBig;

          const nextPlacement = await params.reserveNextDriveSegment(
            segmentIndex,
            currentOffset,
            nextReserve,
          );

          currentSeg = await launchDriveSegment({
            segmentId: nextPlacement.segment.id,
            segmentIndex,
            reservationId: nextPlacement.reservation.id,
            connectionRow: nextPlacement.connectionRow,
            expectedBytes:
              remainingKnown !== undefined && remainingKnown <= segmentSizeBig
                ? remainingKnown
                : undefined,
          });
        }

        const room = Number(segmentSizeBig - currentSeg.getBytes());
        const take = Math.min(room, chunk.byteLength - offset);
        const slice = chunk.subarray(offset, offset + take);
        offset += take;
        await currentSeg.writeSlice(slice);
      }
    }

    currentSeg.seal();
    await Promise.all(inFlight);
    throwIfSegmentFailed();
  } catch (err) {
    for (const pt of activePassThroughs) {
      pt.destroy(err instanceof Error ? err : new Error(String(err)));
    }
    await Promise.allSettled(inFlight);
    throw segmentFailure.error ?? err;
  }

  const computedSha256 = totalSha256.digest("hex");
  const computedMd5 = totalMd5.digest("hex");
  validateStreamChecksums({
    parsedSigV4,
    computedSha256,
    computedMd5,
    expectedMd5Header,
    expectedSha256Header,
  });

  return {
    totalBytes,
    computedSha256,
    computedMd5,
  };
}

export async function handlePutObject(
  ctx: ObjectOperationsContext,
  params: {
    req: IncomingMessage;
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
    parsedSigV4: ParsedSigV4Request;
    streamingSigningKey?: Buffer | undefined;
    prebufferedBody?: Buffer | undefined;
    corsHeaders?: Record<string, string> | undefined;
  },
): Promise<void> {
  const {
    req,
    res,
    requestId,
    principal,
    bucket,
    key,
    parsedSigV4,
    streamingSigningKey,
    prebufferedBody,
    corsHeaders,
  } = params;
  const contentType = headerString(req.headers["content-type"]) ?? "application/octet-stream";
  const ifNoneMatch = headerString(req.headers["if-none-match"])?.trim() === "*";
  const expectedMd5Header = headerString(req.headers["content-md5"])?.trim();
  const expectedSha256Header = headerString(req.headers["x-amz-checksum-sha256"])?.trim();
  const explicitPolicyId = headerString(req.headers["x-buckit-storage-policy-id"])?.trim();
  const tags = parseTaggingHeader(headerString(req.headers["x-amz-tagging"]));
  const metadata = extractUserMetadata(req.headers);
  const knownLength = parseKnownDecodedLength(req.headers);
  if (
    knownLength !== undefined &&
    ctx.maxObjectSizeBytes !== undefined &&
    knownLength > ctx.maxObjectSizeBytes
  ) {
    ctx.metrics?.incCounter(
      "buckit_upload_limit_rejections_total",
      "Uploads rejected due to size or part limit",
      1,
      { reason: "max_object_size" },
    );
    throw new S3ProtocolError(
      "EntityTooLarge",
      "Your proposed upload exceeds the maximum allowed object size.",
      { bucketName: bucket.name, key },
    );
  }
  const segmentSizeBig = BigInt(ctx.driveSegmentSizeBytes);

  const initialReserveBytes =
    knownLength !== undefined
      ? knownLength < segmentSizeBig
        ? knownLength
        : segmentSizeBig
      : segmentSizeBig;

  let init;
  try {
    init = await ctx.dataPlane.initiateStreamingUpload({
      organizationId: principal.organizationId,
      bucketId: bucket.id,
      key,
      initialReserveBytes,
      expectedBytes: knownLength,
      contentType,
      metadata,
      storagePolicyId: explicitPolicyId ?? null,
      ifNoneMatch,
      accessKeyId: principal.accessKeyId,
      requestId,
    });
  } catch (err) {
    throw mapStorageErrorToS3(err, bucket.name, key);
  }

  const abortController = new AbortController();
  const onAborted = () => {
    abortController.abort(new Error("Client aborted PutObject stream"));
  };
  req.once("aborted", onAborted);

  const artifacts: UploadedRemoteArtifact[] = [];
  const remoteWriteState = { hadRemoteWrites: false };
  const decodedStream = createDecodedInputStream(
    req,
    parsedSigV4,
    streamingSigningKey,
    prebufferedBody,
  );

  try {
    const streamed = await streamPayloadToProviders(ctx, {
      organizationId: principal.organizationId,
      bucketId: bucket.id,
      decodedStream,
      knownLength,
      contentType,
      initialPlacement: {
        uploadId: init.upload.id,
        segment: init.segment,
        reservation: init.reservation,
        connectionRow: init.connectionRow,
        storagePolicyId: init.storagePolicyId,
      },
      remoteKey: buildSafeRemoteObjectKey(bucket.id, init.upload.id, key),
      driveFileNamePrefix: `buckit-${bucket.id}-${init.upload.id}-seg`,
      parsedSigV4,
      expectedMd5Header,
      expectedSha256Header,
      abortController,
      artifacts,
      remoteWriteState,
      maxBytes: ctx.maxObjectSizeBytes,
      reserveNextDriveSegment: (segmentIndex, byteOffset, requiredBytes) =>
        ctx.dataPlane.reserveAdditionalSegment({
          organizationId: principal.organizationId,
          bucketId: bucket.id,
          projectId: bucket.projectId,
          uploadOperationId: init.upload.id,
          storagePolicyId: init.storagePolicyId,
          segmentIndex,
          byteOffset,
          requiredBytes,
        }),
    });

    const committed = await ctx.dataPlane.verifyAndCommitStreamingUpload({
      organizationId: principal.organizationId,
      bucketId: bucket.id,
      uploadOperationId: init.upload.id,
      actualTotalBytes: streamed.totalBytes,
      etag: streamed.providerEtag ?? streamed.computedMd5,
      checksumSha256: streamed.computedSha256,
      tags,
      accessKeyId: principal.accessKeyId,
      requestId,
    });

    if (committed.cleanupSegments.length > 0) {
      const reclaimed = await deleteManifestSegmentsBestEffort(ctx, committed.cleanupSegments, {
        bucketName: bucket.name,
        key,
        operation: "PutObject:replaceNullVersion",
      });
      await ctx.dataPlane
        .reclaimDriveQuotaForDeletedSegments(principal.organizationId, reclaimed)
        .catch(() => undefined);
    }

    if (ctx.metering) {
      await ctx.metering
        .recordEvents([
          {
            organizationId: principal.organizationId,
            bucketId: bucket.id,
            eventType: "REQUEST",
            requestClass: classifyS3Operation("PutObject"),
            operation: "PutObject",
            quantity: 1n,
            idempotencyKey: `req:${requestId}`,
            metadata: { key, accessKeyId: principal.accessKeyId },
          },
        ])
        .catch((err: unknown) => {
          ctx.logger.warn({ err, bucket: bucket.name, key }, "failed recording PutObject request");
        });
    }

    res.statusCode = 200;
    applyS3ResponseHeaders(res, requestId, {
      etag: formatQuotedEtag(committed.object.etag),
      "x-amz-checksum-sha256": Buffer.from(streamed.computedSha256, "hex").toString("base64"),
      ...(committed.versionId !== null ? { "x-amz-version-id": committed.versionId } : {}),
      ...(corsHeaders ?? {}),
      "content-length": "0",
    });
    res.end();
  } catch (err) {
    abortController.abort(err);
    const cleaned = await cleanupUploadedArtifacts(ctx, artifacts);
    const mapped = mapStorageErrorToS3(err, bucket.name, key);
    await ctx.dataPlane
      .rollbackStreamingUpload({
        organizationId: principal.organizationId,
        bucketId: bucket.id,
        uploadOperationId: init.upload.id,
        failureCode: mapped.code,
        failureMessage: mapped.message,
        remoteCleanedUp: cleaned,
        hadRemoteWrites: remoteWriteState.hadRemoteWrites,
        accessKeyId: principal.accessKeyId,
        requestId,
      })
      .catch((rbErr: unknown) => {
        ctx.logger.error({ err: rbErr, uploadId: init.upload.id }, "failed rolling back upload");
      });
    throw mapped;
  } finally {
    req.removeListener("aborted", onAborted);
  }
}

export async function handleCreateMultipartUpload(
  ctx: ObjectOperationsContext,
  params: {
    req: IncomingMessage;
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
  },
): Promise<void> {
  const { req, res, requestId, principal, bucket, key } = params;
  const contentType = headerString(req.headers["content-type"]) ?? "application/octet-stream";
  const explicitPolicyId = headerString(req.headers["x-buckit-storage-policy-id"])?.trim();
  const metadata = extractUserMetadata(req.headers);

  let init;
  try {
    init = await ctx.dataPlane.initiateMultipartUpload({
      organizationId: principal.organizationId,
      bucketId: bucket.id,
      key,
      contentType,
      metadata,
      storagePolicyId: explicitPolicyId ?? null,
      accessKeyId: principal.accessKeyId,
      requestId,
    });
  } catch (err) {
    throw mapStorageErrorToS3(err, bucket.name, key);
  }

  const xml = serializeInitiateMultipartUploadResultXml({
    bucketName: bucket.name,
    key,
    uploadId: init.upload.id,
  });
  writeS3XmlResponse(res, 200, xml, { requestId });
}

export async function handleUploadPart(
  ctx: ObjectOperationsContext,
  params: {
    req: IncomingMessage;
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
    uploadId: string;
    partNumber: number;
    parsedSigV4: ParsedSigV4Request;
    streamingSigningKey?: Buffer | undefined;
    prebufferedBody?: Buffer | undefined;
  },
): Promise<void> {
  const {
    req,
    res,
    requestId,
    principal,
    bucket,
    key,
    uploadId,
    partNumber,
    parsedSigV4,
    streamingSigningKey,
    prebufferedBody,
  } = params;

  if (req.headers["x-amz-copy-source"] !== undefined) {
    throw new S3ProtocolError(
      "NotImplemented",
      "UploadPartCopy is not implemented in this version.",
      { bucketName: bucket.name, key },
    );
  }

  const maxParts = ctx.maxMultipartParts ?? 10000;
  if (partNumber < 1 || partNumber > maxParts) {
    ctx.metrics?.incCounter(
      "buckit_upload_limit_rejections_total",
      "Uploads rejected due to size or part limit",
      1,
      { reason: "max_multipart_parts" },
    );
    throw new S3ProtocolError(
      "InvalidArgument",
      `Part number must be an integer between 1 and ${maxParts}.`,
      { bucketName: bucket.name, key },
    );
  }

  const expectedMd5Header = headerString(req.headers["content-md5"])?.trim();
  const expectedSha256Header = headerString(req.headers["x-amz-checksum-sha256"])?.trim();
  const knownLength = parseKnownDecodedLength(req.headers);
  if (
    knownLength !== undefined &&
    ctx.maxPartSizeBytes !== undefined &&
    knownLength > ctx.maxPartSizeBytes
  ) {
    ctx.metrics?.incCounter(
      "buckit_upload_limit_rejections_total",
      "Uploads rejected due to size or part limit",
      1,
      { reason: "max_part_size" },
    );
    throw new S3ProtocolError(
      "EntityTooLarge",
      "Your proposed multipart part exceeds the maximum allowed part size.",
      { bucketName: bucket.name, key },
    );
  }
  const segmentSizeBig = BigInt(ctx.driveSegmentSizeBytes);
  const initialReserveBytes =
    knownLength !== undefined
      ? knownLength < segmentSizeBig
        ? knownLength
        : segmentSizeBig
      : segmentSizeBig;

  let partInit;
  try {
    partInit = await ctx.dataPlane.beginMultipartPartAttempt({
      organizationId: principal.organizationId,
      bucketId: bucket.id,
      key,
      uploadOperationId: uploadId,
      partNumber,
      initialReserveBytes,
    });
  } catch (err) {
    throw mapStorageErrorToS3(err, bucket.name, key);
  }

  const abortController = new AbortController();
  const onAborted = () => {
    abortController.abort(new Error("Client aborted UploadPart stream"));
  };
  req.once("aborted", onAborted);

  const artifacts: UploadedRemoteArtifact[] = [];
  const remoteWriteState = { hadRemoteWrites: false };
  const decodedStream = createDecodedInputStream(
    req,
    parsedSigV4,
    streamingSigningKey,
    prebufferedBody,
  );

  try {
    const streamed = await streamPayloadToProviders(ctx, {
      organizationId: principal.organizationId,
      bucketId: bucket.id,
      decodedStream,
      knownLength,
      contentType: "application/octet-stream",
      initialPlacement: {
        uploadId: partInit.upload.id,
        segment: partInit.segment,
        reservation: partInit.reservation,
        connectionRow: partInit.connectionRow,
        storagePolicyId: partInit.storagePolicyId,
      },
      remoteKey: buildSafeRemoteObjectKey(
        bucket.id,
        partInit.upload.id,
        key,
        `part-${partNumber}-${partInit.part.attemptId}`,
      ),
      driveFileNamePrefix: `buckit-${bucket.id}-${partInit.upload.id}-p${partNumber}-${partInit.part.attemptId}-seg`,
      parsedSigV4,
      expectedMd5Header,
      expectedSha256Header,
      abortController,
      artifacts,
      remoteWriteState,
      maxBytes: ctx.maxPartSizeBytes,
      reserveNextDriveSegment: (segmentIndex, byteOffset, requiredBytes) =>
        ctx.dataPlane.reserveAdditionalPartSegment({
          organizationId: principal.organizationId,
          bucketId: bucket.id,
          projectId: bucket.projectId,
          uploadOperationId: partInit.upload.id,
          multipartUploadPartId: partInit.part.id,
          partNumber,
          storagePolicyId: partInit.storagePolicyId,
          segmentIndex,
          byteOffset,
          requiredBytes,
        }),
    });

    // Multipart parts always record the 16-byte binary-compatible MD5 hex of part bytes for multipart ETag calculation
    const commitRes = await ctx.dataPlane.commitMultipartPartAttempt({
      organizationId: principal.organizationId,
      bucketId: bucket.id,
      uploadOperationId: partInit.upload.id,
      multipartUploadPartId: partInit.part.id,
      partNumber,
      actualPartBytes: streamed.totalBytes,
      etag: streamed.computedMd5,
      checksumSha256: streamed.computedSha256,
    });

    if (commitRes.supersededSegments.length > 0) {
      await deleteManifestSegmentsBestEffort(ctx, commitRes.supersededSegments, {
        bucketName: bucket.name,
        key,
        operation: "UploadPart:replace",
      });
    }

    if (ctx.metering) {
      await ctx.metering
        .recordEvents([
          {
            organizationId: principal.organizationId,
            bucketId: bucket.id,
            eventType: "REQUEST",
            requestClass: classifyS3Operation("UploadPart"),
            operation: "UploadPart",
            quantity: 1n,
            idempotencyKey: `req:${requestId}`,
            metadata: { key, partNumber, uploadId, accessKeyId: principal.accessKeyId },
          },
        ])
        .catch((err: unknown) => {
          ctx.logger.warn(
            { err, bucket: bucket.name, key, partNumber },
            "failed recording UploadPart request",
          );
        });
    }

    res.statusCode = 200;
    applyS3ResponseHeaders(res, requestId, {
      etag: formatQuotedEtag(commitRes.part.etag),
      "x-amz-checksum-sha256": Buffer.from(streamed.computedSha256, "hex").toString("base64"),
      "content-length": "0",
    });
    res.end();
  } catch (err) {
    abortController.abort(err);
    const cleaned = await cleanupUploadedArtifacts(ctx, artifacts);
    const mapped = mapStorageErrorToS3(err, bucket.name, key);
    await ctx.dataPlane
      .failMultipartPartAttempt({
        organizationId: principal.organizationId,
        multipartUploadPartId: partInit.part.id,
        remoteCleanedUp: cleaned,
        hadRemoteWrites: remoteWriteState.hadRemoteWrites,
      })
      .catch((rbErr: unknown) => {
        ctx.logger.error(
          { err: rbErr, uploadId, partId: partInit.part.id },
          "failed rolling back multipart part attempt",
        );
      });
    throw mapped;
  } finally {
    req.removeListener("aborted", onAborted);
  }
}

export async function handleListParts(
  ctx: ObjectOperationsContext,
  params: {
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
    uploadId: string;
    query: ListPartsParsedQuery;
  },
): Promise<void> {
  const { res, requestId, principal, bucket, key, uploadId, query } = params;
  let page;
  try {
    page = await ctx.dataPlane.listMultipartParts({
      organizationId: principal.organizationId,
      bucketId: bucket.id,
      key,
      uploadOperationId: uploadId,
      partNumberMarker: query.partNumberMarker,
      maxParts: query.maxParts,
    });
  } catch (err) {
    throw mapStorageErrorToS3(err, bucket.name, key);
  }

  const xml = serializeListPartsResultXml({
    bucketName: bucket.name,
    key,
    uploadId: page.upload.id,
    initiator: { id: principal.organizationId, displayName: principal.organizationName },
    owner: { id: principal.organizationId, displayName: principal.organizationName },
    partNumberMarker: query.partNumberMarker,
    nextPartNumberMarker: page.nextPartNumberMarker,
    maxParts: query.maxParts,
    isTruncated: page.isTruncated,
    encodingType: query.encodingType,
    parts: page.parts.map((p) => ({
      partNumber: p.partNumber,
      lastModified: p.updatedAt,
      etag: p.etag,
      sizeBytes: p.sizeBytes,
    })),
  });

  writeS3XmlResponse(res, 200, xml, { requestId });
}

export async function handleCompleteMultipartUpload(
  ctx: ObjectOperationsContext,
  params: {
    req: IncomingMessage;
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
    uploadId: string;
    bodyBuffer?: Buffer | undefined;
    corsHeaders?: Record<string, string> | undefined;
  },
): Promise<void> {
  const { req, res, requestId, principal, bucket, key, uploadId, bodyBuffer, corsHeaders } = params;
  const submittedParts = parseCompleteMultipartUploadXml(
    bodyBuffer ? bodyBuffer.toString("utf8") : "",
  );

  const ifNoneMatch = headerString(req.headers["if-none-match"])?.trim() === "*";
  const ifMatch = headerString(req.headers["if-match"])?.trim();

  let completion;
  try {
    completion = await ctx.dataPlane.completeMultipartUpload({
      organizationId: principal.organizationId,
      bucketId: bucket.id,
      key,
      uploadOperationId: uploadId,
      submittedParts,
      minPartSizeBytes: ctx.minMultipartPartSizeBytes,
      ifNoneMatch,
      ifMatch,
      accessKeyId: principal.accessKeyId,
      requestId,
    });
  } catch (err) {
    throw mapStorageErrorToS3(err, bucket.name, key);
  }

  if (completion.cleanupSegments.length > 0) {
    const reclaimed = await deleteManifestSegmentsBestEffort(ctx, completion.cleanupSegments, {
      bucketName: bucket.name,
      key,
      operation: "CompleteMultipartUpload:cleanupExtraParts",
    });
    await ctx.dataPlane
      .reclaimDriveQuotaForDeletedSegments(principal.organizationId, reclaimed)
      .catch(() => undefined);
  }

  const host = headerString(req.headers["host"]) ?? "localhost";
  const location = `http://${host}/${bucket.name}/${encodeS3UrlKey(key)}`;
  const quotedEtag = formatQuotedEtag(completion.object.etag);
  const checksumHdr = formatSha256ChecksumHeader(completion.object.checksumSha256);

  const xml = serializeCompleteMultipartUploadResultXml({
    location,
    bucketName: bucket.name,
    key,
    etag: quotedEtag,
  });

  writeS3XmlResponse(res, 200, xml, {
    requestId,
    extraHeaders: {
      etag: quotedEtag,
      ...(completion.versionId !== null ? { "x-amz-version-id": completion.versionId } : {}),
      ...(corsHeaders ?? {}),
      ...(checksumHdr
        ? {
            "x-amz-checksum-sha256": checksumHdr.value,
            ...(checksumHdr.isComposite ? { "x-amz-checksum-type": "COMPOSITE" } : {}),
          }
        : {}),
    },
  });
}

export async function handleAbortMultipartUpload(
  ctx: ObjectOperationsContext,
  params: {
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
    uploadId: string;
  },
): Promise<void> {
  const { res, requestId, principal, bucket, key, uploadId } = params;

  let aborted;
  try {
    aborted = await ctx.dataPlane.abortMultipartUpload({
      organizationId: principal.organizationId,
      bucketId: bucket.id,
      key,
      uploadOperationId: uploadId,
      accessKeyId: principal.accessKeyId,
      requestId,
    });
  } catch (err) {
    throw mapStorageErrorToS3(err, bucket.name, key);
  }

  if (aborted.cleanupSegments.length > 0) {
    await deleteManifestSegmentsBestEffort(ctx, aborted.cleanupSegments, {
      bucketName: bucket.name,
      key,
      operation: "AbortMultipartUpload",
    });
  }

  res.statusCode = 204;
  applyS3ResponseHeaders(res, requestId, { "content-length": "0" });
  res.end();
}

export async function handleGetOrHeadObject(
  ctx: ObjectOperationsContext,
  params: {
    req: IncomingMessage;
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
    isHead: boolean;
    versionId?: string | undefined;
    responseOverrides?: GetObjectResponseHeaderOverrides | undefined;
    corsHeaders?: Record<string, string> | undefined;
  },
): Promise<void> {
  const {
    req,
    res,
    requestId,
    principal,
    bucket,
    key,
    isHead,
    versionId,
    responseOverrides,
    corsHeaders,
  } = params;
  const manifest = await ctx.dataPlane.getObjectManifestForRead(
    principal.organizationId,
    bucket.id,
    key,
    versionId,
  );
  if (!manifest) {
    if (versionId !== undefined) {
      throw new S3ProtocolError("NoSuchVersion", "The specified version does not exist.", {
        bucketName: bucket.name,
        key,
      });
    }
    throw new S3ProtocolError("NoSuchKey", "The specified key does not exist.", {
      bucketName: bucket.name,
      key,
    });
  }
  if (manifest.isDeleteMarker) {
    res.statusCode = 405;
    applyS3ResponseHeaders(res, requestId, {
      "x-amz-delete-marker": "true",
      ...(manifest.versionId ? { "x-amz-version-id": manifest.versionId } : {}),
      allow: "DELETE",
      "content-length": "0",
      ...(corsHeaders ?? {}),
    });
    res.end();
    return;
  }

  const obj = manifest.object;
  const quotedEtag = formatQuotedEtag(obj.etag);

  const precondition = evaluateReadPreconditions({
    ifMatch: headerString(req.headers["if-match"]),
    ifUnmodifiedSince: headerString(req.headers["if-unmodified-since"]),
    ifNoneMatch: headerString(req.headers["if-none-match"]),
    ifModifiedSince: headerString(req.headers["if-modified-since"]),
    etag: quotedEtag,
    lastModified: obj.updatedAt,
  });
  if (precondition === "precondition_failed") {
    throw new S3ProtocolError(
      "PreconditionFailed",
      "At least one pre-condition you specified did not hold",
      { bucketName: bucket.name, key },
    );
  }
  if (precondition === "not_modified") {
    res.statusCode = 304;
    applyS3ResponseHeaders(res, requestId, {
      etag: quotedEtag,
      "last-modified": obj.updatedAt.toUTCString(),
      ...(corsHeaders ?? {}),
    });
    res.end();
    return;
  }

  const rangeHeader = headerString(req.headers["range"]);
  const ifRangeHeader = headerString(req.headers["if-range"]);
  const shouldApplyRange =
    rangeHeader !== undefined &&
    (ifRangeHeader === undefined ||
      evaluateIfRangeHeader(ifRangeHeader, quotedEtag, obj.updatedAt));

  let parsedRange: ByteRange | undefined;
  if (shouldApplyRange && rangeHeader !== undefined) {
    try {
      parsedRange = parseByteRangeHeader(rangeHeader, obj.sizeBytes);
    } catch (err) {
      if (err instanceof S3ProtocolError && err.code === "InvalidRange") {
        throw new S3ProtocolError("InvalidRange", err.message, {
          bucketName: bucket.name,
          key,
          contentRange: `bytes */${obj.sizeBytes.toString()}`,
        });
      }
      throw err;
    }
  }

  const responseLength = parsedRange ? parsedRange.end - parsedRange.start + 1n : obj.sizeBytes;

  const extraHeaders: Record<string, string> = {
    "content-type": responseOverrides?.contentType ?? (obj.contentType || "application/octet-stream"),
    "content-length": responseLength.toString(),
    etag: quotedEtag,
    "last-modified": obj.updatedAt.toUTCString(),
    "accept-ranges": "bytes",
    ...(responseOverrides?.contentDisposition
      ? { "content-disposition": responseOverrides.contentDisposition }
      : {}),
    ...(responseOverrides?.cacheControl
      ? { "cache-control": responseOverrides.cacheControl }
      : {}),
    ...(responseOverrides?.contentEncoding
      ? { "content-encoding": responseOverrides.contentEncoding }
      : {}),
    ...(responseOverrides?.contentLanguage
      ? { "content-language": responseOverrides.contentLanguage }
      : {}),
    ...(responseOverrides?.expires ? { expires: responseOverrides.expires } : {}),
    ...(manifest.versionId ? { "x-amz-version-id": manifest.versionId } : {}),
    ...(Object.keys(manifest.tags).length > 0
      ? { "x-amz-tagging-count": String(Object.keys(manifest.tags).length) }
      : {}),
    ...(corsHeaders ?? {}),
  };
  const checksumHdr = formatSha256ChecksumHeader(obj.checksumSha256);
  if (checksumHdr && (!parsedRange || isHead)) {
    extraHeaders["x-amz-checksum-sha256"] = checksumHdr.value;
    if (checksumHdr.isComposite) {
      extraHeaders["x-amz-checksum-type"] = "COMPOSITE";
    }
  }
  if (parsedRange) {
    extraHeaders["content-range"] =
      `bytes ${parsedRange.start.toString()}-${parsedRange.end.toString()}/${obj.sizeBytes.toString()}`;
  }
  if (obj.metadata && typeof obj.metadata === "object" && !Array.isArray(obj.metadata)) {
    for (const [mk, mv] of Object.entries(obj.metadata as Record<string, unknown>)) {
      if (typeof mv === "string") {
        extraHeaders[`x-amz-meta-${mk}`] = mv;
      }
    }
  }

  if (isHead) {
    res.statusCode = parsedRange ? 206 : 200;
    applyS3ResponseHeaders(res, requestId, extraHeaders);
    res.end();
    return;
  }

  if (obj.sizeBytes === 0n) {
    res.statusCode = 200;
    applyS3ResponseHeaders(res, requestId, extraHeaders);
    res.end();
    return;
  }

  const targetStart = parsedRange ? parsedRange.start : 0n;
  const targetEnd = parsedRange ? parsedRange.end : obj.sizeBytes - 1n;

  const openSegmentStream = async (
    seg: ObjectSegment & { providerConnection: StorageProviderConnection },
    relStart: bigint,
    relEnd: bigint,
    isPartial: boolean,
    signal: AbortSignal,
  ): Promise<Readable> => {
    const runtime = await ctx.credentialResolver.resolve(seg.providerConnection);
    if (runtime.providerType !== "GOOGLE_DRIVE") {
      if (!seg.remoteObjectKey) {
        throw new S3ProtocolError("InternalError", "Missing remote S3 object key on segment");
      }
      const downloaded = await ctx.s3Transport.getObjectStream({
        providerType: runtime.providerType,
        config: runtime.config,
        credentials: runtime.credentials,
        key: seg.remoteObjectKey,
        ...(isPartial ? { range: { start: relStart, end: relEnd } } : {}),
        abortSignal: signal,
      });
      return downloaded.stream;
    }

    if (!seg.remoteFileId) {
      throw new S3ProtocolError("InternalError", "Missing remote Google Drive file ID on segment");
    }
    try {
      const downloaded = await ctx.driveTransport.downloadFileStream({
        accessToken: runtime.credentials.accessToken,
        fileId: seg.remoteFileId,
        ...(isPartial ? { range: { start: relStart, end: relEnd } } : {}),
        abortSignal: signal,
      });
      return downloaded.stream;
    } catch (err) {
      if (err instanceof GoogleDriveTransportError && err.code === "OAUTH_TOKEN_INVALID") {
        const refreshed = await ctx.credentialResolver.resolve(seg.providerConnection, {
          forceRefresh: true,
        });
        if (refreshed.providerType === "GOOGLE_DRIVE") {
          const retried = await ctx.driveTransport.downloadFileStream({
            accessToken: refreshed.credentials.accessToken,
            fileId: seg.remoteFileId,
            ...(isPartial ? { range: { start: relStart, end: relEnd } } : {}),
            abortSignal: signal,
          });
          return retried.stream;
        }
      }
      throw err;
    }
  };

  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      abortController.abort(new Error("Client closed GetObject stream"));
    }
  };
  res.once("close", onClose);

  if (ctx.metering && responseLength > 0n) {
    await ctx.metering
      .enforceMonthlyRateAndEgressLimits({
        organizationId: principal.organizationId,
        additionalEgressBytes: responseLength,
      })
      .catch((err: unknown) => {
        res.removeListener("close", onClose);
        throw mapStorageErrorToS3(err, bucket.name, key);
      });
  }

  let headersSent = false;
  let activeSegStream: Readable | undefined;
  let totalEgressBytes = 0n;
  const providerEgress = new Map<
    string,
    { providerConnectionId: string; providerType: ProviderType; bytes: bigint }
  >();
  try {
    for (const seg of manifest.segments) {
      if (seg.sizeBytes === 0n) continue;
      const segStart = seg.byteOffset;
      const segEnd = seg.byteOffset + seg.sizeBytes - 1n;
      if (segEnd < targetStart || segStart > targetEnd) {
        continue;
      }

      const ovStart = targetStart > segStart ? targetStart : segStart;
      const ovEnd = targetEnd < segEnd ? targetEnd : segEnd;
      const relStart = ovStart - segStart;
      const relEnd = ovEnd - segStart;
      const isPartial = relStart > 0n || relEnd < seg.sizeBytes - 1n;

      activeSegStream = await openSegmentStream(
        seg,
        relStart,
        relEnd,
        isPartial,
        abortController.signal,
      );

      if (!headersSent) {
        res.statusCode = parsedRange ? 206 : 200;
        applyS3ResponseHeaders(res, requestId, extraHeaders);
        headersSent = true;
      }

      for await (const chunk of activeSegStream) {
        if (abortController.signal.aborted || res.destroyed) {
          activeSegStream.destroy();
          return;
        }
        const chunkLen = BigInt(
          typeof chunk === "string" ? Buffer.byteLength(chunk) : (chunk as Uint8Array).byteLength,
        );
        if (chunkLen > 0n) {
          totalEgressBytes += chunkLen;
          const prev = providerEgress.get(seg.providerConnectionId);
          if (prev) {
            prev.bytes += chunkLen;
          } else {
            providerEgress.set(seg.providerConnectionId, {
              providerConnectionId: seg.providerConnectionId,
              providerType: seg.providerConnection.providerType,
              bytes: chunkLen,
            });
          }
        }
        if (!res.write(chunk)) {
          await once(res, "drain");
        }
      }
      activeSegStream = undefined;
    }

    if (ctx.metering && totalEgressBytes > 0n) {
      await ctx.metering
        .recordEvents([
          {
            organizationId: principal.organizationId,
            bucketId: bucket.id,
            eventType: "EGRESS_BYTES",
            operation: "GetObject",
            quantity: totalEgressBytes,
            idempotencyKey: `egress:${requestId}`,
            metadata: { key, range: parsedRange ? "partial" : "full" },
          },
          ...[...providerEgress.values()].map((entry) => ({
            organizationId: principal.organizationId,
            bucketId: bucket.id,
            providerConnectionId: entry.providerConnectionId,
            providerType: entry.providerType,
            eventType: "PROVIDER_EGRESS_BYTES" as const,
            operation: "GetObject",
            quantity: entry.bytes,
            idempotencyKey: `provider-egress:${requestId}:${entry.providerConnectionId}`,
            metadata: { key },
          })),
        ])
        .catch((err: unknown) => {
          ctx.logger.warn({ err, bucket: bucket.name, key }, "failed recording egress usage");
        });
    }

    if (!headersSent) {
      res.statusCode = parsedRange ? 206 : 200;
      applyS3ResponseHeaders(res, requestId, extraHeaders);
    }
    res.end();
  } catch (err) {
    activeSegStream?.destroy();
    if (!headersSent && !res.headersSent) {
      throw mapStorageErrorToS3(err, bucket.name, key);
    }
    ctx.logger.error({ err, bucket: bucket.name, key }, "stream error mid-GetObject response");
    if (!res.destroyed) {
      res.destroy(err instanceof Error ? err : new Error(String(err)));
    }
  } finally {
    res.removeListener("close", onClose);
  }
}

export async function handleDeleteObject(
  ctx: ObjectOperationsContext,
  params: {
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
    versionId?: string | undefined;
    corsHeaders?: Record<string, string> | undefined;
  },
): Promise<void> {
  const { res, requestId, principal, bucket, key, versionId, corsHeaders } = params;
  const deleted = await ctx.dataPlane.deleteObjectWithManifest({
    organizationId: principal.organizationId,
    bucketId: bucket.id,
    key,
    versionId,
    accessKeyId: principal.accessKeyId,
    requestId,
  });

  if (deleted && deleted.segments.length > 0) {
    const reclaimedDriveSegments = await deleteManifestSegmentsBestEffort(ctx, deleted.segments, {
      bucketName: bucket.name,
      key,
      operation: "DeleteObject",
    });

    await ctx.dataPlane
      .reclaimDriveQuotaForDeletedSegments(principal.organizationId, reclaimedDriveSegments)
      .catch((err: unknown) => {
        ctx.logger.warn({ err, bucket: bucket.name, key }, "failed reclaiming Drive quota");
      });
  }

  res.statusCode = 204;
  applyS3ResponseHeaders(res, requestId, {
    "content-length": "0",
    ...(deleted?.isDeleteMarker ? { "x-amz-delete-marker": "true" } : {}),
    ...(deleted?.versionId ? { "x-amz-version-id": deleted.versionId } : {}),
    ...(corsHeaders ?? {}),
  });
  res.end();
}

export async function handleGetObjectTagging(
  ctx: ObjectOperationsContext,
  params: {
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
    versionId?: string | undefined;
    corsHeaders?: Record<string, string> | undefined;
  },
): Promise<void> {
  const { res, requestId, principal, bucket, key, versionId, corsHeaders } = params;
  const result = await ctx.dataPlane.getObjectTags({
    organizationId: principal.organizationId,
    bucketId: bucket.id,
    key,
    versionId,
  });
  if (!result) {
    throw new S3ProtocolError(
      versionId !== undefined ? "NoSuchVersion" : "NoSuchKey",
      versionId !== undefined
        ? "The specified version does not exist."
        : "The specified key does not exist.",
      { bucketName: bucket.name, key },
    );
  }

  const xml = serializeTaggingXml(tagsRecordToList(result.tags));
  writeS3XmlResponse(res, 200, xml, {
    requestId,
    extraHeaders: {
      ...(result.versionId ? { "x-amz-version-id": result.versionId } : {}),
      ...(corsHeaders ?? {}),
    },
  });
}

export async function handlePutObjectTagging(
  ctx: ObjectOperationsContext,
  params: {
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
    versionId?: string | undefined;
    bodyBuffer?: Buffer | undefined;
    corsHeaders?: Record<string, string> | undefined;
  },
): Promise<void> {
  const { res, requestId, principal, bucket, key, versionId, bodyBuffer, corsHeaders } = params;
  const parsedTags = parseTaggingXml(bodyBuffer ? bodyBuffer.toString("utf8") : "");
  const tagsRecord = tagsListToRecord(parsedTags);

  const result = await ctx.dataPlane.putObjectTags({
    organizationId: principal.organizationId,
    bucketId: bucket.id,
    key,
    versionId,
    tags: tagsRecord,
    accessKeyId: principal.accessKeyId,
    requestId,
  });

  if (!result) {
    throw new S3ProtocolError(
      versionId !== undefined ? "NoSuchVersion" : "NoSuchKey",
      versionId !== undefined
        ? "The specified version does not exist."
        : "The specified key does not exist.",
      { bucketName: bucket.name, key },
    );
  }
  if (result.isDeleteMarker) {
    throw new S3ProtocolError(
      "MethodNotAllowed",
      "The specified method is not allowed against a delete marker.",
      { bucketName: bucket.name, key },
    );
  }

  res.statusCode = 200;
  applyS3ResponseHeaders(res, requestId, {
    "content-length": "0",
    ...(result.versionId ? { "x-amz-version-id": result.versionId } : {}),
    ...(corsHeaders ?? {}),
  });
  res.end();
}

export async function handleDeleteObjectTagging(
  ctx: ObjectOperationsContext,
  params: {
    res: ServerResponse;
    requestId: string;
    principal: S3AccessKeyPrincipal;
    bucket: Bucket;
    key: string;
    versionId?: string | undefined;
    corsHeaders?: Record<string, string> | undefined;
  },
): Promise<void> {
  const { res, requestId, principal, bucket, key, versionId, corsHeaders } = params;
  const result = await ctx.dataPlane.putObjectTags({
    organizationId: principal.organizationId,
    bucketId: bucket.id,
    key,
    versionId,
    tags: {},
    accessKeyId: principal.accessKeyId,
    requestId,
  });

  if (!result) {
    throw new S3ProtocolError(
      versionId !== undefined ? "NoSuchVersion" : "NoSuchKey",
      versionId !== undefined
        ? "The specified version does not exist."
        : "The specified key does not exist.",
      { bucketName: bucket.name, key },
    );
  }

  res.statusCode = 204;
  applyS3ResponseHeaders(res, requestId, {
    "content-length": "0",
    ...(result.versionId ? { "x-amz-version-id": result.versionId } : {}),
    ...(corsHeaders ?? {}),
  });
  res.end();
}
