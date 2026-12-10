/**
 * Provider credential storage.
 *
 * Credentials never live in a tenant table: `public.provider_credentials` stores
 * only a *reference* (`vault_secret_id`) plus non-sensitive metadata, and the
 * secret material is encrypted in Supabase Vault (see @payrata/security's Vault
 * wrapper). This module is the only place that moves between the two.
 *
 * Three independent gates protect every operation:
 *
 *   1. `requireMerchantPermission(...)` — the caller's live membership must hold
 *      the capability. A caller who is not an active member of the merchant gets
 *      `merchant_access_denied`; a member whose role lacks the capability gets
 *      `forbidden`. (The user-facing name for the capability is "provider
 *      management"; in the RBAC catalogue it is `credentials:manage` /
 *      `credentials:read` — there is no `provider:manage` permission.)
 *   2. RLS on `provider_credentials` — the reads and writes below go through the
 *      caller's own client, so the database independently refuses another
 *      tenant's rows (owner/admin only, per 20261209161806_rls_policies.sql).
 *   3. The Vault wrapper's database-side guard — the secret name encodes the
 *      merchant, and the RPC refuses unless the caller is an owner/admin of it.
 *
 * Plaintext handling: `getCredential` is the only function that yields a secret
 * value. It exists for server-side callers (the connection test, and later the
 * provider adapters); its result must never be serialized into a response.
 */
import {
  ENVIRONMENTS,
  PAYMENT_PROVIDERS,
  type Environment,
  type PaymentProvider,
} from '@payrata/shared';
import type { Vault } from '@payrata/security';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { ActorContext } from '../auth/context';
import { conflict, fromDatabase, internalError, notFound } from '../auth/errors';
import { requireMerchantPermission } from '../auth/guard';

/** Capability required to read credential metadata / load a secret (server-side). */
export const CREDENTIAL_READ_PERMISSION = 'credentials:read';
/** Capability required to create or rotate a credential. */
export const CREDENTIAL_MANAGE_PERMISSION = 'credentials:manage';

const CREDENTIAL_COLUMNS =
  'id, merchant_id, provider, environment, vault_secret_id, key_hint, last_rotated_at, created_at';

/** Non-secret description of a stored credential. */
export interface CredentialReference {
  id: string;
  merchantId: string;
  provider: PaymentProvider;
  environment: Environment;
  /** Where the encrypted material lives. Safe to display; it is not the secret. */
  vaultSecretId: string;
  keyHint: string | null;
  lastRotatedAt: string | null;
  createdAt: string;
}

/** A reference plus the decrypted value. Server-side use only. */
export interface LoadedCredential {
  reference: CredentialReference;
  /** The decrypted secret, or null when the Vault entry is gone. */
  plaintext: string | null;
}

export interface CredentialLocator {
  merchantId: string;
  provider: PaymentProvider;
  environment: Environment;
}

export interface StoreCredentialInput extends CredentialLocator {
  plaintext: string;
  /**
   * Optional, non-sensitive label shown in the UI (e.g. "sandbox key A"). It is
   * supplied by the caller and never derived from the secret: this service does
   * not store any fragment of the plaintext.
   */
  keyHint?: string | null;
}

/** A provider configuration row (no secret material involved). */
export interface ProviderConfiguration {
  id: string;
  merchantId: string;
  provider: PaymentProvider;
  environment: Environment;
  isEnabled: boolean;
  priority: number;
}

/** A provider configuration plus whether a credential is installed for it. */
export interface ProviderStatus extends ProviderConfiguration {
  credential: {
    keyHint: string | null;
    lastRotatedAt: string | null;
  } | null;
}

export interface CredentialServiceDeps {
  /** The caller's own client, so RLS applies. Never a service-role client. */
  client: SupabaseClient;
  /** Bound Vault wrapper. */
  vault: Vault;
}

interface CredentialRow {
  id: string;
  merchant_id: string;
  provider: string;
  environment: string;
  vault_secret_id: string;
  key_hint: string | null;
  last_rotated_at: string | null;
  created_at: string;
}

interface ConfigurationRow {
  id: string;
  merchant_id: string;
  provider: string;
  environment: string;
  is_enabled: boolean;
  priority: number;
}

function toProvider(value: string): PaymentProvider {
  if ((PAYMENT_PROVIDERS as readonly string[]).includes(value)) {
    return value as PaymentProvider;
  }
  throw internalError(`Unsupported payment provider "${value}".`);
}

