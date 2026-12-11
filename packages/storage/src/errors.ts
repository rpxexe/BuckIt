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
