/**
 * M9 integration suite — the BNPL waterfall rail against the live Supabase
 * project.
 *
 * These assertions are about what the platform *records* for a given provider
 * outcome, so they belong to the database interaction: the append-only
 * `transaction_events` log, the per-attempt `transaction_attempts` rows, and the
 * fact that a merchant's Vault credential is read through the caller's own
 * client (RLS + the SECURITY DEFINER RPC) rather than a service-role bypass.
 *
 * The Klarna and Scalapay adapters are faked — no charge is created at either
 * provider — because the property under test is the waterfall decision and its
 * ledger trail, not the providers' own behaviour. Only the adapter *factory* is
 * substituted; every read and write still goes through the merchant's signed-in
 * client, so RLS is what scopes them.
 *
 * The two scenarios the spec calls for:
 *
 *   1. Provider A (Klarna) fails softly → the engine retries with Provider B
 *      (Scalapay), two attempts are recorded and the transaction ends captured;
 *   2. Provider A's outcome is unknown (a timeout/network failure) → Provider B
 *      is **never** called and the transaction is held for reconciliation. This
 *      is the invariant that prevents a double charge.
 *
 * Fixtures are created with the service-role key and removed in `afterAll`; the
 * Vault credentials are written through each fixture owner's own client because
 * the Vault wrappers authorise on `auth.uid()`.
 */
import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { PaymentProviderAdapter } from '@payrata/provider-adapters';
import { createVault, type Vault } from '@payrata/security';
import type {
  MerchantTrack,
  Money,
  NormalizedProviderError,
  PaymentProvider,
  PaymentRequest,
  ProviderPaymentResult,
} from '@payrata/shared';

import { resolveActorContext, type ActorContext } from '../../lib/auth/context';
import { createBnplCheckout } from '../../lib/checkout/bnpl';
import type { BnplCheckoutInput } from '../../lib/checkout/validation';
import { storeCredential } from '../../lib/providers/credentials';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? '';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';

const CAN_RUN = SUPABASE_URL !== '' && SUPABASE_ANON_KEY !== '' && SERVICE_ROLE_KEY !== '';

/**
 * Distinctive placeholder credentials. They are stored in Vault and read back
 * through the checkout path; the last assertion proves the plaintext never
 * reaches the result the route serialises.
 */
const KLARNA_SECRET = 'pk_test_m9_klarna_1a2b3c:shared_secret_m9';
const KLARNA_SECRET_FRAGMENT = 'shared_secret_m9';
const SCALAPAY_SECRET = 'sp_sandbox_key_m9_4d5e6f';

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
}

const fixtures: Fixture[] = [];
const createdUserIds: string[] = [];

