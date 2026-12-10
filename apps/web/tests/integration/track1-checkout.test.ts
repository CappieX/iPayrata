/**
 * M8 integration suite — the Track 1 checkout rail against the live Supabase
 * project.
 *
 * These assertions belong to the database interaction, not to the service in
 * isolation: the append-only `transaction_events` log and `transaction_attempts`
 * rows are written by an RPC and a set of RLS policies, and "captured only after
 * a provider confirmation" is a claim about what actually landed in the ledger.
 *
 * The Stripe SDK is faked — no charge is created and no Connected account is
 * touched — because the property under test is what the platform *records* for a
 * given provider outcome, not Stripe's own behaviour. Fixtures are created with
 * the service-role key and removed in `afterAll`; the checkout itself always runs
 * through the merchant's own signed-in client, so RLS is what scopes the writes.
 */
import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { MerchantTrack } from '@payrata/shared';

import { resolveActorContext, type ActorContext } from '../../lib/auth/context';
import { createTrack1Checkout } from '../../lib/checkout/track1';
import type { Track1CheckoutInput } from '../../lib/checkout/validation';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? '';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';

const CAN_RUN = SUPABASE_URL !== '' && SUPABASE_ANON_KEY !== '' && SERVICE_ROLE_KEY !== '';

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

interface FakeStripe {
  stripe: Stripe;
  paymentIntents: { create: ReturnType<typeof vi.fn> };
}

/** A Stripe double whose PaymentIntent create resolves to `status`, or rejects. */
function fakeStripe(status: Stripe.PaymentIntent.Status): FakeStripe {
  const intent = {
    id: `pi_test_${randomUUID().slice(0, 12)}`,
    object: 'payment_intent',
    status,
    amount: 5000,
    currency: 'eur',
    client_secret: 'pi_test_secret',
    application_fee_amount: 100,
  } as unknown as Stripe.PaymentIntent;
  const paymentIntents = { create: vi.fn(async () => intent) };
  return { stripe: { paymentIntents } as unknown as Stripe, paymentIntents };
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
  context: ActorContext;
}

const fixtures: Fixture[] = [];
const createdUserIds: string[] = [];

async function createUser(label: string): Promise<TestUser> {
  const email = `payrata.m8.${Date.now()}.${randomUUID().slice(0, 8)}@gmail.com`;
  const password = 'M8-integration-password-91af';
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

  // A connected, charge-ready account, seeded with the service role. The
  // checkout resolves it through the merchant's own client (RLS: owner/admin).
  const { error: accountError } = await adminClient()
    .from('merchant_stripe_accounts')
    .insert({
      merchant_id: merchantId,
      environment: 'sandbox',
      stripe_account_id: `acct_test_${randomUUID().slice(0, 12)}`,
      account_type: 'express',
      onboarding_status: 'complete',
      capabilities: { card_payments: 'active', transfers: 'active' },
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });
  if (accountError) {
    throw new Error(`creating the Stripe account fixture failed: ${accountError.message}`);
  }

  const client = await signInAs(user);
  const fixture: Fixture = {
    label,
    merchantId,
    user,
    client,
    context: await resolveActorContext(client),
  };
  fixtures.push(fixture);
  return fixture;
}

