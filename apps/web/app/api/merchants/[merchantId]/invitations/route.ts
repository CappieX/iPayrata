import { NextResponse } from 'next/server';

import { parseWith, readJsonBody, route } from '../../../../../lib/api';
import { fromDatabase } from '../../../../../lib/auth/errors';
import { requireMerchantPermission } from '../../../../../lib/auth/guard';
import { generateInvitationToken, invitationExpiresAt } from '../../../../../lib/auth/invitations';
import { loadActorContext } from '../../../../../lib/auth/server';
import { createInvitationSchema } from '../../../../../lib/auth/validation';
import { appBaseUrl } from '../../../../../lib/env';
import { createSupabaseServerClient } from '../../../../../lib/supabase/server';

interface RouteParams {
  params: Promise<{ merchantId: string }>;
}

/** GET /api/merchants/:merchantId/invitations — the merchant's invitations. */
export async function GET(_request: Request, { params }: RouteParams): Promise<NextResponse> {
  return route(async () => {
    const { merchantId } = await params;
    const context = await loadActorContext();
    requireMerchantPermission(context, merchantId, 'membership:read');

    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase
      .from('invitations')
      .select('id, email, role, status, expires_at, created_at')
      .eq('merchant_id', merchantId)
      .order('created_at', { ascending: false });

    if (error) {
      throw fromDatabase(error, 'Loading invitations');
    }

    return NextResponse.json({ invitations: data ?? [] });
  });
}

/**
 * POST /api/merchants/:merchantId/invitations — invite someone.
 *
 * The raw token is returned exactly once and never persisted: the
 * `invitations.token` column stores the SHA-256 digest.
 */
export async function POST(request: Request, { params }: RouteParams): Promise<NextResponse> {
  return route(async () => {
    const { merchantId } = await params;
    const context = await loadActorContext();
    requireMerchantPermission(context, merchantId, 'membership:manage');

    const input = parseWith(createInvitationSchema, await readJsonBody(request));
    const { token, tokenHash } = generateInvitationToken();

    const supabase = await createSupabaseServerClient();
    const { data, error } = await supabase
      .from('invitations')
      .insert({
        merchant_id: merchantId,
        email: input.email,
        role: input.role,
        token: tokenHash,
        invited_by: context.userId,
        expires_at: invitationExpiresAt(),
      })
      .select('id, email, role, status, expires_at')
      .single();

    if (error) {
      throw fromDatabase(error, 'Creating the invitation');
    }

    const invitation = data as {
      id: string;
      email: string;
      role: string;
      status: string;
      expires_at: string;
    };

    await supabase.rpc('log_audit_event', {
      p_merchant_id: merchantId,
      p_action: 'invitation.created',
      p_entity_type: 'invitation',
      p_entity_id: invitation.id,
      p_metadata: { email: input.email, role: input.role },
    });

    // Stands in for the transactional e-mail that a later milestone will send.
    // The accept URL is logged, never stored.
    console.info(
      `[invitations] stub email to ${input.email}: ${appBaseUrl()}/accept-invitation?token=${token}`,
    );

    return NextResponse.json({ invitation, token }, { status: 201 });
  });
}
