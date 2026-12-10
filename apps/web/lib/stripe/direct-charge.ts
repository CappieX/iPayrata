/**
 * Stripe Connect — Direct Charges (Track 1).
 *
 * A Track 1 charge is created *on the merchant's connected account* with
 * `application_fee_amount` set to Payrata's fee. Stripe moves the funds to the
 * merchant's own balance and the application fee to Payrata's platform balance;
 * `transactions.merchant_payout_minor` stays NULL because Stripe settles the
 * payout (docs/TWO_TRACK_ARCHITECTURE.md).
 *
 * The Direct Charge pattern is what makes the platform's balance sheet
 * irrelevant to the merchant's money: the connected account owns the charge and
 * its liability. That is why the whole call is made with `{ stripeAccount }`
 * request options rather than creating the intent on the platform account and
 * transferring afterwards.
 */
import { assertPositiveAmount, FinancialInvariantError } from '@payrata/payments';
import type { Currency, Environment, TransactionStatus } from '@payrata/shared';
import type Stripe from 'stripe';

export interface DirectChargeDeps {
  stripe: Stripe;
}

export interface DirectChargeInput {
  /** The merchant's connected account, e.g. `acct_...`. The charge is created on it. */
  stripeAccountId: string;
  amountMinor: number;
  currency: Currency;
  /** Payrata's fee in minor units, taken as `application_fee_amount`. */
  applicationFeeMinor: number;
  /** Recorded on the PaymentIntent metadata for traceability. */
  environment: Environment;
  /** When supplied, the intent is confirmed server-side with this payment method. */
  paymentMethod?: string;
  description?: string;
  metadata?: Record<string, string>;
  /**
   * `manual` authorizes without capturing (useful for a two-step flow);
   * defaults to Stripe's `automatic`.
   */
  captureMethod?: 'automatic' | 'manual';
  /**
   * Forwarded to Stripe as the request's `Idempotency-Key`, so a retried call
   * cannot create a second charge. Stripe scopes these keys to the account the
   * request is made for, which matches Payrata's per-merchant idempotency.
   */
  idempotencyKey?: string;
}

export interface DirectChargeResult {
  paymentIntentId: string;
  /** Present unless the intent has no client-side confirmation step. */
  clientSecret: string | null;
  /** Raw Stripe PaymentIntent status — the caller maps it onto a transaction status. */
  stripeStatus: Stripe.PaymentIntent.Status;
  amountMinor: number;
  currency: string;
  applicationFeeMinor: number | null;
}

/**
 * Maps a Stripe PaymentIntent status onto the platform transaction state.
 *
 * Only `succeeded` and `requires_capture` are moving money; everything else that
 * is still live stays in `provider_processing` (the customer may yet confirm or
 * the payment may need an additional action).
 */
export function directChargeTransactionStatus(
  status: Stripe.PaymentIntent.Status,
): TransactionStatus {
  switch (status) {
    case 'succeeded':
      return 'captured';
    case 'requires_capture':
      return 'authorized';
    case 'canceled':
      return 'cancelled';
    default:
      return 'provider_processing';
  }
}

/**
 * Creates the Direct Charge on the connected account.
 *
 * @throws {FinancialInvariantError} when the amount is not positive or the fee
 *   is negative or larger than the amount — an application fee above the charge
 *   would be a Stripe error and a Payrata accounting error at once.
 */
export async function createDirectCharge(
  deps: DirectChargeDeps,
  input: DirectChargeInput,
): Promise<DirectChargeResult> {
  assertPositiveAmount(input.amountMinor);
  if (!Number.isInteger(input.applicationFeeMinor) || input.applicationFeeMinor < 0) {
    throw new FinancialInvariantError(
      `The application fee must be a non-negative integer minor unit, received ${input.applicationFeeMinor}`,
    );
  }
  if (input.applicationFeeMinor > input.amountMinor) {
    throw new FinancialInvariantError(
      `The application fee (${input.applicationFeeMinor}) cannot exceed the charge amount (${input.amountMinor})`,
    );
  }

  const intent = await deps.stripe.paymentIntents.create(
    {
      amount: input.amountMinor,
      currency: input.currency.toLowerCase(),
      application_fee_amount: input.applicationFeeMinor,
      // Confirming server-side requires an explicit payment method; otherwise the
      // intent is left for the browser to confirm and may offer any enabled method.
      ...(input.paymentMethod
        ? { payment_method: input.paymentMethod, confirm: true }
        : { automatic_payment_methods: { enabled: true } }),
      ...(input.captureMethod ? { capture_method: input.captureMethod } : {}),
      ...(input.description ? { description: input.description } : {}),
      metadata: { ...input.metadata, payrata_environment: input.environment },
    },
    // Direct Charge: the intent lives on the connected account, not the platform.
    // The idempotency key rides along so a retried request cannot create a second charge.
    {
      stripeAccount: input.stripeAccountId,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    },
  );

  return {
    paymentIntentId: intent.id,
    clientSecret: intent.client_secret,
    stripeStatus: intent.status,
    amountMinor: intent.amount,
    currency: intent.currency,
    applicationFeeMinor: intent.application_fee_amount,
  };
}