function input(
  merchantId: string,
  overrides: Partial<Track1CheckoutInput> = {},
): Track1CheckoutInput {
  return {
    merchant_id: merchantId,
    amount_minor: 5000,
    application_fee_minor: 100,
    currency: 'EUR',
    reference: `ORDER-${randomUUID().slice(0, 8)}`,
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

describe.skipIf(!CAN_RUN)('M8 Track 1 checkout (live Supabase)', () => {
  let merchant: Fixture;
  let other: Fixture;

  beforeAll(async () => {
    // Force the sandbox environment so the seeded connected account matches.
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_integration_track1');
    merchant = await buildFixture('M8 Track1');
    other = await buildFixture('M8 Track1 other');
  });

  afterAll(async () => {
    for (const fixture of fixtures) {
      await adminClient().from('merchants').delete().eq('id', fixture.merchantId);
    }
    for (const userId of createdUserIds) {
      await adminClient().auth.admin.deleteUser(userId);
    }
    vi.unstubAllEnvs();
  });

  it('walks the full transition sequence and captures only on a confirmed charge', async () => {
    const fake = fakeStripe('succeeded');

    const result = await createTrack1Checkout(
      { client: merchant.client, stripe: fake.stripe },
      merchant.context,
      input(merchant.merchantId, { idempotency_key: `idem-${randomUUID()}` }),
    );

    expect(result.status).toBe('captured');
    expect(result.replayed).toBe(false);

    // The append-only log holds every step, with no shortcuts.
    expect(await eventSequence(result.transactionId)).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'authorized',
      'captured',
    ]);

    // Each transition is a (previous -> new) link in the state machine.
    const { data: events } = await adminClient()
      .from('transaction_events')
      .select('previous_status, new_status, actor_user_id, provider')
      .eq('transaction_id', result.transactionId)
      .order('created_at', { ascending: true });
    const links = ((events ?? []) as { previous_status: string | null; new_status: string }[]).map(
      (row) => `${row.previous_status ?? 'null'}->${row.new_status}`,
    );
    expect(links).toEqual([
      'null->initiated',
      'initiated->routing',
      'routing->provider_processing',
      'provider_processing->authorized',
      'authorized->captured',
    ]);

    // One attempt was recorded for the Stripe call.
    const { data: attempts } = await adminClient()
      .from('transaction_attempts')
      .select('attempt_number, provider, status, provider_reference')
      .eq('transaction_id', result.transactionId);
    expect(attempts).toHaveLength(1);
    expect(attempts?.[0]).toMatchObject({
      attempt_number: 1,
      provider: 'stripe',
      status: 'captured',
      provider_reference: result.paymentIntentId,
    });

    // The transaction row is captured for the full amount.
    const { data: transaction } = await adminClient()
      .from('transactions')
      .select('status, provider, amount_minor, captured_amount_minor')
      .eq('id', result.transactionId)
      .single();
    expect(transaction).toMatchObject({
      status: 'captured',
      provider: 'stripe',
      amount_minor: 5000,
      captured_amount_minor: 5000,
    });
  });

  it('never marks captured when the provider has not confirmed the payment', async () => {
    // 'requires_confirmation' is a live intent that has not moved any money.
    const fake = fakeStripe('requires_confirmation');

    const result = await createTrack1Checkout(
      { client: merchant.client, stripe: fake.stripe },
      merchant.context,
      input(merchant.merchantId, { idempotency_key: `idem-${randomUUID()}` }),
    );

    expect(result.status).toBe('provider_processing');
    expect(result.clientSecret).toBe('pi_test_secret');
    const sequence = await eventSequence(result.transactionId);
    expect(sequence).toEqual(['initiated', 'routing', 'provider_processing']);
    expect(sequence).not.toContain('captured');
  });

  it('is idempotent on (merchant_id, idempotency_key): one charge, one attempt', async () => {
    const fake = fakeStripe('succeeded');
    const key = `idem-${randomUUID()}`;

    const first = await createTrack1Checkout(
      { client: merchant.client, stripe: fake.stripe },
      merchant.context,
      input(merchant.merchantId, { idempotency_key: key }),
    );
    const second = await createTrack1Checkout(
      { client: merchant.client, stripe: fake.stripe },
      merchant.context,
      input(merchant.merchantId, { idempotency_key: key }),
    );

    expect(second.replayed).toBe(true);
    expect(second.transactionId).toBe(first.transactionId);
    // The provider was called exactly once across the two runs.
    expect(fake.paymentIntents.create).toHaveBeenCalledTimes(1);

    const { data: rows } = await adminClient()
      .from('transactions')
      .select('id')
      .eq('merchant_id', merchant.merchantId)
      .eq('idempotency_key', key);
    expect(rows).toHaveLength(1);
  });

  it('records a conclusive provider failure as failed', async () => {
    const fake = fakeStripe('succeeded');
    fake.paymentIntents.create.mockRejectedValueOnce(new Error('card declined'));
    const reference = `ORDER-FAIL-${randomUUID().slice(0, 8)}`;

    await expect(
      createTrack1Checkout(
        { client: merchant.client, stripe: fake.stripe },
        merchant.context,
        input(merchant.merchantId, { reference, idempotency_key: `idem-${randomUUID()}` }),
      ),
    ).rejects.toThrow('card declined');

    const { data: transaction } = await adminClient()
      .from('transactions')
      .select('id, status')
      .eq('merchant_id', merchant.merchantId)
      .eq('reference', reference)
      .single();
    expect(transaction).toMatchObject({ status: 'failed' });
    const transactionId = assertDefined(
      (transaction as { id: string } | null)?.id,
      'no transaction row found for the failed reference',
    );
    expect(await eventSequence(transactionId)).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'failed',
    ]);
  });

  it('hides another merchant transactions and events through RLS', async () => {
    const fake = fakeStripe('succeeded');
    const created = await createTrack1Checkout(
      { client: merchant.client, stripe: fake.stripe },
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
