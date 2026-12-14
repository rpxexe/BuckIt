import type { BillingSubscriptionState } from "@buckit/db";

export interface BillingCustomerInput {
  organizationId: string;
  organizationName: string;
  organizationSlug: string;
  contactEmail?: string | undefined;
}

export interface BillingCustomerRef {
  adapterKey: string;
  externalCustomerRef: string | null;
}

export interface BillingSubscriptionSyncInput {
  organizationId: string;
  planSlug: string;
  planName: string;
  externalCustomerRef?: string | null | undefined;
  externalSubscriptionRef?: string | null | undefined;
}

export interface BillingSubscriptionSnapshot {
  adapterKey: string;
  state: BillingSubscriptionState;
  externalCustomerRef: string | null;
  externalSubscriptionRef: string | null;
  currentPeriodStart: Date;
  currentPeriodEnd: Date | null;
}

export interface BillingMeteredUsageInput {
  organizationId: string;
  externalCustomerRef?: string | null | undefined;
  externalSubscriptionRef?: string | null | undefined;
  periodStart: Date;
  periodEnd: Date;
  logicalStoredBytes: bigint;
  ingressBytes: bigint;
  egressBytes: bigint;
  requestCount: bigint;
  idempotencyKey: string;
}

export interface BillingUsageReceipt {
  adapterKey: string;
  accepted: boolean;
  externalRecordId: string | null;
  recordedAt: Date;
}

export interface BillingWebhookEvent {
  adapterKey: string;
  eventId: string;
  eventType: string;
  organizationId?: string | undefined;
  externalCustomerRef?: string | undefined;
  nextState?: BillingSubscriptionState | undefined;
  rawPayload: Record<string, unknown>;
}

/**
 * Payment-provider-agnostic billing adapter contract.
 * Implement this interface when selecting an external payment/billing vendor
 * (e.g., Stripe, Paddle, Polar, Lago, Orb, or custom enterprise invoicing).
 */
export interface BillingAdapter {
  readonly providerKey: string;
  readonly displayName: string;
  ensureCustomer(input: BillingCustomerInput): Promise<BillingCustomerRef>;
  syncSubscription(input: BillingSubscriptionSyncInput): Promise<BillingSubscriptionSnapshot>;
  reportUsage(input: BillingMeteredUsageInput): Promise<BillingUsageReceipt>;
  parseWebhook?(input: {
    headers: Record<string, string | undefined>;
    rawBody: string;
  }): Promise<BillingWebhookEvent>;
}

/**
 * Default self-hosted / no-payment-processor adapter.
 */
export class DisabledBillingAdapter implements BillingAdapter {
  readonly providerKey = "none";
  readonly displayName = "Self-Hosted / No External Billing";

  ensureCustomer(): Promise<BillingCustomerRef> {
    return Promise.resolve({
      adapterKey: this.providerKey,
      externalCustomerRef: null,
    });
  }

  syncSubscription(input: BillingSubscriptionSyncInput): Promise<BillingSubscriptionSnapshot> {
    const start = new Date();
    return Promise.resolve({
      adapterKey: this.providerKey,
      state: "ACTIVE",
      externalCustomerRef: input.externalCustomerRef ?? null,
      externalSubscriptionRef: input.externalSubscriptionRef ?? null,
      currentPeriodStart: start,
      currentPeriodEnd: null,
    });
  }

  reportUsage(input: BillingMeteredUsageInput): Promise<BillingUsageReceipt> {
    return Promise.resolve({
      adapterKey: this.providerKey,
      accepted: true,
      externalRecordId: `noop:${input.idempotencyKey}`,
      recordedAt: new Date(),
    });
  }
}

/**
 * Enterprise contract / offline invoice adapter for sales-assisted agreements.
 */
export class ManualInvoiceBillingAdapter implements BillingAdapter {
  readonly providerKey = "manual";
  readonly displayName = "Manual Enterprise Invoicing";

  ensureCustomer(input: BillingCustomerInput): Promise<BillingCustomerRef> {
    return Promise.resolve({
      adapterKey: this.providerKey,
      externalCustomerRef: `manual-acct-${input.organizationSlug}`,
    });
  }

  syncSubscription(input: BillingSubscriptionSyncInput): Promise<BillingSubscriptionSnapshot> {
    const start = new Date();
    return Promise.resolve({
      adapterKey: this.providerKey,
      state: "ACTIVE",
      externalCustomerRef: input.externalCustomerRef ?? `manual-${input.organizationId}`,
      externalSubscriptionRef:
        input.externalSubscriptionRef ?? `manual-sub-${input.planSlug}-${input.organizationId}`,
      currentPeriodStart: start,
      currentPeriodEnd: null,
    });
  }

  reportUsage(input: BillingMeteredUsageInput): Promise<BillingUsageReceipt> {
    return Promise.resolve({
      adapterKey: this.providerKey,
      accepted: true,
      externalRecordId: `manual-usage:${input.idempotencyKey}`,
      recordedAt: new Date(),
    });
  }
}

export class BillingAdapterRegistry {
  private readonly adapters = new Map<string, BillingAdapter>();

  constructor(initialAdapters?: readonly BillingAdapter[]) {
    this.register(new DisabledBillingAdapter());
    this.register(new ManualInvoiceBillingAdapter());
    if (initialAdapters) {
      for (const adapter of initialAdapters) {
        this.register(adapter);
      }
    }
  }

  register(adapter: BillingAdapter): void {
    this.adapters.set(adapter.providerKey, adapter);
  }

  get(providerKey: string): BillingAdapter | undefined {
    return this.adapters.get(providerKey);
  }

  list(): BillingAdapter[] {
    return [...this.adapters.values()];
  }
}
