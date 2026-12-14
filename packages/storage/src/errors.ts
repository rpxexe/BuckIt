import { IdentityError } from "@buckit/identity";

export class PlacementError extends IdentityError {
  readonly details: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    details: Record<string, unknown> = {},
    httpStatus = 409,
  ) {
    super(code, httpStatus, message);
    this.name = "PlacementError";
    this.details = details;
  }
}

export class IdempotencyConflictError extends IdentityError {
  constructor(code: "IDEMPOTENCY_KEY_MISMATCH" | "IDEMPOTENCY_IN_PROGRESS", message: string) {
    super(code, 409, message);
    this.name = "IdempotencyConflictError";
  }
}

export class InvalidUploadStateTransitionError extends IdentityError {
  constructor(fromStatus: string, toStatus: string) {
    super(
      "INVALID_UPLOAD_STATE_TRANSITION",
      409,
      `Upload operation cannot transition from ${fromStatus} to ${toStatus}`,
    );
    this.name = "InvalidUploadStateTransitionError";
  }
}

export class ObjectPreconditionFailedError extends IdentityError {
  readonly uploadOperationId: string;

  constructor(code: string, message: string, uploadOperationId: string) {
    super(code, 412, message);
    this.name = "ObjectPreconditionFailedError";
    this.uploadOperationId = uploadOperationId;
  }
}

export type MultipartErrorCode =
  | "NO_SUCH_UPLOAD"
  | "INVALID_PART"
  | "INVALID_PART_ORDER"
  | "ENTITY_TOO_SMALL"
  | "INVALID_PART_NUMBER";

export class MultipartUploadError extends IdentityError {
  readonly details: Record<string, unknown>;

  constructor(
    code: MultipartErrorCode,
    message: string,
    httpStatus = code === "NO_SUCH_UPLOAD" ? 404 : 400,
    details: Record<string, unknown> = {},
  ) {
    super(code, httpStatus, message);
    this.name = "MultipartUploadError";
    this.details = details;
  }
}
