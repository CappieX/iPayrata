import { NextResponse } from 'next/server';

import { parseWith, readJsonBody, route } from '../../../../lib/api';
import { AppError, fromDatabase, notFound } from '../../../../lib/auth/errors';
import { loadActorContext, setActiveMerchantCookie } from '../../../../lib/auth/server';
import { acceptInvitationSchema } from '../../../../lib/auth/validation';
import { createSupabaseServerClient } from '../../../../lib/supabase/server';

/**
 * Maps the SQLSTATEs raised by public.accept_invitation() onto the API error
 * model. The function is the only code that decides whether an invitation is
 * acceptable; this table just translates its verdict.
 *
 *   42501 -> the caller is not the invited address (or has no profile)
 *   P0002 -> no invitation carries that token digest
 *   22023 -> the invitation exists but is not acceptable (expired, already
 *            consumed, revoked)
 */
function mapAcceptFailure(error: { code?: string; message?: string }): AppError {
  switch (error.code) {
    case 'P0002':
      return notFound('This invitation does not exist.');
    case '22023':
      return new AppError('conflict', 409, 'This invitation is no longer valid.');
    case '42501':
      return new AppError(
        'forbidden',
        403,
        'This invitation was issued to a different email address.',
      );
    default:
      return fromDatabase(error, 'Accepting the invitation');
  }
}

/**
 * POST /api/invitations/accept — turn an invitation into an active membership.
 *
 * The membership is granted by the SECURITY DEFINER routine, which reads the
 * merchant and role from the invitation row itself; the caller cannot choose
 * either. Accepting also makes the new merchant the active one.
 */
export async function POST(request: Request): Promise<NextResponse> {
  return route(async () => {
    const input = parseWith(acceptInvitationSchema, await readJsonBody(request));

    // Resolving the context first turns an anonymous call into a clean 401 and
    // guarantees an active profile exists, so a 42501 below unambiguously means
    // "wrong email address" rather than "not signed in".
    await loadActorContext();

    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase.rpc('accept_invitation', { p_token: input.token });

    if (error) {
      throw mapAcceptFailure(error);
    }

    const membership = data as { merchant_id?: string } | null;
    if (membership?.merchant_id) {
      await setActiveMerchantCookie(membership.merchant_id);
    }

    return NextResponse.json({ membership });
  });
}
