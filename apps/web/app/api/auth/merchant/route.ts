import { NextResponse } from 'next/server';

import { parseWith, readJsonBody, route } from '../../../../lib/api';
import { requireMerchantAccess } from '../../../../lib/auth/guard';
import { loadActorContext, setActiveMerchantCookie } from '../../../../lib/auth/server';
import { switchMerchantSchema } from '../../../../lib/auth/validation';

/**
 * POST /api/auth/merchant — switch the active merchant.
 *
 * The switch is only a preference: `requireMerchantAccess` proves the caller has
 * a *live* membership in the target merchant before the cookie is written, and
 * every later request re-validates the membership again. A user with a single
 * membership can therefore not use this to reach another tenant.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return route(async () => {
    const input = parseWith(switchMerchantSchema, await readJsonBody(request));
    const context = await loadActorContext();
    const membership = requireMerchantAccess(context, input.merchantId);

    await setActiveMerchantCookie(membership.merchantId);

    return NextResponse.json({ activeMerchant: membership });
  });
}
