import { NextResponse } from 'next/server';

import { parseWith, readJsonBody, route } from '../../../../lib/api';
import { loadActorContext } from '../../../../lib/auth/server';
import { createBnplCheckout } from '../../../../lib/checkout/bnpl';
import { bnplCheckoutSchema } from '../../../../lib/checkout/validation';
import { createSupabaseServerClient } from '../../../../lib/supabase/server';

/**
 * POST /api/checkout/bnpl — the BNPL waterfall checkout.
 *
 * The body names Provider A (`klarna` or `scalapay`); the service resolves
 * whether the other BNPL provider is configured and, if so, adds it as the
 * waterfall fallback. This route is a thin adapter: it resolves the actor and the
 * RLS-scoped Supabase client and hands both to `createBnplCheckout`. It owns no
 * business logic.
 *
 * Authorization happens inside the service (`requireMerchantPermission` +
 * a direct_orchestrator track check) and again in RLS, so a lower-privileged
 * member is refused before any row is read or written.
 *
 * The credential used to build the provider adapter is read inside the service
 * through `vault_read_provider_credential` with the caller's own client and never
 * reaches this response — `provider_reference` is the provider's own id, not a
 * secret. (tests/integration/bnpl-checkout.test.ts asserts the absence.)
 */
export async function POST(request: Request): Promise<NextResponse> {
  return route(async () => {
    const context = await loadActorContext();
    const supabase = await createSupabaseServerClient();
    const input = parseWith(bnplCheckoutSchema, await readJsonBody(request));

    const result = await createBnplCheckout({ client: supabase }, context, input);

    return NextResponse.json(
      {
        transaction_id: result.transactionId,
        status: result.status,
        provider: result.provider,
        provider_reference: result.providerReference,
        replayed: result.replayed,
      },
      { status: result.replayed ? 200 : 201 },
    );
  });
}
