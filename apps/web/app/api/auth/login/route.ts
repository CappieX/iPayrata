import { NextResponse } from 'next/server';

import { parseWith, readJsonBody, route } from '../../../../lib/api';
import { AppError } from '../../../../lib/auth/errors';
import { clearActiveMerchantCookie } from '../../../../lib/auth/server';
import { loginSchema } from '../../../../lib/auth/validation';
import { createSupabaseServerClient } from '../../../../lib/supabase/server';

/**
 * POST /api/auth/login — exchange credentials for a session.
 *
 * Session cookies are written by `@supabase/ssr` through the server client, so
 * the tokens never touch client-side JavaScript.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return route(async () => {
    const input = parseWith(loginSchema, await readJsonBody(request));
    const supabase = await createSupabaseServerClient();

    const { data, error } = await supabase.auth.signInWithPassword({
      email: input.email,
      password: input.password,
    });

    if (error || !data.user) {
      // Deliberately uniform: never reveal whether the address exists.
      throw new AppError('unauthenticated', 401, 'Invalid email or password.');
    }

    // A merchant preference stored by a previous session must not carry over.
    // (It would be re-validated against this user's memberships anyway; clearing
    // it just avoids a surprising default.)
    await clearActiveMerchantCookie();

    return NextResponse.json({ user: { id: data.user.id, email: data.user.email } });
  });
}
