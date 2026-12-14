import { IdentityError } from "@buckit/identity";

export type PlanQuotaResourceType =
  | "STORAGE_BYTES"
  | "MONTHLY_INGRESS_BYTES"
  | "MONTHLY_EGRESS_BYTES"
  | "MONTHLY_REQUESTS"
  | "MAX_BUCKETS"
  | "MAX_PROVIDER_CONNECTIONS"
  | "MAX_ACCESS_KEYS";

export class PlanQuotaExceededError extends IdentityError {
  readonly resourceType: PlanQuotaResourceType;
  readonly limit: bigint;
  readonly current: bigint;
  readonly requested: bigint;

  constructor(params: {
    resourceType: PlanQuotaResourceType;
    limit: bigint;
    current: bigint;
    requested: bigint;
    message?: string | undefined;
  }) {
    const defaultMessage =
      `Organization plan limit exceeded for ${params.resourceType}: ` +
      `current=${params.current.toString()}, requested=${params.requested.toString()}, limit=${params.limit.toString()}`;
    const httpStatus = params.resourceType === "STORAGE_BYTES" ? 507 : 403;
    super("PLAN_QUOTA_EXCEEDED", httpStatus, params.message ?? defaultMessage);
    this.name = "PlanQuotaExceededError";
    this.resourceType = params.resourceType;
    this.limit = params.limit;
    this.current = params.current;
    this.requested = params.requested;
  }
}
