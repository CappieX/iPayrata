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

/**
 * Payment providers known to the platform.
 *
 * `klarna` and `scalapay` are the Phase 1 BNPL adapters: a merchant configures
 * its own API credentials for them and the transaction engine resolves them
 * through the provider registry.
 *
 * `stripe` is not a registry adapter. It names the Track 1 (direct_orchestrator)
 * rail, where the charge is a Stripe Connect Direct Charge created with the
 * *platform* key on the merchant's connected account — see apps/web/lib/stripe
 * and docs/TWO_TRACK_ARCHITECTURE.md. `providerRegistry.get('stripe')` therefore
 * throws `UnknownProviderError` until a full Stripe adapter is registered; the
 * Track 1 checkout route calls the Direct Charge code directly rather than
 * through the registry.
 *
 * Mirror of the public.payment_provider DB enum (see
 * supabase/migrations/20261210150000_add_stripe_provider.sql).
 */
export const PAYMENT_PROVIDERS = ['klarna', 'scalapay', 'stripe'] as const;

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

/**
 * The two native merchant models (mirror of the public.merchant_track DB enum).
 *   - direct_orchestrator : Track 1. The merchant is the merchant of record for
 *     its own sales; Payrata orchestrates Stripe Connect Direct Charges, funds
 *     settle to the merchant's own account and Payrata tracks only its fee.
 *   - merchant_of_record  : Track 2. Payrata's EU entity is the merchant of
 *     record, owning the VAT position, the net-payout calculation and the
 *     rolling reserve.
 */
export const MERCHANT_TRACKS = ['direct_orchestrator', 'merchant_of_record'] as const;

export type MerchantTrack = (typeof MERCHANT_TRACKS)[number];

/** VAT treatment applied to a merchant_of_record sale (mirror of public.vat_treatment). */
export const VAT_TREATMENTS = [
  'not_applicable',
  'b2b_reverse_charge',
  'b2c_standard',
  'b2c_oss',
  'out_of_scope',
] as const;

export type VatTreatment = (typeof VAT_TREATMENTS)[number];

/** Rolling-reserve lifecycle (mirror of public.reserve_status). */
export const RESERVE_STATUSES = ['held', 'released'] as const;

export type ReserveStatus = (typeof RESERVE_STATUSES)[number];

/** Stripe Connect onboarding lifecycle (mirror of public.stripe_onboarding_status). */
export const STRIPE_ONBOARDING_STATUSES = [
  'not_started',
  'in_progress',
  'complete',
  'restricted',
] as const;

export type StripeOnboardingStatus = (typeof STRIPE_ONBOARDING_STATUSES)[number];

/** Stripe Connect account type (mirror of public.stripe_account_type). */
export const STRIPE_ACCOUNT_TYPES = ['standard', 'express', 'custom'] as const;

export type StripeAccountType = (typeof STRIPE_ACCOUNT_TYPES)[number];
