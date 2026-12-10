import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MerchantRole } from '@payrata/security';
import type { SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';

import type { ActorContext, MerchantMembership } from '../auth/context';
import { AppError } from '../auth/errors';
import { createTrack1Checkout, type Track1CheckoutDeps } from './track1';
import type { Track1CheckoutInput } from './validation';

/**
 * Track 1 checkout service — unit tests against a fake PostgREST and a mocked
 * Stripe SDK.
 *
 * What is proven here is the state-machine discipline the engine guarantees,
 * carried onto the Direct Charge rail: the transaction walks
 * initiated -> routing -> provider_processing -> [authorized ->] captured with an
 * event row for every step, it enters provider_processing *before* the charge is
 * created, it is idempotent on (merchant_id, idempotency_key), and it is never
 * moved to captured unless Stripe confirmed the payment.
 */

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const STRIPE_ACCOUNT_ID = 'acct_test_merchant_1';
const TIMESTAMP = '2026-01-01T00:00:00.000Z';

type Row = Record<string, unknown>;

interface QueryResult {
  data: Row | null;
  error: { message: string } | null;
}

function defaultsFor(table: string): Row {
  if (table === 'transactions') {
    return {
      status: 'initiated',
      provider: null,
      current_attempt_id: null,
      captured_amount_minor: 0,
    };
  }
  if (table === 'transaction_attempts') {
    return { status: 'created', provider_reference: null };
  }
  return {};
}

/** Minimal in-memory stand-in for the Supabase client, one map of rows per table. */
class FakeDb {
  private readonly tables = new Map<string, { rows: Row[]; sequence: number }>();
  readonly rpcCalls: Array<{ fn: string; args: Row }> = [];

  private state(table: string): { rows: Row[]; sequence: number } {
    let state = this.tables.get(table);
    if (!state) {
      state = { rows: [], sequence: 0 };
      this.tables.set(table, state);
    }
    return state;
  }

  rows(table: string): Row[] {
    return this.state(table).rows;
  }

  insert(table: string, payload: Row): Row {
    const state = this.state(table);
    state.sequence += 1;
    const row: Row = {
      id: `${table}_${state.sequence}`,
      created_at: TIMESTAMP,
      ...defaultsFor(table),
      ...payload,
    };
    state.rows.push(row);
    return row;
  }

  from(table: string): FakeQuery {
    return new FakeQuery(this, table);
  }

  /** Emulates `record_transaction_transition`: status change + event row together. */
  async rpc(fn: string, args: Row): Promise<QueryResult> {
    this.rpcCalls.push({ fn, args });
    if (fn !== 'record_transaction_transition') {
      return { data: null, error: { message: `Unexpected rpc "${fn}"` } };
    }
    const transaction = this.rows('transactions').find((row) => row.id === args.p_transaction_id);
    if (!transaction) {
      return {
        data: null,
        error: { message: `transaction ${String(args.p_transaction_id)} missing` },
      };
    }
    transaction.status = args.p_new_status;
    if (args.p_provider !== null && args.p_provider !== undefined) {
      transaction.provider = args.p_provider;
    }
    if (args.p_current_attempt_id !== null && args.p_current_attempt_id !== undefined) {
      transaction.current_attempt_id = args.p_current_attempt_id;
    }
    if (args.p_new_status === 'captured') {
      transaction.captured_amount_minor = transaction.amount_minor;
    }
    this.insert('transaction_events', {
      transaction_id: args.p_transaction_id,
      merchant_id: transaction.merchant_id,
      attempt_id: args.p_attempt_id,
      previous_status: args.p_previous_status,
      new_status: args.p_new_status,
      provider: args.p_provider,
      metadata: args.p_metadata,
    });
    return { data: null, error: null };
  }

  /** The statuses written to the append-only event log, in order. */
  eventSequence(): string[] {
    return this.rows('transaction_events').map((row) => String(row.new_status));
  }
}

class FakeQuery {
  private readonly filters: Array<[string, unknown]> = [];
  private mode: 'select' | 'insert' | 'update' = 'select';
  private payload: Row = {};

  constructor(
    private readonly db: FakeDb,
    private readonly table: string,
  ) {}

  select(): this {
    return this;
  }

  insert(payload: Row): this {
    this.mode = 'insert';
    this.payload = payload;
    return this;
  }

  update(payload: Row): this {
    this.mode = 'update';
    this.payload = payload;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push([column, value]);
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every(([column, value]) => row[column] === value);
  }

  async maybeSingle(): Promise<QueryResult> {
    if (this.mode === 'insert') {
      return { data: this.db.insert(this.table, this.payload), error: null };
    }
    const row = this.db.rows(this.table).find((candidate) => this.matches(candidate));
    if (this.mode === 'update') {
      if (!row) {
        return { data: null, error: null };
      }
      Object.assign(row, this.payload);
      return { data: row, error: null };
    }
    return { data: row ?? null, error: null };
  }

  async single(): Promise<QueryResult> {
    return this.maybeSingle();
  }
}

function stripeAccountRow(overrides: Row = {}): Row {
  return {
    id: 'stripe_account_1',
    merchant_id: MERCHANT_ID,
    environment: 'sandbox',
    stripe_account_id: STRIPE_ACCOUNT_ID,
    account_type: 'express',
    onboarding_status: 'complete',
    capabilities: { card_payments: 'active', transfers: 'active' },
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    created_at: TIMESTAMP,
    updated_at: TIMESTAMP,
    ...overrides,
  };
}

interface FakeStripe {
  stripe: Stripe;
  paymentIntents: { create: ReturnType<typeof vi.fn> };
}

function fakeStripe(intent: Partial<Stripe.PaymentIntent> = {}): FakeStripe {
  const resolved = {
    id: 'pi_test_1',
    object: 'payment_intent',
    status: 'succeeded',
    amount: 5000,
    currency: 'eur',
    client_secret: 'pi_test_1_secret',
    application_fee_amount: 100,
    ...intent,
  } as unknown as Stripe.PaymentIntent;
  const paymentIntents = { create: vi.fn(async () => resolved) };
  return { stripe: { paymentIntents } as unknown as Stripe, paymentIntents };
}

function membership(
  role: MerchantRole,
  track: MerchantMembership['track'] = 'direct_orchestrator',
) {
  return {
    merchantId: MERCHANT_ID,
    role,
    track,
    legalName: 'Test Merchant Srl',
    tradingName: null,
    joinedAt: TIMESTAMP,
  } satisfies MerchantMembership;
}

function contextFor(
  role: MerchantRole,
  track: MerchantMembership['track'] = 'direct_orchestrator',
) {
  const member = membership(role, track);
  return {
    userId: USER_ID,
    email: 'member@example.com',
    profile: { id: USER_ID, email: 'member@example.com', fullName: 'Test Member', isActive: true },
    isPlatformAdmin: false,
    memberships: [member],
    activeMerchant: member,
  } satisfies ActorContext;
}

function input(overrides: Partial<Track1CheckoutInput> = {}): Track1CheckoutInput {
  return {
    merchant_id: MERCHANT_ID,
    amount_minor: 5000,
    application_fee_minor: 100,
    currency: 'EUR',
    reference: 'ORDER-1',
    ...overrides,
  };
}

interface Harness {
  db: FakeDb;
  deps: Track1CheckoutDeps;
  fake: FakeStripe;
}

function harness(seed: Row[] = [stripeAccountRow()]): Harness {
  const db = new FakeDb();
  for (const row of seed) {
    db.rows('merchant_stripe_accounts').push(row);
  }
  const fake = fakeStripe();
  return {
    db,
    deps: {
      client: db as unknown as SupabaseClient,
      stripe: fake.stripe,
      now: () => new Date(TIMESTAMP),
    },
    fake,
  };
}

beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_track1');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('createTrack1Checkout', () => {
  it('drives the full transition sequence and captures on a confirmed charge', async () => {
    const { db, deps, fake } = harness();

    const result = await createTrack1Checkout(deps, contextFor('owner'), input());

    expect(result.status).toBe('captured');
    expect(result.provider).toBe('stripe');
    expect(result.paymentIntentId).toBe('pi_test_1');
    expect(result.clientSecret).toBe('pi_test_1_secret');
    expect(result.replayed).toBe(false);

    expect(db.eventSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'authorized',
      'captured',
    ]);
    // The charge was created on the merchant's connected account, with the fee.
    expect(fake.paymentIntents.create).toHaveBeenCalledTimes(1);
    const [params, options] = fake.paymentIntents.create.mock.calls[0] as [
      Stripe.PaymentIntentCreateParams,
      Stripe.RequestOptions,
    ];
    expect(params.application_fee_amount).toBe(100);
    expect(options.stripeAccount).toBe(STRIPE_ACCOUNT_ID);

    // The attempt records the provider call and its reference.
    const attempt = db.rows('transaction_attempts')[0];
    expect(attempt).toMatchObject({
      attempt_number: 1,
      provider: 'stripe',
      status: 'captured',
      provider_reference: 'pi_test_1',
    });
    // The transaction is captured with the amount its confirmation covered.
    expect(db.rows('transactions')[0]).toMatchObject({
      status: 'captured',
      provider: 'stripe',
      captured_amount_minor: 5000,
    });
  });

  it('leaves an authorized-but-not-captured charge at authorized', async () => {
    const { db, deps } = harness();
    const fake = fakeStripe({ status: 'requires_capture' });
    const result = await createTrack1Checkout(
      { ...deps, stripe: fake.stripe },
      contextFor('owner'),
      input(),
    );

    expect(result.status).toBe('authorized');
    expect(db.eventSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'authorized',
    ]);
    expect(db.rows('transactions')[0]).toMatchObject({ status: 'authorized' });
  });

  it('holds a charge awaiting customer confirmation in provider_processing', async () => {
    const { db, deps } = harness();
    const fake = fakeStripe({ status: 'requires_confirmation' });

    const result = await createTrack1Checkout(
      { ...deps, stripe: fake.stripe },
      contextFor('owner'),
      input(),
    );

    expect(result.status).toBe('provider_processing');
    // No transition beyond provider_processing: the intent has not moved money.
    expect(db.eventSequence()).toEqual(['initiated', 'routing', 'provider_processing']);
    expect(db.rows('transactions')[0]).toMatchObject({ status: 'provider_processing' });
    expect(db.rows('transaction_attempts')[0]).toMatchObject({ status: 'processing' });
  });

  it('records a cancelled charge as cancelled', async () => {
    const { db, deps } = harness();
    const fake = fakeStripe({ status: 'canceled' });

    const result = await createTrack1Checkout(
      { ...deps, stripe: fake.stripe },
      contextFor('owner'),
      input(),
    );

    expect(result.status).toBe('cancelled');
    expect(db.eventSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'cancelled',
    ]);
  });

  it('replays an existing transaction for the same idempotency key without charging again', async () => {
    const { db, deps, fake } = harness();

    const first = await createTrack1Checkout(
      deps,
      contextFor('owner'),
      input({ idempotency_key: 'order-1-key' }),
    );
    const second = await createTrack1Checkout(
      deps,
      contextFor('owner'),
      input({ idempotency_key: 'order-1-key' }),
    );

    expect(second.replayed).toBe(true);
    expect(second.transactionId).toBe(first.transactionId);
    expect(second.clientSecret).toBeNull();
    expect(fake.paymentIntents.create).toHaveBeenCalledTimes(1);
    expect(db.rows('transactions')).toHaveLength(1);
    expect(db.rows('transaction_attempts')).toHaveLength(1);
  });

  it('generates a per-call key when none is supplied, so two calls are not de-duplicated', async () => {
    const { db, deps, fake } = harness();

    const first = await createTrack1Checkout(deps, contextFor('owner'), input());
    const second = await createTrack1Checkout(deps, contextFor('owner'), input());

    expect(second.replayed).toBe(false);
    expect(second.transactionId).not.toBe(first.transactionId);
    expect(fake.paymentIntents.create).toHaveBeenCalledTimes(2);
    expect(db.rows('transactions')).toHaveLength(2);
  });

  it('forwards the caller idempotency key to Stripe', async () => {
    const { deps, fake } = harness();

    await createTrack1Checkout(
      deps,
      contextFor('owner'),
      input({ idempotency_key: 'order-42-key' }),
    );

    const [, options] = fake.paymentIntents.create.mock.calls[0] as [
      Stripe.PaymentIntentCreateParams,
      Stripe.RequestOptions,
    ];
    expect(options.idempotencyKey).toBe('order-42-key');
  });

  it('refuses a merchant with no connected account', async () => {
    const { deps, fake } = harness([]);

    await expect(createTrack1Checkout(deps, contextFor('owner'), input())).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(fake.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('refuses a connected account that cannot accept charges yet', async () => {
    const { deps, fake } = harness([stripeAccountRow({ charges_enabled: false })]);

    await expect(createTrack1Checkout(deps, contextFor('owner'), input())).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(fake.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('refuses a merchant that is not on the direct_orchestrator track', async () => {
    const { deps, fake } = harness();

    await expect(
      createTrack1Checkout(deps, contextFor('owner', 'merchant_of_record'), input()),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(fake.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('refuses a role without transaction:create', async () => {
    const { deps, fake } = harness();

    await expect(createTrack1Checkout(deps, contextFor('viewer'), input())).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(fake.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('404s when the payment link is not owned by the merchant', async () => {
    const { deps, fake } = harness();

    await expect(
      createTrack1Checkout(
        deps,
        contextFor('owner'),
        input({ payment_link_id: '22222222-2222-4222-8222-222222222222' }),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(fake.paymentIntents.create).not.toHaveBeenCalled();
  });

  it('accepts a payment link that belongs to the merchant', async () => {
    const { db, deps } = harness();
    const linkId = '22222222-2222-4222-8222-222222222222';
    db.rows('payment_links').push({ id: linkId, merchant_id: MERCHANT_ID });

    const result = await createTrack1Checkout(
      deps,
      contextFor('owner'),
      input({ payment_link_id: linkId }),
    );
    expect(result.status).toBe('captured');
  });

  it('fails the attempt and the transaction when Stripe rejects the charge, then rethrows', async () => {
    const { db, deps, fake } = harness();
    fake.paymentIntents.create.mockRejectedValueOnce(new Error('card declined'));

    await expect(createTrack1Checkout(deps, contextFor('owner'), input())).rejects.toThrow(
      'card declined',
    );

    expect(db.eventSequence()).toEqual(['initiated', 'routing', 'provider_processing', 'failed']);
    expect(db.rows('transaction_attempts')[0]).toMatchObject({
      status: 'failed',
      error_message: 'card declined',
    });
    expect(db.rows('transactions')[0]).toMatchObject({ status: 'failed' });
  });

  it('maps a financial invariant violation onto a validation error', async () => {
    const { db, deps, fake } = harness();

    const error = await createTrack1Checkout(
      deps,
      contextFor('owner'),
      input({ application_fee_minor: 9999 }),
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'validation_error' });
    // The invariant is checked before the Stripe call; the transaction, already
    // in provider_processing, is failed and recorded.
    expect(fake.paymentIntents.create).not.toHaveBeenCalled();
    expect(db.rows('transactions')[0]).toMatchObject({ status: 'failed' });
  });
});