function toEnvironment(value: string): Environment {
  if ((ENVIRONMENTS as readonly string[]).includes(value)) {
    return value as Environment;
  }
  throw internalError(`Unsupported environment "${value}".`);
}

function toReference(row: CredentialRow): CredentialReference {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    provider: toProvider(row.provider),
    environment: toEnvironment(row.environment),
    vaultSecretId: row.vault_secret_id,
    keyHint: row.key_hint,
    lastRotatedAt: row.last_rotated_at,
    createdAt: row.created_at,
  };
}

function toConfiguration(row: ConfigurationRow): ProviderConfiguration {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    provider: toProvider(row.provider),
    environment: toEnvironment(row.environment),
    isEnabled: row.is_enabled,
    priority: row.priority,
  };
}

async function findCredentialRow(
  client: SupabaseClient,
  locator: CredentialLocator,
): Promise<CredentialRow | null> {
  const { data, error } = await client
    .from('provider_credentials')
    .select(CREDENTIAL_COLUMNS)
    .eq('merchant_id', locator.merchantId)
    .eq('provider', locator.provider)
    .eq('environment', locator.environment)
    .maybeSingle();

  if (error) {
    throw fromDatabase(error, 'Loading the provider credential');
  }
  return (data as CredentialRow | null) ?? null;
}

/**
 * Appends to the audit trail.
 *
 * Auditing is secondary to the operation it records — the operation has already
 * committed by the time this runs — so a failure is reported (without any secret
 * material) rather than turned into an error the caller would read as "the
 * operation did not happen".
 *
 * `metadata` must never contain secret material: audit rows are readable by
 * merchant members holding `audit:read`.
 */
export async function recordProviderAuditEvent(
  client: SupabaseClient,
  merchantId: string,
  action: string,
  entityType: string,
  entityId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  const { error } = await client.rpc('log_audit_event', {
    p_merchant_id: merchantId,
    p_action: action,
    p_entity_type: entityType,
    p_entity_id: entityId,
    p_metadata: metadata,
  });
  if (error) {
    console.error(
      `[providers] audit event "${action}" failed: ${error.message ?? 'unknown error'}`,
    );
  }
}

/**
 * Encrypts `plaintext` into Vault and records the reference.
 *
 * Fails with 409 when a credential already exists for the triple — rotation is
 * the explicit operation for replacing one. The secret is only created after
 * that check, and is removed again if the row insert fails, so a rejected store
 * never leaves an orphan in Vault.
 */
export async function storeCredential(
  deps: CredentialServiceDeps,
  context: ActorContext,
  input: StoreCredentialInput,
): Promise<CredentialReference> {
  requireMerchantPermission(context, input.merchantId, CREDENTIAL_MANAGE_PERMISSION);

  if (await findCredentialRow(deps.client, input)) {
    throw conflict(
      `A ${input.provider} credential already exists for this merchant in ${input.environment}. Rotate it instead.`,
    );
  }

  const vaultSecretId = await deps.vault.createSecret(
    input.merchantId,
    input.provider,
    input.environment,
    input.plaintext,
  );

  const { data, error } = await deps.client
    .from('provider_credentials')
    .insert({
      merchant_id: input.merchantId,
      provider: input.provider,
      environment: input.environment,
      vault_secret_id: vaultSecretId,
      key_hint: input.keyHint ?? null,
      created_by: context.userId,
    })
    .select(CREDENTIAL_COLUMNS)
    .single();

  if (error) {
    // Roll the Vault entry back so a failed store leaves nothing behind.
    await deps.vault.deleteSecret(vaultSecretId).catch(() => false);
    throw fromDatabase(error, 'Storing the provider credential');
  }

  const reference = toReference(data as CredentialRow);
  await recordProviderAuditEvent(
    deps.client,
    input.merchantId,
    'provider.credential_stored',
    'provider_credential',
    reference.id,
    {
      provider: reference.provider,
      environment: reference.environment,
      vault_secret_id: reference.vaultSecretId,
      key_hint: reference.keyHint,
    },
  );
  return reference;
}

/**
 * Loads a credential, decrypting it from Vault. Server-side only.
 *
 * Returns null when no credential is configured. `plaintext` is null when the
 * reference exists but the Vault entry does not — the caller must treat that as
 * "not testable" rather than as a valid credential.
 */
export async function getCredential(
  deps: CredentialServiceDeps,
  context: ActorContext,
  locator: CredentialLocator,
): Promise<LoadedCredential | null> {
  requireMerchantPermission(context, locator.merchantId, CREDENTIAL_READ_PERMISSION);

  const row = await findCredentialRow(deps.client, locator);
  if (!row) {
    return null;
  }

  const reference = toReference(row);
  const plaintext = await deps.vault.readSecret(reference.vaultSecretId);
  return { reference, plaintext };
}

