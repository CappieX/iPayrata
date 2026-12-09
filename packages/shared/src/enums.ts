/**
 * Canonical enums shared across the platform.
 * These are the vocabulary used by the transaction engine, adapters and database.
 */

/** Lifecycle status of a transaction (provider-independent). */
export const TRANSACTION_STATUSES = [
  'initiated',
  'routing',
  'provider_processing',
  'authorized',
  'captured',
  'failed',
  'pending_reconciliation',
  'cancelled',
] as const;

export type TransactionStatus = (typeof TRANSACTION_STATUSES)[number];

/** Outcome of a single provider attempt. */
export const ATTEMPT_STATUSES = [
  'created',
  'processing',
  'authorized',
  'captured',
  'failed',
  'timed_out',
  'pending_reconciliation',
  'cancelled',
] as const;

export type AttemptStatus = (typeof ATTEMPT_STATUSES)[number];

/** Payment providers implemented by Payrata (Phase 1). */
export const PAYMENT_PROVIDERS = ['klarna', 'scalapay'] as const;

export type PaymentProvider = (typeof PAYMENT_PROVIDERS)[number];

/** Merchant-scoped roles for RBAC. */
export const MERCHANT_ROLES = ['owner', 'admin', 'finance', 'operator', 'viewer'] as const;

export type MerchantRole = (typeof MERCHANT_ROLES)[number];

/** Runtime environment a provider configuration belongs to. */
export const ENVIRONMENTS = ['sandbox', 'production'] as const;

export type Environment = (typeof ENVIRONMENTS)[number];

/**
 * Normalized provider error categories.
 * Retryability and conclusiveness are derived from the category (see @payrata/payments).
 */
export const ERROR_CATEGORIES = [
  // Soft / retryable
  'provider_outage',
  'provider_unavailable',
  'retryable_technical',
  // Hard / non-retryable
  'fraud_rejection',
  'invalid_payment_information',
  'customer_cancelled',
  'unsupported_payment_method',
  'authentication_failed',
  'provider_rejected',
  // Unknown: outcome cannot be determined, must be reconciled (never assumed failed)
  'unknown',
] as const;

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

/** Refund outcome. */
export const REFUND_STATUSES = ['pending', 'succeeded', 'failed'] as const;

export type RefundStatus = (typeof REFUND_STATUSES)[number];
