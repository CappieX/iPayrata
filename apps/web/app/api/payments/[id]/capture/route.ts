import { NextResponse } from 'next/server';

import { route } from '../../../../../lib/api';
import { loadActorContext } from '../../../../../lib/auth/server';
import { captureTransaction } from '../../../../../lib/payments/capture';
import { createSupabaseServerClient } from '../../../../../lib/supabase/server';

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/payments/:id/capture — settle an authorized transaction.
 *
 * `:id` is a `transactions.id`. It is loaded through the caller's own client, so
 * RLS decides visibility: another merchant's transaction is indistinguishable
 * from a non-existent one (404). Actual capture is delegated to
 * `captureTransaction`, which re-checks the caller's membership, requires the
 * transaction to be `authorized`, calls the provider, and only moves it to
 * `captured` on a confirmed provider capture.
 *
 * The route returns the resulting status. When the provider declines, the
 * transaction stays `authorized` (the failure is recorded as an event), so the
 * status itself communicates the outcome.
 */
export async function POST(_request: Request, { params }: RouteParams): Promise<NextResponse> {
  return route(async () => {
    const { id } = await params;
    const context = await loadActorContext();
    const supabase = await createSupabaseServerClient();

    const result = await captureTransaction({ client: supabase }, context, id);

    return NextResponse.json({
      transaction_id: result.transactionId,
      status: result.status,
    });
  });
}
