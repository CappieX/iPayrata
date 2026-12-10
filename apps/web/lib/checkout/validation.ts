/**
 * Body schema for POST /api/checkout/track1 — the Track 1 (direct_orchestrator)
 * checkout, settled as a Stripe Connect Direct Charge on the merchant's own
 * connected account.
 *
 * Two field-level decisions worth stating:
 *
 *   * `reference` is required (1–140 chars). Every ledger row carries the
 *     merchant's own order reference: without it a transaction cannot be tied
 *     back to a real order, and the dashboard / CSV export could not match it.
 *   * `idempotency_key` is optional (8–128). When supplied it is forwarded to
 *     Stripe as the request's `Idempotency-Key` and stored on the transaction;
 *     when omitted the route generates one per call, so a retry *without* a key
 *     is not de-duplicated — the caller must supply one for safe retry.
 *
 * `currency` is restricted to EUR and USD for the Track 1 rail even though the
 * platform-wide SUPPORTED_CURRENCIES list is wider.
 *
 * `application_fee_minor` is caller-supplied: pricing lives with the caller
 * until M9 introduces a merchant_pricing table. Only its type and sign are
 * checked here; that it does not exceed the amount is enforced by
 * createDirectCharge's FinancialInvariantError.
 */
import { z } from 'zod';

/** Stripe's maximum charge: 99,999,999 minor units (8 digits). */
export const MAX_TRACK1_AMOUNT_MINOR = 99_999_999;

export const track1Currencies = ['EUR', 'USD'] as const;

export const track1CheckoutSchema = z.object({
  merchant_id: z.uuid(),
  amount_minor: z.number().int().positive().max(MAX_TRACK1_AMOUNT_MINOR),
  /** Payrata's fee, taken as `application_fee_amount`. Non-negative minor units. */
  application_fee_minor: z.number().int().min(0),
  currency: z.enum(track1Currencies),
  reference: z.string().min(1).max(140),
  description: z.string().min(1).max(350).optional(),
  payment_link_id: z.uuid().optional(),
  idempotency_key: z.string().min(8).max(128).optional(),
});

export type Track1CheckoutInput = z.infer<typeof track1CheckoutSchema>;
