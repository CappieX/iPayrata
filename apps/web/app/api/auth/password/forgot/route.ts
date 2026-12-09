import { NextResponse } from 'next/server';

import { parseWith, readJsonBody, route } from '../../../../../lib/api';
import { forgotPasswordSchema } from '../../../../../lib/auth/validation';
import { appBaseUrl } from '../../../../../lib/env';
import { createSupabaseServerClient } from '../../../../../lib/supabase/server';

/**
 * POST /api/auth/password/forgot — start the password reset flow.
 *
 * Always answers 202 with the same body. Whether an address is registered must
 * not be discoverable through this endpoint, so a provider error is swallowed
 * rather than surfaced.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return route(async () => {
    const input = parseWith(forgotPasswordSchema, await readJsonBody(request));
    const supabase = await createSupabaseServerClient();

    await supabase.auth.resetPasswordForEmail(input.email, {
      redirectTo: `${appBaseUrl()}/reset-password`,
    });

    return NextResponse.json({ ok: true }, { status: 202 });
  });
}