/**
 * Replaces the secret behind an existing credential.
 *
 * Ordering matters and is deliberate: the replacement is created first, the
 * stored reference is moved, and only then is the superseded secret destroyed.
 * Destroying it earlier would leave the reference pointing at a secret that no
 * longer exists if the row update failed.
 */
export async function rotateCredential(
  deps: CredentialServiceDeps,
  context: ActorContext,
  input: StoreCredentialInput,
): Promise<CredentialReference> {
  requireMerchantPermission(context, input.merchantId, CREDENTIAL_MANAGE_PERMISSION);

  const row = await findCredentialRow(deps.client, input);
  if (!row) {
    throw notFound('No credential is configured for this merchant, provider and environment.');
  }
  const previous = toReference(row);

  const newVaultSecretId = await deps.vault.rotateSecret(previous.vaultSecretId, input.plaintext);

  const { data, error } = await deps.client
    .from('provider_credentials')
    .update({
      vault_secret_id: newVaultSecretId,
      key_hint: input.keyHint ?? previous.keyHint,
      last_rotated_at: new Date().toISOString(),
    })
    .eq('id', previous.id)
    .select(CREDENTIAL_COLUMNS)
    .single();

  if (error) {
    await deps.vault.deleteSecret(newVaultSecretId).catch(() => false);
    throw fromDatabase(error, 'Rotating the provider credential');
  }

  // Only now is the superseded secret unreferenced.
  await deps.vault.deleteSecret(previous.vaultSecretId);

  const reference = toReference(data as CredentialRow);
  await recordProviderAuditEvent(
    deps.client,
    input.merchantId,
    'provider.credential_rotated',
    'provider_credential',
    reference.id,
    {
      provider: reference.provider,
      environment: reference.environment,
      vault_secret_id: reference.vaultSecretId,
      previous_vault_secret_id: previous.vaultSecretId,
      key_hint: reference.keyHint,
    },
  );
  return reference;
}

/** Loads a single provider configuration by id (RLS-scoped). Null when absent. */
export async function loadProviderConfiguration(
  client: SupabaseClient,
  configurationId: string,
): Promise<ProviderConfiguration | null> {
  const { data, error } = await client
    .from('merchant_provider_configs')
    .select('id, merchant_id, provider, environment, is_enabled, priority')
    .eq('id', configurationId)
    .maybeSingle();

  if (error) {
    throw fromDatabase(error, 'Loading the provider configuration');
  }
  return data ? toConfiguration(data as ConfigurationRow) : null;
}

/**
 * The merchant's provider configurations, each annotated with whether a
 * credential is installed. Credential metadata is only visible to roles RLS
 * allows to see `provider_credentials` (owner/admin); for anyone else the
 * credential simply reads as absent.
 */
export async function listProviderStatuses(
  client: SupabaseClient,
  merchantId: string,
  environment?: Environment,
): Promise<ProviderStatus[]> {
  let query = client
    .from('merchant_provider_configs')
    .select('id, merchant_id, provider, environment, is_enabled, priority')
    .eq('merchant_id', merchantId);
  if (environment) {
    query = query.eq('environment', environment);
  }
  const { data, error } = await query.order('provider').order('environment');
  if (error) {
    throw fromDatabase(error, 'Loading the provider configurations');
  }

  const configurations = ((data ?? []) as ConfigurationRow[]).map(toConfiguration);
  if (configurations.length === 0) {
    return [];
  }

  const { data: credentialRows, error: credentialError } = await client
    .from('provider_credentials')
    .select('provider, environment, key_hint, last_rotated_at')
    .eq('merchant_id', merchantId);
  if (credentialError) {
    throw fromDatabase(credentialError, 'Loading the provider credentials');
  }

  const byTriple = new Map<string, { keyHint: string | null; lastRotatedAt: string | null }>();
  for (const row of (credentialRows ?? []) as {
    provider: string;
    environment: string;
    key_hint: string | null;
    last_rotated_at: string | null;
  }[]) {
    byTriple.set(`${row.provider}:${row.environment}`, {
      keyHint: row.key_hint,
      lastRotatedAt: row.last_rotated_at,
    });
  }

  return configurations.map((configuration) => ({
    ...configuration,
    credential: byTriple.get(`${configuration.provider}:${configuration.environment}`) ?? null,
  }));
}
