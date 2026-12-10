/**
 * M5 + M6 integration suite — provider credential storage in Supabase Vault, and
 * the connection test, against the live Supabase project.
 *
 * These tests hit a real database because the properties M5 claims are
 * properties of the database interaction:
 *
 *   * a stored credential leaves a Vault reference in `provider_credentials`
 *     and nothing else — the plaintext is not in any tenant column,
 *   * the secret name encodes the owning merchant, and the SECURITY DEFINER
 *     wrappers refuse to read, name or delete it for anyone else,
 *   * RLS independently hides another tenant's `provider_credentials` row, and
 *   * rotation moves the reference, destroys the superseded secret in Vault and
 *     appends an audit event naming both ids.
 *
 * M6 adds one live-network assertion: with a placeholder `<username>:<password>`
 * Klarna credential stored, `testProviderConnection` reaches Klarna's sandbox and
 * reports `ok: false, reason: 'no real credentials'`. That case therefore needs
 * outbound HTTPS to `api.playground.klarna.com`; the `ok: true` branch needs real
 * sandbox keys and is skipped unless `KLARNA_SANDBOX_USERNAME` and
 * `KLARNA_SANDBOX_PASSWORD` are present.
 *
 * M7 adds the Scalapay twin: a Scalapay credential (a single Bearer API key) is
 * stored the same way, and the placeholder key reaches Scalapay's sandbox and
 * reports `no real credentials`; the `ok: true` branch needs a real
 * `SCALAPAY_SANDBOX_API_KEY`.
 *
 * `provider.connection_tested` — the last untested M5 seam — is asserted by
 * tests/integration/provider-connection-http.test.ts, which drives this route
 * over HTTP against a spawned `next start`. It cannot be asserted here because
 * the Route Handler resolves its actor through `next/headers` and so has no
 * request scope in-process.
 *
 * Fixtures are created with the service-role key and removed in `afterAll`.
 * Vault secrets are destroyed through each fixture owner's own client, because
 * the wrappers authorise on `auth.uid()` — the service role has no claim to the
 * merchant and is deliberately not accepted as its owner.
 */
import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createVault, type Vault } from '@payrata/security';
import type { MerchantTrack } from '@payrata/shared';

import { resolveActorContext, type ActorContext } from '../../lib/auth/context';
import { testProviderConnection } from '../../lib/providers/connection-test';
import {
  getCredential,
  listProviderStatuses,
  loadProviderConfiguration,
  rotateCredential,
  storeCredential,
  type CredentialServiceDeps,
} from '../../lib/providers/credentials';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? '';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';

const CAN_RUN = SUPABASE_URL !== '' && SUPABASE_ANON_KEY !== '' && SERVICE_ROLE_KEY !== '';

/**
 * Placeholder Klarna credentials in the stored `<username>:<password>` shape.
 * They are deliberately not real keys, so the Klarna connection test must report
 * `no real credentials` against the live sandbox.
 */
const PLAINTEXT_V1 = 'pk_test_m5_klarna_a1b2c3d4:shared_secret_v1';
const PLAINTEXT_V2 = 'pk_test_m5_klarna_e5f6a7b8:shared_secret_v2';

/** Real sandbox keys, when supplied, unlock the `ok: true` branch. */
const KLARNA_SANDBOX_USERNAME = process.env.KLARNA_SANDBOX_USERNAME ?? '';
const KLARNA_SANDBOX_PASSWORD = process.env.KLARNA_SANDBOX_PASSWORD ?? '';
const HAS_KLARNA_KEYS = KLARNA_SANDBOX_USERNAME !== '' && KLARNA_SANDBOX_PASSWORD !== '';

/**
 * Placeholder Scalapay key (a single Bearer API key, not a `<username>:<secret>`
 * pair). Deliberately not real, so the Scalapay connection test must report
 * `no real credentials` against the live sandbox.
 */
const SCALAPAY_PLAINTEXT = 'sp_sandbox_key_m7_placeholder_a1b2c3d4';

/** Real Scalapay sandbox key, when supplied, unlocks the `ok: true` branch. */
const SCALAPAY_SANDBOX_API_KEY = process.env.SCALAPAY_SANDBOX_API_KEY ?? '';
const HAS_SCALAPAY_KEYS = SCALAPAY_SANDBOX_API_KEY !== '';

function assertDefined<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) {
    throw new Error(message);
  }
  return value;
}

