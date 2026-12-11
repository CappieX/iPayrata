/**
 * Merchant pricing.
 *
 * A checkout fee used to be whatever the caller put in the request body
 * (`application_fee_minor`), which put the platform's revenue under the client's
 * control. `public.merchant_pricing` moves it server-side: one row per
 * (merchant, provider) with a basis-point rate and an optional flat fee. The
 * body may still override it, but only for testing — the default is a lookup.
 *
 * Fee for an amount, in minor units:
 *
 *   round(amount_minor * fee_bps / 10000) + fee_fixed_minor
 *
 * 1 bps is 0.01%, so 150 bps = 1.5%. The database constrains `fee_bps` to
 * 0..10000 and both amounts to be non-negative; the arithmetic here is integer
 * and rounds half-up, so it never produces a fractional minor unit.
 *
 * Reads go through the caller's own client, so RLS decides scope: any active
 * member may read their merchant's pricing, while only owner/admin may write it
 * (see 20261210170000_merchant_pricing.sql).
 */
import { PAYMENT_PROVIDERS, type PaymentProvider } from '@payrata/shared';
import type { SupabaseClient } from '@supabase/supabase-js';

import { conflict, fromDatabase, internalError } from '../auth/errors';

const PRICING_COLUMNS = 'merchant_id, provider, fee_bps, fee_fixed_minor';

/** One merchant's pricing for one provider. */
export interface MerchantPricing {
  merchantId: string;
  provider: PaymentProvider;
  /** Platform fee in basis points (1 bps = 0.01%); 150 = 1.5%. */
  feeBps: number;
  /** Flat platform fee in minor units, added after the bps component. */
  feeFixedMinor: number;
}

interface PricingRow {
  merchant_id: string;
  provider: string;
  fee_bps: number;
  fee_fixed_minor: number | string;
}

function toProvider(value: string): PaymentProvider {
  if ((PAYMENT_PROVIDERS as readonly string[]).includes(value)) {
    return value as PaymentProvider;
  }
  throw internalError(`Unsupported payment provider "${value}".`);
}

/**
 * The platform fee for one charge, in integer minor units.
 *
 * `fee_fixed_minor` is a bigint in Postgres, so it is normalised to a number
 * before it gets here.
 */
export function calculateFeeMinor(
  amountMinor: number,
  pricing: Pick<MerchantPricing, 'feeBps' | 'feeFixedMinor'>,
): number {
  return Math.round((amountMinor * pricing.feeBps) / 10_000) + pricing.feeFixedMinor;
}

/** The merchant's pricing row for a provider, or null when none is configured. */
export async function loadMerchantPricing(
  client: SupabaseClient,
  merchantId: string,
  provider: PaymentProvider,
): Promise<MerchantPricing | null> {
  const { data, error } = await client
    .from('merchant_pricing')
    .select(PRICING_COLUMNS)
    .eq('merchant_id', merchantId)
    .eq('provider', provider)
    .maybeSingle();

  if (error) {
    throw fromDatabase(error, 'Loading the merchant pricing');
  }
  if (!data) {
    return null;
  }
  const row = data as PricingRow;
  return {
    merchantId: row.merchant_id,
    provider: toProvider(row.provider),
    feeBps: row.fee_bps,
    feeFixedMinor: Number(row.fee_fixed_minor),
  };
}

export interface ResolveApplicationFeeInput {
  merchantId: string;
  provider: PaymentProvider;
  amountMinor: number;
  /**
   * Explicit fee from the request body. When supplied it wins, so a test — or a
   * deliberate one-off — can bypass the table without a schema change.
   */
  overrideMinor?: number;
}

/**
 * The application fee for a checkout: the caller's override when supplied,
 * otherwise the merchant's pricing row.
 *
 * @throws AppError `conflict` when no override is given and the merchant has no
 *   pricing row for the provider — a server-side configuration problem, not a
 *   bad request (a missing row means the seed did not run).
 */
export async function resolveApplicationFee(
  client: SupabaseClient,
  input: ResolveApplicationFeeInput,
): Promise<number> {
  if (input.overrideMinor !== undefined) {
    return input.overrideMinor;
  }
  const pricing = await loadMerchantPricing(client, input.merchantId, input.provider);
  if (!pricing) {
    throw conflict(`No pricing is configured for ${input.provider} on this merchant.`);
  }
  return calculateFeeMinor(input.amountMinor, pricing);
}
