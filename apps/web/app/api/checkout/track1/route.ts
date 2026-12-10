import { NextResponse } from 'next/server';

import { parseWith, readJsonBody, route } from '../../../../lib/api';
import { loadActorContext } from '../../../../lib/auth/server';
import { createTrack1Checkout } from '../../../../lib/checkout/track1';
import { track1CheckoutSchema } from '../../../../lib/checkout/validation';
import { getStripeClient } from '../../../../lib/stripe/client';
import { createSupabaseServerClient } from '../../../../lib/supabase/server';

/**
 * POST /api/checkout/track1 — the first end-to-end Track 1 write path.
 *
 * A Track 1 merchant is its own merchant of record, so the charge is a Stripe
 * Connect *Direct Charge* created on the merchant's connected account with
 * `application_fee_amount` (docs/TWO_TRACK_ARCHITECTURE.md §2). This route is a
 * thin adapter: it resolves the actor and the RLS-scoped Supabase client and
 * hands both to `createTrack1Checkout`, which drives the state machine and
 * records every transition. It owns no business logic of its own.
 *
 * Authorization happens inside the service (`requireMerchantPermission` +
 * a direct_orchestrator track check) and again in RLS, so a lower-privileged
 * member is refused before any row is read or written.
 *
 * The response never contains the connected account id: the browser needs only
 * the client secret to confirm the PaymentIntent. On an idempotent replay the
 * client secret is null (it is not persisted — see docs/milestones/M8-*.md).
 */
export async function POST(request: Request): Promise<NextResponse> {
  return route(async () => {
    const context = await loadActorContext();
    const supabase = await createSupabaseServerClient();
    const input = parseWith(track1CheckoutSchema, await readJsonBody(request));

    const result = await createTrack1Checkout(
      { client: supabase, stripe: getStripeClient() },
      context,
      input,
    );

    return NextResponse.json(
      {
        transaction_id: result.transactionId,
        attempt_id: result.attemptId,
        status: result.status,
        provider: result.provider,
        payment_intent_id: result.paymentIntentId,
        client_secret: result.clientSecret,
        amount_minor: result.amountMinor,
        currency: result.currency,
        replayed: result.replayed,
      },
      { status: result.replayed ? 200 : 201 },
    );
  });
}