function anonClient(): SupabaseClient {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

const admin = CAN_RUN
  ? createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : null;

function adminClient(): SupabaseClient {
  return assertDefined(admin, 'service-role client is not configured');
}

interface TestUser {
  email: string;
  password: string;
  userId: string;
}

interface Fixture {
  label: string;
  merchantId: string;
  user: TestUser;
  client: SupabaseClient;
  vault: Vault;
  context: ActorContext;
  configurationId: string;
}

const fixtures: Fixture[] = [];
const createdUserIds: string[] = [];

async function createUser(label: string): Promise<TestUser> {
  const email = `payrata.m5.${Date.now()}.${randomUUID().slice(0, 8)}@gmail.com`;
  const password = 'M5-integration-password-91af';

  const { data, error } = await adminClient().auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: label },
  });
  if (error) {
    throw new Error(`creating the fixture user failed: ${error.message}`);
  }
  const user = assertDefined(data.user, 'the Auth admin API returned no user');
  createdUserIds.push(user.id);
  return { email, password, userId: user.id };
}

async function createMerchant(label: string, track: MerchantTrack): Promise<string> {
  const { data, error } = await adminClient()
    .from('merchants')
    .insert({
      legal_name: `${label} Srl`,
      trading_name: label,
      country: 'IT',
      contact_email: `${label.toLowerCase().replace(/\s+/g, '.')}@example.com`,
      track,
    })
    .select('id')
    .single();
  if (error) {
    throw new Error(`creating merchant "${label}" failed: ${error.message}`);
  }
  return assertDefined((data as { id: string } | null)?.id, 'merchant insert returned no id');
}

async function createConfiguration(
  merchantId: string,
  provider: string,
  environment: string,
): Promise<string> {
  const { data, error } = await adminClient()
    .from('merchant_provider_configs')
    .insert({
      merchant_id: merchantId,
      provider,
      environment,
      is_enabled: true,
      priority: 10,
    })
    .select('id')
    .single();
  if (error) {
    throw new Error(`creating the provider configuration failed: ${error.message}`);
  }
  return assertDefined((data as { id: string } | null)?.id, 'configuration insert returned no id');
}

async function signInAs(user: TestUser): Promise<SupabaseClient> {
  const client = anonClient();
  const { error } = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (error) {
    throw new Error(`sign-in failed for ${user.email}: ${error.message}`);
  }
  return client;
}

async function buildFixture(label: string, provider = 'klarna'): Promise<Fixture> {
  const user = await createUser(label);
  const merchantId = await createMerchant(label, 'direct_orchestrator');

  const { error } = await adminClient()
    .from('merchant_memberships')
    .insert({
      merchant_id: merchantId,
      user_id: user.userId,
      role: 'owner',
      status: 'active',
      joined_at: new Date(Date.now() - 60_000).toISOString(),
    });
  if (error) {
    throw new Error(`creating the membership failed: ${error.message}`);
  }

  const configurationId = await createConfiguration(merchantId, provider, 'sandbox');
  const client = await signInAs(user);
  const fixture: Fixture = {
    label,
    merchantId,
    user,
    client,
    vault: createVault(client),
    context: await resolveActorContext(client),
    configurationId,
  };
  fixtures.push(fixture);
  return fixture;
}

function depsFor(fixture: Fixture): CredentialServiceDeps {
  return { client: fixture.client, vault: fixture.vault };
}

