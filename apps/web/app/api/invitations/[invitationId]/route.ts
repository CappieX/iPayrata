import { NextResponse } from 'next/server';
import { z } from 'zod';

import { parseWith, route } from '../../../../lib/api';
import { conflict, fromDatabase, notFound } from '../../../../lib/auth/errors';
import { requireMerchantPermission } from '../../../../lib/auth/guard';
import { loadActorContext } from '../../../../lib/auth/server';
import { createSupabaseServerClient } from '../../../../lib/supabase/server';

interface RouteParams {
  params: Promise<{ invitationId: string }>;
}

const uuidSchema = z.uuid();

/**
 * DELETE /api/invitations/:invitationId — revoke a pending invitation.
 *
 * The invitation is only ever matched by id; the merchant that owns it is
 * read from the row and the caller's role in *that* merchant is what is
 * checked, so an id from another tenant cannot be revoked.
 */
export async function DELETE(_request: Request, { params }: RouteParams): Promise<NextResponse> {
  return route(async () => {
    const { invitationId: rawInvitationId } = await params;
    const invitationId = parseWith(uuidSchema, rawInvitationId);

    const context = await loadActorContext();
    const supabase = await createSupabaseServerClient();

    const { data: existing, error: readError } = await supabase
      .from('invitations')
      .select('id, merchant_id, status')
      .eq('id', invitationId)
      .maybeSingle();

    if (readError) {
      throw fromDatabase(readError, 'Loading the invitation');
    }
    if (!existing) {
      throw notFound('This invitation does not exist.');
    }

    const invitation = existing as { id: string; merchant_id: string; status: string };
    requireMerchantPermission(context, invitation.merchant_id, 'membership:manage');

    if (invitation.status !== 'pending') {
      throw conflict('Only a pending invitation can be revoked.');
    }

    const { data: revoked, error: revokeError } = await supabase
      .from('invitations')
      .update({ status: 'revoked' })
      .eq('id', invitationId)
      .eq('status', 'pending')
      .select('id, email, role, status, expires_at')
      .maybeSingle();

    if (revokeError) {
      throw fromDatabase(revokeError, 'Revoking the invitation');
    }
    if (!revoked) {
      // The row stopped being 'pending' between the read and the write.
      throw conflict('This invitation is no longer pending.');
    }

    await supabase.rpc('log_audit_event', {
      p_merchant_id: invitation.merchant_id,
      p_action: 'invitation.revoked',
      p_entity_type: 'invitation',
      p_entity_id: invitation.id,
      p_metadata: {},
    });

    return NextResponse.json({ invitation: revoked });
  });
}
