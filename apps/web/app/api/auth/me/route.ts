import { NextResponse } from 'next/server';

import { route } from '../../../../lib/api';
import { loadActorContext } from '../../../../lib/auth/server';

/**
 * GET /api/auth/me — the resolved actor and tenant context.
 *
 * This is what the client uses to render "who am I and which merchant am I in".
 * The memberships here were re-read from `merchant_memberships` during this
 * request, and each carries the merchant's `track`, so the client can branch on
 * Track 1 (direct orchestrator) vs Track 2 (merchant of record) without a second
 * round trip.
 */
export async function GET(): Promise<NextResponse> {
  return route(async () => {
    const context = await loadActorContext();

    return NextResponse.json({
      user: { id: context.userId, email: context.email },
      profile: context.profile,
      isPlatformAdmin: context.isPlatformAdmin,
      memberships: context.memberships,
      activeMerchant: context.activeMerchant,
    });
  });
}
