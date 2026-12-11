export interface ValidationIssue {
  path: string;
  message: string;
}

export class IdentityError extends Error {
  readonly code: string;
  readonly httpStatus: number;

  constructor(code: string, httpStatus: number, message: string) {
    super(message);
    this.name = "IdentityError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export class UnauthorizedError extends IdentityError {
  constructor(message = "Authentication required") {
    super("UNAUTHORIZED", 401, message);
    this.name = "UnauthorizedError";
  }
}

export class ForbiddenError extends IdentityError {
  constructor(message = "Forbidden") {
    super("FORBIDDEN", 403, message);
    this.name = "ForbiddenError";
  }
}

export class NotFoundError extends IdentityError {
  constructor(message = "Resource not found") {
    super("NOT_FOUND", 404, message);
    this.name = "NotFoundError";
  }
}

export class ConflictError extends IdentityError {
  constructor(message = "Resource conflict") {
    super("CONFLICT", 409, message);
    this.name = "ConflictError";
  }
}

export class ValidationError extends IdentityError {
  readonly issues: readonly ValidationIssue[];

  constructor(issues: readonly ValidationIssue[], message = "Invalid request input") {
    super("VALIDATION_ERROR", 400, message);
    this.name = "ValidationError";
    this.issues = issues;
  }
}
