import type { Currency } from './constants';
import type { ErrorCategory, PaymentProvider, RefundStatus, TransactionStatus } from './enums';

/**
 * Canonical, provider-independent domain types.
 * Adapters translate provider payloads into these structures so the core engine
 * never depends on a specific provider's API shape.
 */

export interface Money {
  /** Integer minor units, e.g. 1050 === 10.50 EUR. */
  readonly amountMinor: number;
  readonly currency: Currency;
}

/** A request to create a payment for a merchant. */
export interface PaymentRequest {
  readonly merchantId: string;
  readonly amount: Money;
  readonly reference: string;
  readonly description?: string;
  readonly returnUrl: string;
  /** Server-generated idempotency key (never supplied by the browser). */
  readonly idempotencyKey: string;
}

/** Normalized result returned by an adapter for any lifecycle operation. */
export interface ProviderPaymentResult {
  readonly provider: PaymentProvider;
  readonly providerReference: string;
  readonly status: TransactionStatus;
  readonly amount: Money;
}

/** A normalized provider error. `retryable` may override the category default. */
export interface NormalizedProviderError {
  readonly provider: PaymentProvider;
  readonly category: ErrorCategory;
  readonly message: string;
  readonly providerCode?: string;
  /** Provider-specific retryability override; takes precedence over the category map. */
  readonly retryable?: boolean;
  readonly raw?: unknown;
}

/** A refund request routed to a provider. */
export interface RefundRequest {
  readonly providerReference: string;
  readonly amount: Money;
  readonly idempotencyKey: string;
  readonly reason?: string;
}

/** A normalized refund result returned by an adapter. */
export interface RefundResult {
  readonly provider: PaymentProvider;
  readonly providerReference: string;
  readonly refundReference: string;
  readonly amount: Money;
  readonly status: RefundStatus;
}

/** A parsed, signature-verified webhook event before it is persisted. */
export interface ParsedWebhookEvent {
  readonly provider: PaymentProvider;
  /** Provider-side unique event id, used for dedupe. */
  readonly eventId: string;
  readonly eventType: string;
  readonly providerReference?: string;
  readonly status?: TransactionStatus;
  readonly amount?: Money;
  /** ISO-8601 timestamp of when Payrata received the event. */
  readonly receivedAt: string;
  readonly raw: unknown;
}
