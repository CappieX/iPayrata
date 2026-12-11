/**
 * Checkout credential resolution.
 *
 * The BNPL checkout and the capture endpoint both have to build a Klarna or
 * Scalapay adapter, which needs the merchant's API credential in plaintext.
 * `getCredential` (lib/providers) cannot serve them: that path requires
 * `credentials:read`, which only owner/admin hold, while the actor driving a
 * checkout or a capture holds `transaction:*` — owner/admin *or* operator. A
 * service-role client would be worse: it would bypass RLS, which is exactly the
 * property M5 established that credential access must not forfeit.
 *
 * `public.vault_read_provider_credential` (20261210180000_vault_read_for_checkout.sql)
 * is the narrow middle path. It is SECURITY DEFINER so it can reach the vault
 * schema, but it re-derives the caller's authorization from `merchant_memberships`
 * at call time and only then reads the credential for the named merchant,
 * provider and environment. {@link readProviderCredential} calls it with the
 * caller's own client, never a service-role one; the function re-checks
 * membership itself.
 *
 * The environment is not in either request body, so it comes from the merchant's
 * enabled `merchant_provider_configs` row — visible to any active member under
 * RLS, which is what lets an operator learn it. {@link resolveCheckoutCredential}
 * pairs the two: a provider with no enabled config, or one whose config has no
 * stored credential, resolves to null and is treated as "not routable".
 *
 * The plaintext returned here is used to construct a provider adapter and is
 * discarded. It must never be logged or serialized into a response.
 */
import { ENVIRONMENTS, type Environment, type PaymentProvider } from '@payrata/shared';
import type { SupabaseClient } from '@supabase/supabase-js';

import { fromDatabase, internalError } from '../auth/errors';

function toEnvironment(value: string): Environment {
  if ((ENVIRONMENTS as readonly string[]).includes(value)) {
    return value as Environment;
  }
  throw internalError(`Unsupported environment "${value}".`);
}

/** A provider credential plus the environment it belongs to, for the checkout path. */
export interface CheckoutCredential {
  environment: Environment;
  plaintext: string;
}

/**
 * The decrypted credential for a (merchant, provider, environment), or null when
 * none is stored. A blank value reads as null: an empty secret cannot be sent as
 * an API credential, so it is treated as "not configured" rather than as a key.
 *
 * @throws AppError `internal_error` when the RPC itself fails (including the
 *   RPC's own `42501` when the caller is not a member of the merchant).
 */
export async function readProviderCredential(
  client: SupabaseClient,
  merchantId: string,
  provider: PaymentProvider,
  environment: Environment,
): Promise<string | null> {
  const { data, error } = await client.rpc('vault_read_provider_credential', {
    p_merchant_id: merchantId,
    p_provider: provider,
    p_environment: environment,
  });
  if (error) {
    throw fromDatabase(error, 'Reading the provider credential');
  }
  if (typeof data !== 'string' || data.length === 0) {
    return null;
  }
  return data;
}

/** The environment of the merchant's highest-priority enabled config for a provider. */
async function loadEnabledEnvironment(
  client: SupabaseClient,
  merchantId: string,
  provider: PaymentProvider,
): Promise<Environment | null> {
  const { data, error } = await client
    .from('merchant_provider_configs')
    .select('environment')
    .eq('merchant_id', merchantId)
    .eq('provider', provider)
    .eq('is_enabled', true)
    .order('priority', { ascending: true })
    .limit(1);
  if (error) {
    throw fromDatabase(error, 'Loading the provider configuration');
  }
  const row = (data ?? [])[0] as { environment: string } | undefined;
  return row ? toEnvironment(row.environment) : null;
}

/**
 * Resolves everything needed to build a provider adapter: the environment from the
 * merchant's enabled config, and the credential from Vault. Null when the provider
 * is not enabled, or is enabled but has no stored credential — i.e. not routable.
 */
export async function resolveCheckoutCredential(
  client: SupabaseClient,
  merchantId: string,
  provider: PaymentProvider,
): Promise<CheckoutCredential | null> {
  const environment = await loadEnabledEnvironment(client, merchantId, provider);
  if (environment === null) {
    return null;
  }
  const plaintext = await readProviderCredential(client, merchantId, provider, environment);
  if (plaintext === null) {
    return null;
  }
  return { environment, plaintext };
}