async function createUser(label: string): Promise<TestUser> {
  const email = `payrata.m9.${Date.now()}.${randomUUID().slice(0, 8)}@gmail.com`;
  const password = 'M9-integration-password-91af';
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
  provider: PaymentProvider,
  priority: number,
): Promise<void> {
  const { error } = await adminClient().from('merchant_provider_configs').insert({
    merchant_id: merchantId,
    provider,
    environment: 'sandbox',
    is_enabled: true,
    priority,
  });
  if (error) {
    throw new Error(`creating the ${provider} provider configuration failed: ${error.message}`);
  }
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

async function buildFixture(label: string): Promise<Fixture> {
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

  // Both BNPL providers are enabled, so a soft failure of either can fall back to
  // the other. Credentials are written through the owner's own client: the Vault
  // wrappers authorise on `auth.uid()` and refuse the service role.
  await createConfiguration(merchantId, 'klarna', 1);
  await createConfiguration(merchantId, 'scalapay', 2);

  const client = await signInAs(user);
  const vault = createVault(client);
  const context = await resolveActorContext(client);

  await storeCredential({ client, vault }, context, {
    merchantId,
    provider: 'klarna',
    environment: 'sandbox',
    plaintext: KLARNA_SECRET,
    keyHint: 'M9 klarna placeholder',
  });
  await storeCredential({ client, vault }, context, {
    merchantId,
    provider: 'scalapay',
    environment: 'sandbox',
    plaintext: SCALAPAY_SECRET,
    keyHint: 'M9 scalapay placeholder',
  });

  const fixture: Fixture = { label, merchantId, user, client, vault, context };
  fixtures.push(fixture);
  return fixture;
}

interface FakeAdapter {
  adapter: PaymentProviderAdapter;
  createPayment: ReturnType<typeof vi.fn>;
  authorize: ReturnType<typeof vi.fn>;
  capture: ReturnType<typeof vi.fn>;
}

interface AdapterOps {
  createPayment?: (request: PaymentRequest) => Promise<ProviderPaymentResult>;
  normalizeError?: (error: unknown) => NormalizedProviderError;
}

/** A provider adapter double that only implements the methods the engine calls. */
function fakeAdapter(provider: PaymentProvider, ops: AdapterOps = {}): FakeAdapter {
  const reference = `ref_${provider}_${randomUUID().slice(0, 8)}`;
  const createPayment = vi.fn(
    ops.createPayment ??
      (async (request: PaymentRequest): Promise<ProviderPaymentResult> => ({
        provider,
        providerReference: reference,
        status: 'authorized',
        amount: request.amount,
      })),
  );
  const authorize = vi.fn(async (request: PaymentRequest): Promise<ProviderPaymentResult> => ({
    provider,
    providerReference: reference,
    status: 'authorized',
    amount: request.amount,
  }));
  const capture = vi.fn(
    async ({
      amount,
    }: {
      providerReference: string;
      amount: Money;
    }): Promise<ProviderPaymentResult> => ({
      provider,
      providerReference: reference,
      status: 'captured',
      amount,
    }),
  );
  const normalizeError =
    ops.normalizeError ??
    ((error: unknown): NormalizedProviderError => ({
      provider,
      category: 'provider_outage',
      message: String(error),
    }));
  const adapter = {
    provider,
    createPayment,
    authorize,
    capture,
    normalizeError,
  } as unknown as PaymentProviderAdapter;
  return { adapter, createPayment, authorize, capture };
}

function input(merchantId: string, overrides: Partial<BnplCheckoutInput> = {}): BnplCheckoutInput {
  return {
    merchant_id: merchantId,
    amount_minor: 5000,
    currency: 'EUR',
    reference: `ORDER-${randomUUID().slice(0, 8)}`,
    provider: 'klarna',
    ...overrides,
  };
}

/** The statuses written to the append-only event log for a transaction, in order. */
async function eventSequence(transactionId: string): Promise<string[]> {
  const { data, error } = await adminClient()
    .from('transaction_events')
    .select('new_status, created_at')
    .eq('transaction_id', transactionId)
    .order('created_at', { ascending: true });
  if (error) {
    throw new Error(`reading transaction_events failed: ${error.message}`);
  }
  return ((data ?? []) as { new_status: string }[]).map((row) => row.new_status);
}

describe.skipIf(!CAN_RUN)('M9 BNPL waterfall (live Supabase)', () => {
  let merchant: Fixture;

  beforeAll(async () => {
    merchant = await buildFixture('M9 BNPL');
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

  it('falls back to Provider B after a soft failure and records two attempts', async () => {
    const klarna = fakeAdapter('klarna', {
      createPayment: async () => {
        throw new Error('klarna is down');
      },
      normalizeError: (error) => ({
        provider: 'klarna',
        category: 'provider_outage',
        message: String(error),
      }),
    });
    const scalapay = fakeAdapter('scalapay');

    const result = await createBnplCheckout(
      {
        client: merchant.client,
        buildAdapter: ({ provider }) => (provider === 'klarna' ? klarna.adapter : scalapay.adapter),
      },
      merchant.context,
      input(merchant.merchantId, { provider: 'klarna', idempotency_key: `idem-${randomUUID()}` }),
    );

    expect(result.status).toBe('captured');
    expect(result.provider).toBe('scalapay');
    expect(result.replayed).toBe(false);
    expect(klarna.createPayment).toHaveBeenCalledTimes(1);
    expect(scalapay.createPayment).toHaveBeenCalledTimes(1);

    // Both provider calls are in the ledger, numbered A then B.
    const { data: attempts } = await adminClient()
      .from('transaction_attempts')
      .select('attempt_number, provider, status, error_category, provider_reference')
      .eq('transaction_id', result.transactionId)
      .order('attempt_number', { ascending: true });
    expect(attempts).toHaveLength(2);
    expect(attempts?.[0]).toMatchObject({
      attempt_number: 1,
      provider: 'klarna',
      status: 'failed',
      error_category: 'provider_outage',
    });
    expect(attempts?.[1]).toMatchObject({
      attempt_number: 2,
      provider: 'scalapay',
      status: 'captured',
    });

    // The append-only log holds the switch: two `provider_processing` rows (the
    // initial entry and the fallback), then the captured outcome.
    expect(await eventSequence(result.transactionId)).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'provider_processing',
      'authorized',
      'captured',
    ]);

    const { data: transaction } = await adminClient()
      .from('transactions')
      .select('status, provider, amount_minor, captured_amount_minor')
      .eq('id', result.transactionId)
      .single();
    expect(transaction).toMatchObject({
      status: 'captured',
      provider: 'scalapay',
      amount_minor: 5000,
      captured_amount_minor: 5000,
    });
  });

  it('never calls Provider B when Provider A\u2019s outcome is unknown', async () => {
    // A timeout or a dropped network connection is reported as `unknown`: the
    // request may already have been applied at Klarna, so retrying could create a
    // second charge. (The engine maps a real timeout to this same category.)
    const klarna = fakeAdapter('klarna', {
      createPayment: async () => {
        throw new Error('socket hang up');
      },
      normalizeError: () => ({
        provider: 'klarna',
        category: 'unknown',
        message: 'the outcome could not be determined',
      }),
    });
    const scalapay = fakeAdapter('scalapay');

    const result = await createBnplCheckout(
      {
        client: merchant.client,
        buildAdapter: ({ provider }) => (provider === 'klarna' ? klarna.adapter : scalapay.adapter),
      },
      merchant.context,
      input(merchant.merchantId, { provider: 'klarna', idempotency_key: `idem-${randomUUID()}` }),
    );

    expect(result.status).toBe('pending_reconciliation');
    expect(result.provider).toBe('klarna');
    // The critical invariant: an unknown outcome must never trigger a second charge.
    expect(scalapay.createPayment).not.toHaveBeenCalled();

    const { data: attempts } = await adminClient()
      .from('transaction_attempts')
      .select('attempt_number, provider, status, error_category')
      .eq('transaction_id', result.transactionId);
    expect(attempts).toHaveLength(1);
    expect(attempts?.[0]).toMatchObject({
      attempt_number: 1,
      provider: 'klarna',
      status: 'pending_reconciliation',
      error_category: 'unknown',
    });

    expect(await eventSequence(result.transactionId)).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'pending_reconciliation',
    ]);

    const { data: transaction } = await adminClient()
      .from('transactions')
      .select('status')
      .eq('id', result.transactionId)
      .single();
    expect(transaction).toMatchObject({ status: 'pending_reconciliation' });
  });

  it('never places the decrypted credential in the result body', async () => {
    const klarna = fakeAdapter('klarna');
    const scalapay = fakeAdapter('scalapay');

    const result = await createBnplCheckout(
      {
        client: merchant.client,
        buildAdapter: ({ provider }) => (provider === 'klarna' ? klarna.adapter : scalapay.adapter),
      },
      merchant.context,
      input(merchant.merchantId, { idempotency_key: `idem-${randomUUID()}` }),
    );

    // The result is exactly what the route serialises to the caller.
    const body = JSON.stringify(result);
    expect(body).not.toContain(KLARNA_SECRET);
    expect(body).not.toContain(KLARNA_SECRET_FRAGMENT);
    expect(body).not.toContain(SCALAPAY_SECRET);
    expect(body).not.toContain('shared_secret');
  });

  it('hides another merchant transactions and events through RLS', async () => {
    const other = await buildFixture('M9 BNPL other');
    const klarna = fakeAdapter('klarna');
    const scalapay = fakeAdapter('scalapay');

    const created = await createBnplCheckout(
      {
        client: merchant.client,
        buildAdapter: ({ provider }) => (provider === 'klarna' ? klarna.adapter : scalapay.adapter),
      },
      merchant.context,
      input(merchant.merchantId, { idempotency_key: `idem-${randomUUID()}` }),
    );

    const { data: transactions, error } = await other.client
      .from('transactions')
      .select('id')
      .eq('id', created.transactionId);
    expect(error).toBeNull();
    expect(transactions).toEqual([]);

    const { data: events } = await other.client
      .from('transaction_events')
      .select('id')
      .eq('transaction_id', created.transactionId);
    expect(events).toEqual([]);
  });
});
