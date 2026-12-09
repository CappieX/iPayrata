import { NextResponse } from 'next/server';

import { parseWith, readJsonBody, route } from '../../../../lib/api';
import { AppError } from '../../../../lib/auth/errors';
import { signupSchema } from '../../../../lib/auth/validation';
import { createSupabaseServerClient } from '../../../../lib/supabase/server';

/**
 * POST /api/auth/signup — create an account.
 *
 * The `public.users` profile row is created by the auth.users insert trigger
 * (20261210120000_auth_user_sync.sql), not by this handler. That keeps the
 * profile a projection of the credential store, so the two can never drift.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return route(async () => {
    const input = parseWith(signupSchema, await readJsonBody(request));
    const supabase = await createSupabaseServerClient();

    const { data, error } = await supabase.auth.signUp({
      email: input.email,
      password: input.password,
      ...(input.fullName ? { options: { data: { full_name: input.fullName } } } : {}),
    });

    if (error) {
      // Auth messages here ("User already registered", "Password should be at
      // least N characters") are user-actionable, unlike database text.
      throw new AppError('validation_error', 400, error.message);
    }

    return NextResponse.json(
      {
        user: data.user ? { id: data.user.id, email: data.user.email } : null,
        requiresEmailConfirmation: data.session === null,
      },
      { status: 201 },
    );
  });
}
