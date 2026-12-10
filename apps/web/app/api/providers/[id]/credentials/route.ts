import { NextResponse } from 'next/server';

import { createVault } from '@payrata/security';

import { parseWith, readJsonBody, route } from '../../../../../lib/api';
import { notFound } from '../../../../../lib/auth/errors';
import { loadActorContext } from '../../../../../lib/auth/server';
import { providerCredentialSchema } from '../../../../../lib/auth/validation';
import {
  loadProviderConfiguration,
  rotateCredential,
} from '../../../../../lib/providers/credentials';
import { createSupabaseServerClient } from '../../../../../lib/supabase/server';

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * PUT /api/providers/:id/credentials — rotate the credential behind a
 * configured provider.
 *
 * `:id` is a `merchant_provider_configs.id`; the credential's provider and
 * environment are taken from that row, never from the request body, so a caller
 * cannot redirect a rotation at a different environment than the one the id
 * names. Creating and replacing are separate operations: this route only
 * replaces, and answers 404 when there is nothing to replace.
 *
 * Ordering (new secret created, reference moved, old secret destroyed) is the
 * service's responsibility, as are RBAC (`credentials:manage`), RLS and the
 * Vault name guard. The response carries the non-secret reference only — the
 * credential value is never echoed back, not even to the caller who supplied it.
 *
 * There is no credential input form in the UI yet (that is a later milestone);
 * this endpoint exists so the rotation contract is in place and testable.
 */
export async function PUT(request: Request, { params }: RouteParams): Promise<NextResponse> {
  return route(async () => {
    const { id } = await params;
    const context = await loadActorContext();
    const supabase = await createSupabaseServerClient();

    const configuration = await loadProviderConfiguration(supabase, id);
    if (!configuration) {
      throw notFound('No provider configuration exists for that id.');
    }

    const input = parseWith(providerCredentialSchema, await readJsonBody(request));

    const credential = await rotateCredential(
      { client: supabase, vault: createVault(supabase) },
      context,
      {
        merchantId: configuration.merchantId,
        provider: configuration.provider,
        environment: configuration.environment,
        plaintext: input.plaintext,
        keyHint: input.keyHint ?? null,
      },
    );

    return NextResponse.json({ credential });
  });
}
