import { NextResponse } from 'next/server';

import { createVault } from '@payrata/security';

import { route } from '../../../../../lib/api';
import { notFound } from '../../../../../lib/auth/errors';
import { loadActorContext } from '../../../../../lib/auth/server';
import { testProviderConnection } from '../../../../../lib/providers/connection-test';
import {
  getCredential,
  loadProviderConfiguration,
  recordProviderAuditEvent,
} from '../../../../../lib/providers/credentials';
import { createSupabaseServerClient } from '../../../../../lib/supabase/server';

interface RouteParams {
  params: Promise<{ id: string }>;
}

/**
 * POST /api/providers/:id/test — run the connection test for one configured
 * provider.
 *
 * `:id` is a `merchant_provider_configs.id`, i.e. a (merchant, provider,
 * environment) triple. Reading it through the caller's own client means RLS
 * decides visibility: another merchant's configuration is indistinguishable from
 * a non-existent one, so the route answers 404 rather than leaking its existence.
 *
 * The credential is decrypted server-side and handed to
 * `testProviderConnection`. For Klarna that makes one authenticated sandbox call
 * (`KlarnaAdapter.ping`); for Scalapay it is still a shape check, as M7 owns
 * that adapter. Either way only the verdict leaves the server, never the secret.
 * `provider_credentials` is readable by owners/admins, so a member holding
 * `credentials:read` with a lower-ranking role would already have been refused by
 * RLS — the service refuses them explicitly with 403 before that point.
 */
export async function POST(_request: Request, { params }: RouteParams): Promise<NextResponse> {
  return route(async () => {
    const { id } = await params;
    const context = await loadActorContext();
    const supabase = await createSupabaseServerClient();

    const configuration = await loadProviderConfiguration(supabase, id);
    if (!configuration) {
      throw notFound('No provider configuration exists for that id.');
    }

    const credential = await getCredential(
      { client: supabase, vault: createVault(supabase) },
      context,
      {
        merchantId: configuration.merchantId,
        provider: configuration.provider,
        environment: configuration.environment,
      },
    );

    const result = await testProviderConnection({
      provider: configuration.provider,
      environment: configuration.environment,
      plaintext: credential?.plaintext ?? null,
    });

    // TODO: integration test for connection_tested audit event in the route.
    // This event cannot be asserted in isolation because `loadActorContext`
    // resolves the actor through `next/headers`; the M6 integration suite closes
    // it by driving this route over HTTP (Supertest or Playwright).
    await recordProviderAuditEvent(
      supabase,
      configuration.merchantId,
      'provider.connection_tested',
      'merchant_provider_config',
      configuration.id,
      {
        provider: configuration.provider,
        environment: configuration.environment,
        ok: result.ok,
        reason: result.reason,
        error: result.error,
      },
    );

    // Note the absence of any credential field in this body.
    return NextResponse.json({
      configuration_id: configuration.id,
      provider: configuration.provider,
      environment: configuration.environment,
      credential_configured: credential !== null,
      ok: result.ok,
      latency_ms: result.latency_ms,
      reason: result.reason,
      error: result.error,
      note: result.note,
    });
  });
}
