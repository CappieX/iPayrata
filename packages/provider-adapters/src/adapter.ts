import type {
  Money,
  NormalizedProviderError,
  ParsedWebhookEvent,
  PaymentProvider,
  PaymentRequest,
  ProviderPaymentResult,
  RefundRequest,
  RefundResult,
} from '@payrata/shared';

/**
 * Provider-independent payment abstraction.
 *
 * Every provider integration implements this contract. The core transaction engine
 * depends only on this interface, so adding a provider never requires changes to
 * core business logic — only a new adapter registered in the registry.
 */

export interface ReferenceInput {
  readonly providerReference: string;
}

export interface CaptureInput {
  readonly providerReference: string;
  readonly amount: Money;
}

export interface WebhookInput {
  /** Raw, unmodified request body — required for signature verification. */
  readonly rawBody: string;
  /** Lower-cased header names mapped to their values. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface PaymentProviderAdapter {
  readonly provider: PaymentProvider;

  /** Create a new payment (provider-hosted checkout or redirect). */
  createPayment(request: PaymentRequest): Promise<ProviderPaymentResult>;

  /** Authorize an existing payment session. */
  authorize(request: PaymentRequest): Promise<ProviderPaymentResult>;

  /** Capture a previously authorized payment. */
  capture(input: CaptureInput): Promise<ProviderPaymentResult>;

  /** Refund (full or partial) a captured payment. */
  refund(request: RefundRequest): Promise<RefundResult>;

  /** Cancel an uncaptured payment. */
  cancel(input: ReferenceInput): Promise<ProviderPaymentResult>;

  /** Fetch the authoritative current status from the provider (reconciliation). */
  getStatus(input: ReferenceInput): Promise<ProviderPaymentResult>;

  /** Parse a provider event into the canonical structure (after verification). */
  parseWebhook(input: WebhookInput): Promise<ParsedWebhookEvent>;

  /** Verify the provider-specific webhook signature. */
  verifyWebhookSignature(input: WebhookInput): Promise<boolean>;

  /** Translate any thrown error into a normalized provider error. */
  normalizeError(error: unknown): NormalizedProviderError;
}
