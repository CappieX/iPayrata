/**
 * Stripe Connect — client construction.
 *
 * Test mode by default: Marco has not yet confirmed Payrata's platform Stripe
 * account, so the only secret key that exists is a Connect *test-mode* key
 * (`sk_test_...`). {@link stripeMode} derives the mode from the key prefix so
 * the onboarding and charge code can state, and tests can assert, which mode it
 * is running in. A live key must not be placed in the environment until the
 * platform account and its Connect settings are confirmed.
 *
 * The SDK pins its own API version (see `stripe/esm/apiVersion.d.ts`), so it is
 * deliberately not overridden here: reproducibility follows the exact SDK
 * version pinned in package.json rather than a string that could drift from it.
 */
import Stripe from 'stripe';

import { stripeSecretKey } from '../env';

export type StripeMode = 'test' | 'live';

let cached: Stripe | null = null;

/** The mode the configured key belongs to, derived from its documented prefix. */
export function stripeMode(): StripeMode {
  return stripeSecretKey().startsWith('sk_live_') ? 'live' : 'test';
}

/**
 * The process-wide Stripe client.
 *
 * Constructed lazily so that merely importing this module never throws — `next
 * build` runs without secrets present.
 */
export function getStripeClient(): Stripe {
  if (cached === null) {
    cached = new Stripe(stripeSecretKey(), {
      appInfo: { name: 'Payrata', version: '0.0.0' },
    });
  }
  return cached;
}
