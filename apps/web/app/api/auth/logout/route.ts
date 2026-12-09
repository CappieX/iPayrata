import { NextResponse } from 'next/server';

import { route } from '../../../../lib/api';
import { clearActiveMerchantCookie } from '../../../../lib/auth/server';
import { createSupabaseServerClient } from '../../../../lib/supabase/server';

/** POST /api/auth/logout — revoke the session and drop the merchant preference. */
export async function POST(): Promise<NextResponse> {
  return route(async () => {
    const supabase = await createSupabaseServerClient();
    await supabase.auth.signOut();
    await clearActiveMerchantCookie();
    return NextResponse.json({ ok: true });
  });
}
