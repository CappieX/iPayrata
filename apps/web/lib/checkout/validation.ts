/**
 * Body schemas for the checkout routes.
 *
 * `track1CheckoutSchema` — POST /api/checkout/track1, the Track 1
 * (direct_orchestrator) checkout settled as a Stripe Connect Direct Charge on the
 * merchant's own connected account.
 *
 * `bnplCheckoutSchema` — POST /api/checkout/bnpl, the BNPL waterfall that routes
 * to Klarna or Scalapay (with fallback).
 *
 * Field-level decisions worth stating:
 *
 *   * `reference` is required (1–140 chars). Every ledger row carries the
 *     merchant's own order reference: without it a transaction cannot be tied
 *     back to a real order, and the dashboard / CSV export could not match it.
 *   * `idempotency_key` is optional (8–128). When supplied it makes the call
 *     idempotent (forwarded to the provider and stored on the transaction); when
 *     omitted the route generates one per call, so a retry *without* a key is not
 *     de-duplicated — the caller must supply one for safe retry.
 *   * `currency` is restricted to EUR and USD for both rails even though the
 *     platform-wide SUPPORTED_CURRENCIES list is wider.
 *   * `application_fee_minor` is optional as of M9: when omitted the fee is read
 *     from `public.merchant_pricing` (see lib/pricing). It remains accepted as an
 *     override so a test can pin a value. Only its type and sign are checked
 *     here; that it does not exceed the amount is enforced by
 *     createDirectCharge's FinancialInvariantError.
 */
import { z } from 'zod';

/** Stripe's maximum charge: 99,999,999 minor units (8 digits). */
export const MAX_TRACK1_AMOUNT_MINOR = 99_999_999;

export const track1Currencies = ['EUR', 'USD'] as const;

export const track1CheckoutSchema = z.object({
  merchant_id: z.uuid(),
  amount_minor: z.number().int().positive().max(MAX_TRACK1_AMOUNT_MINOR),
  /**
   * Payrata's fee, taken as `application_fee_amount`. Non-negative minor units.
   * Optional: when omitted it is looked up from `merchant_pricing`.
   */
  application_fee_minor: z.number().int().min(0).optional(),
  currency: z.enum(track1Currencies),
  reference: z.string().min(1).max(140),
  description: z.string().min(1).max(350).optional(),
  payment_link_id: z.uuid().optional(),
  idempotency_key: z.string().min(8).max(128).optional(),
});

export type Track1CheckoutInput = z.infer<typeof track1CheckoutSchema>;

/** The BNPL rail's maximum amount, in minor units. */
export const MAX_BNPL_AMOUNT_MINOR = 99_999_999;

export const bnplCurrencies = ['EUR', 'USD'] as const;

/** Phase 1 BNPL providers. `stripe` is the Track 1 rail, not a BNPL rail. */
export const bnplProviders = ['klarna', 'scalapay'] as const;

export const bnplCheckoutSchema = z.object({
  merchant_id: z.uuid(),
  amount_minor: z.number().int().positive().max(MAX_BNPL_AMOUNT_MINOR),
  currency: z.enum(bnplCurrencies),
  reference: z.string().min(1).max(140),
  /** Provider A of the waterfall; the other configured BNPL provider is the fallback. */
  provider: z.enum(bnplProviders),
  description: z.string().min(1).max(350).optional(),
  payment_link_id: z.uuid().optional(),
  idempotency_key: z.string().min(8).max(128).optional(),
});

export type BnplCheckoutInput = z.infer<typeof bnplCheckoutSchema>;