/** `payrata/{merchant_id}/{provider}/{environment}/{uuid}` */
function secretNamePattern(merchantId: string, provider: string, environment: string): RegExp {
  return new RegExp(
    `^payrata/${merchantId}/${provider}/${environment}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
  );
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe.skipIf(!CAN_RUN)('M5 provider credentials in Vault (live Supabase)', () => {
  let merchantA: Fixture;
  let merchantB: Fixture;
  let scalapayMerchant: Fixture;

  /** State threaded between scenarios, in execution order. */
  let firstSecretId = '';
  let rotatedSecretId = '';
  let credentialId = '';

  beforeAll(async () => {
    merchantA = await buildFixture('M5 A');
    merchantB = await buildFixture('M5 B');
    scalapayMerchant = await buildFixture('M7 Scalapay', 'scalapay');
  });

  afterAll(async () => {
    // Destroy Vault entries first: the wrappers authorise against live
    // membership, which the merchant delete below cascades away.
    for (const fixture of fixtures) {
      const { data } = await adminClient()
        .from('provider_credentials')
        .select('vault_secret_id')
        .eq('merchant_id', fixture.merchantId);
      for (const row of (data ?? []) as { vault_secret_id: string }[]) {
        await fixture.vault.deleteSecret(row.vault_secret_id).catch(() => false);
      }
      await adminClient().from('merchants').delete().eq('id', fixture.merchantId);
    }
    for (const userId of createdUserIds) {
      await adminClient().auth.admin.deleteUser(userId);
    }
  });

  describe('authorization happens before any I/O', () => {
    it('denies a store aimed at a merchant the actor does not belong to', async () => {
      await expect(
        storeCredential(depsFor(merchantB), merchantB.context, {
          merchantId: merchantA.merchantId,
          provider: 'klarna',
          environment: 'sandbox',
          plaintext: PLAINTEXT_V1,
        }),
      ).rejects.toMatchObject({ code: 'merchant_access_denied', status: 403 });

      // The refusal happened before the secret was created.
      const { data } = await adminClient()
        .from('provider_credentials')
        .select('id')
        .eq('merchant_id', merchantA.merchantId);
      expect(data).toEqual([]);
    });

    it('denies read and rotation for a merchant the actor does not belong to', async () => {
      const locator = {
        merchantId: merchantA.merchantId,
        provider: 'klarna' as const,
        environment: 'sandbox' as const,
      };

      await expect(
        getCredential(depsFor(merchantB), merchantB.context, locator),
      ).rejects.toMatchObject({ code: 'merchant_access_denied', status: 403 });

      await expect(
        rotateCredential(depsFor(merchantB), merchantB.context, {
          ...locator,
          plaintext: PLAINTEXT_V2,
        }),
      ).rejects.toMatchObject({ code: 'merchant_access_denied', status: 403 });
    });
  });

  describe('store -> read -> connection test', () => {
    it('stores a credential and keeps only a Vault reference in the tenant table', async () => {
      const reference = await storeCredential(depsFor(merchantA), merchantA.context, {
        merchantId: merchantA.merchantId,
        provider: 'klarna',
        environment: 'sandbox',
        plaintext: PLAINTEXT_V1,
        keyHint: 'sandbox key A',
      });

      expect(reference.merchantId).toBe(merchantA.merchantId);
      expect(reference.environment).toBe('sandbox');
      expect(reference.vaultSecretId).toMatch(UUID_PATTERN);
      expect(reference.keyHint).toBe('sandbox key A');
      // The returned reference is safe to hand to a client.
      expect(JSON.stringify(reference)).not.toContain(PLAINTEXT_V1);

      credentialId = reference.id;
      firstSecretId = reference.vaultSecretId;

      const { data, error } = await adminClient()
        .from('provider_credentials')
        .select('*')
        .eq('id', credentialId)
        .single();
      expect(error).toBeNull();
      const row = assertDefined(data as Record<string, unknown> | null, 'no credential row stored');

      expect(row.vault_secret_id).toBe(firstSecretId);
      expect(row.created_by).toBe(merchantA.user.userId);
      // Nothing in the row carries the secret material.
      expect(JSON.stringify(row)).not.toContain(PLAINTEXT_V1);
    });

    it('names the Vault secret per the convention and reads it back', async () => {
      const name = await merchantA.vault.secretName(firstSecretId);
      expect(name).toMatch(secretNamePattern(merchantA.merchantId, 'klarna', 'sandbox'));

      const loaded = assertDefined(
        await getCredential(depsFor(merchantA), merchantA.context, {
          merchantId: merchantA.merchantId,
          provider: 'klarna',
          environment: 'sandbox',
        }),
        'the credential was not loadable after storing it',
      );
      expect(loaded.plaintext).toBe(PLAINTEXT_V1);
      expect(loaded.reference.vaultSecretId).toBe(firstSecretId);
    });

    it('refuses a second store for the same triple (rotation is the explicit path)', async () => {
      await expect(
        storeCredential(depsFor(merchantA), merchantA.context, {
          merchantId: merchantA.merchantId,
          provider: 'klarna',
          environment: 'sandbox',
          plaintext: PLAINTEXT_V2,
        }),
      ).rejects.toMatchObject({ code: 'conflict', status: 409 });
    });

    it('reaches the Klarna sandbox and reports the placeholder key as not real', async () => {
      const loaded = assertDefined(
        await getCredential(depsFor(merchantA), merchantA.context, {
          merchantId: merchantA.merchantId,
          provider: 'klarna',
          environment: 'sandbox',
        }),
        'expected a stored credential',
      );

      // Live call to https://api.playground.klarna.com: the placeholder key is
      // rejected with 401, which the adapter reports as `no real credentials`.
      const result = await testProviderConnection({
        provider: 'klarna',
        environment: 'sandbox',
        plaintext: loaded.plaintext,
      });

      expect(result.ok).toBe(false);
      expect(result.reason).toBe('no real credentials');
      expect(result.latency_ms).toBeGreaterThanOrEqual(0);
      // No secret material, and no echo of the credential, in the result.
      expect(JSON.stringify(result)).not.toContain(PLAINTEXT_V1);
    });

    it('reports the configuration with its credential metadata', async () => {
      const statuses = await listProviderStatuses(
        merchantA.client,
        merchantA.merchantId,
        'sandbox',
      );
      expect(statuses).toHaveLength(1);
      expect(statuses[0]?.id).toBe(merchantA.configurationId);
      expect(statuses[0]?.credential?.keyHint).toBe('sandbox key A');

      // The environment filter is applied server-side, not in the UI.
      expect(
        await listProviderStatuses(merchantA.client, merchantA.merchantId, 'production'),
      ).toEqual([]);
    });
  });

  describe('cross-merchant isolation', () => {
    it('hides the other merchant credential through RLS', async () => {
      const { data, error } = await merchantB.client
        .from('provider_credentials')
        .select('id, merchant_id')
        .eq('merchant_id', merchantA.merchantId);
      expect(error).toBeNull();
      expect(data).toEqual([]);
    });

    it('hides the other merchant provider configuration through RLS', async () => {
      expect(
        await loadProviderConfiguration(merchantB.client, merchantA.configurationId),
      ).toBeNull();
    });

    it('refuses name, read and delete of the other merchant secret in Vault', async () => {
      await expect(merchantB.vault.secretName(firstSecretId)).rejects.toMatchObject({
        name: 'VaultError',
      });
      await expect(merchantB.vault.readSecret(firstSecretId)).rejects.toMatchObject({
        name: 'VaultError',
      });
      await expect(merchantB.vault.deleteSecret(firstSecretId)).rejects.toMatchObject({
        name: 'VaultError',
      });

      // ... and the secret is still intact for its owner.
      expect(await merchantA.vault.readSecret(firstSecretId)).toBe(PLAINTEXT_V1);
    });

    it('refuses a create whose name is prefixed with the other merchant', async () => {
      await expect(
        merchantB.vault.createSecret(merchantA.merchantId, 'klarna', 'sandbox', PLAINTEXT_V2),
      ).rejects.toMatchObject({ name: 'VaultError' });

      const { data } = await adminClient()
        .from('provider_credentials')
        .select('id')
        .eq('merchant_id', merchantA.merchantId);
      expect(data).toHaveLength(1);
    });

    it('lets the other merchant store its own independent credential', async () => {
      const reference = await storeCredential(depsFor(merchantB), merchantB.context, {
        merchantId: merchantB.merchantId,
        provider: 'klarna',
        environment: 'sandbox',
        plaintext: 'pk_test_m5_klarna_b9c8d7e6:shared_secret_b',
        keyHint: 'sandbox key B',
      });
      expect(reference.vaultSecretId).not.toBe(firstSecretId);

      const loaded = assertDefined(
        await getCredential(depsFor(merchantB), merchantB.context, {
          merchantId: merchantB.merchantId,
          provider: 'klarna',
          environment: 'sandbox',
        }),
        'expected the second merchant credential to be loadable',
      );
      expect(loaded.plaintext).toBe('pk_test_m5_klarna_b9c8d7e6:shared_secret_b');
    });
  });

  describe('rotation', () => {
    it('creates a replacement, moves the reference and destroys the old secret', async () => {
      const rotated = await rotateCredential(depsFor(merchantA), merchantA.context, {
        merchantId: merchantA.merchantId,
        provider: 'klarna',
        environment: 'sandbox',
        plaintext: PLAINTEXT_V2,
        keyHint: 'rotated key A',
      });

      expect(rotated.id).toBe(credentialId);
      expect(rotated.vaultSecretId).not.toBe(firstSecretId);
      expect(rotated.vaultSecretId).toMatch(UUID_PATTERN);
      expect(rotated.keyHint).toBe('rotated key A');
      expect(rotated.lastRotatedAt).not.toBeNull();
      rotatedSecretId = rotated.vaultSecretId;

      // The superseded secret is gone from Vault, not merely unreferenced.
      expect(await merchantA.vault.readSecret(firstSecretId)).toBeNull();
      expect(await merchantA.vault.secretName(firstSecretId)).toBeNull();

      // The replacement follows the same naming convention.
      expect(await merchantA.vault.secretName(rotatedSecretId)).toMatch(
        secretNamePattern(merchantA.merchantId, 'klarna', 'sandbox'),
      );
      expect(await merchantA.vault.readSecret(rotatedSecretId)).toBe(PLAINTEXT_V2);

      // The stored reference now points at the replacement.
      const { data } = await adminClient()
        .from('provider_credentials')
        .select('vault_secret_id')
        .eq('id', credentialId)
        .single();
      expect((data as { vault_secret_id: string } | null)?.vault_secret_id).toBe(rotatedSecretId);
    });

    it('treats deleting an already-deleted secret as a no-op', async () => {
      expect(await merchantA.vault.deleteSecret(firstSecretId)).toBe(false);
    });

    it('serves the rotated value to the connection test', async () => {
      const loaded = assertDefined(
        await getCredential(depsFor(merchantA), merchantA.context, {
          merchantId: merchantA.merchantId,
          provider: 'klarna',
          environment: 'sandbox',
        }),
        'expected the rotated credential to be loadable',
      );
      expect(loaded.plaintext).toBe(PLAINTEXT_V2);

      const result = await testProviderConnection({
        provider: 'klarna',
        environment: 'sandbox',
        plaintext: loaded.plaintext,
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('no real credentials');
    });

    it('reports an orphaned reference as not testable rather than as a valid credential', async () => {
      expect(await merchantA.vault.deleteSecret(rotatedSecretId)).toBe(true);

      const loaded = assertDefined(
        await getCredential(depsFor(merchantA), merchantA.context, {
          merchantId: merchantA.merchantId,
          provider: 'klarna',
          environment: 'sandbox',
        }),
        'the credential reference should still exist',
      );
      expect(loaded.plaintext).toBeNull();

      const result = await testProviderConnection({
        provider: 'klarna',
        environment: 'sandbox',
        plaintext: loaded.plaintext,
      });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('missing');
      expect(result.error).toBe('No credential is stored for this provider and environment.');
    });
  });

  describe.runIf(HAS_KLARNA_KEYS)('klarna connection test with real sandbox keys', () => {
    it('reports ok for a genuine sandbox key stored in Vault', async () => {
      await rotateCredential(depsFor(merchantB), merchantB.context, {
        merchantId: merchantB.merchantId,
        provider: 'klarna',
        environment: 'sandbox',
        plaintext: `${KLARNA_SANDBOX_USERNAME}:${KLARNA_SANDBOX_PASSWORD}`,
        keyHint: 'real sandbox key',
      });

      const loaded = assertDefined(
        await getCredential(depsFor(merchantB), merchantB.context, {
          merchantId: merchantB.merchantId,
          provider: 'klarna',
          environment: 'sandbox',
        }),
        'expected the rotated sandbox credential to be loadable',
      );

      const result = await testProviderConnection({
        provider: 'klarna',
        environment: 'sandbox',
        plaintext: loaded.plaintext,
      });

      expect(result.ok).toBe(true);
      expect(result.reason).toBeNull();
      expect(result.error).toBeNull();
    });
  });

  describe('audit trail', () => {
    it('records the store and the rotation without any secret material', async () => {
      const { data, error } = await adminClient()
        .from('audit_logs')
        .select('action, entity_type, entity_id, actor_user_id, metadata')
        .eq('merchant_id', merchantA.merchantId)
        .order('created_at', { ascending: true });
      expect(error).toBeNull();

      const rows = (data ?? []) as {
        action: string;
        entity_type: string | null;
        entity_id: string | null;
        actor_user_id: string | null;
        metadata: Record<string, unknown>;
      }[];

      const stored = rows.find((row) => row.action === 'provider.credential_stored');
      const rotated = rows.find((row) => row.action === 'provider.credential_rotated');

      expect(assertDefined(stored, 'no provider.credential_stored event')).toMatchObject({
        entity_type: 'provider_credential',
        entity_id: credentialId,
        actor_user_id: merchantA.user.userId,
      });
      expect(stored?.metadata.vault_secret_id).toBe(firstSecretId);

      expect(assertDefined(rotated, 'no provider.credential_rotated event')).toMatchObject({
        entity_type: 'provider_credential',
        entity_id: credentialId,
        actor_user_id: merchantA.user.userId,
      });
      expect(rotated?.metadata.vault_secret_id).toBe(rotatedSecretId);
      expect(rotated?.metadata.previous_vault_secret_id).toBe(firstSecretId);

      expect(JSON.stringify(rows)).not.toContain(PLAINTEXT_V1);
      expect(JSON.stringify(rows)).not.toContain(PLAINTEXT_V2);

      // Every audit row is attributed to the acting member, and the other
      // merchant's trail stays separate.
      const { data: otherMerchantRows } = await adminClient()
        .from('audit_logs')
        .select('action')
        .eq('merchant_id', merchantB.merchantId);
      expect(((otherMerchantRows ?? []) as { action: string }[]).map((row) => row.action)).toEqual([
        'provider.credential_stored',
      ]);
    });
  });

  describe('Scalapay credential in Vault (M7)', () => {
    it('stores the API key under the same per-merchant Vault convention', async () => {
      const reference = await storeCredential(depsFor(scalapayMerchant), scalapayMerchant.context, {
        merchantId: scalapayMerchant.merchantId,
        provider: 'scalapay',
        environment: 'sandbox',
        plaintext: SCALAPAY_PLAINTEXT,
        keyHint: 'scalapay placeholder',
      });

      expect(reference.provider).toBe('scalapay');
      expect(reference.vaultSecretId).toMatch(UUID_PATTERN);
      expect(reference.keyHint).toBe('scalapay placeholder');
      // The returned reference is safe to hand to a client.
      expect(JSON.stringify(reference)).not.toContain(SCALAPAY_PLAINTEXT);

      // The secret name follows the same convention as Klarna's.
      expect(await scalapayMerchant.vault.secretName(reference.vaultSecretId)).toMatch(
        secretNamePattern(scalapayMerchant.merchantId, 'scalapay', 'sandbox'),
      );

      const { data } = await adminClient()
        .from('provider_credentials')
        .select('*')
        .eq('id', reference.id)
        .single();
      const row = assertDefined(
        data as Record<string, unknown> | null,
        'no Scalapay credential row stored',
      );
      expect(JSON.stringify(row)).not.toContain(SCALAPAY_PLAINTEXT);
    });

    it('reaches the Scalapay sandbox and reports the placeholder key as not real', async () => {
      const loaded = assertDefined(
        await getCredential(depsFor(scalapayMerchant), scalapayMerchant.context, {
          merchantId: scalapayMerchant.merchantId,
          provider: 'scalapay',
          environment: 'sandbox',
        }),
        'expected a stored Scalapay credential',
      );
      expect(loaded.plaintext).toBe(SCALAPAY_PLAINTEXT);

      // Live call to https://integration.api.scalapay.com: the placeholder key
      // is rejected with 401, which the adapter reports as `no real credentials`.
      const result = await testProviderConnection({
        provider: 'scalapay',
        environment: 'sandbox',
        plaintext: loaded.plaintext,
      });

      expect(result.ok).toBe(false);
      expect(result.reason).toBe('no real credentials');
      expect(result.latency_ms).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(result)).not.toContain(SCALAPAY_PLAINTEXT);
    });
  });

  describe.runIf(HAS_SCALAPAY_KEYS)('scalapay connection test with a real sandbox key', () => {
    it('reports ok for a genuine sandbox key stored in Vault', async () => {
      await rotateCredential(depsFor(scalapayMerchant), scalapayMerchant.context, {
        merchantId: scalapayMerchant.merchantId,
        provider: 'scalapay',
        environment: 'sandbox',
        plaintext: SCALAPAY_SANDBOX_API_KEY,
        keyHint: 'real sandbox key',
      });

      const loaded = assertDefined(
        await getCredential(depsFor(scalapayMerchant), scalapayMerchant.context, {
          merchantId: scalapayMerchant.merchantId,
          provider: 'scalapay',
          environment: 'sandbox',
        }),
        'expected the rotated Scalapay sandbox credential to be loadable',
      );

      const result = await testProviderConnection({
        provider: 'scalapay',
        environment: 'sandbox',
        plaintext: loaded.plaintext,
      });

      expect(result.ok).toBe(true);
      expect(result.reason).toBeNull();
      expect(result.error).toBeNull();
    });
  });
});
