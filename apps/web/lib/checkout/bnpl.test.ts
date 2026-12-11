import { describe, expect, it, vi } from 'vitest';

import type { PaymentProviderAdapter } from '@payrata/provider-adapters';
import type { MerchantRole } from '@payrata/security';
import type {
  Money,
  NormalizedProviderError,
  PaymentProvider,
  PaymentRequest,
  ProviderPaymentResult,
} from '@payrata/shared';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { ActorContext, MerchantMembership } from '../auth/context';
import { createBnplCheckout, type BnplCheckoutDeps } from './bnpl';
import type { BnplCheckoutInput } from './validation';

/**
 * BNPL checkout service — unit tests against a fake PostgREST and two mocked
 * adapters.
 *
 * The engine's own waterfall decision table is proven in
 * packages/payments/src/engine.test.ts. What is proven *here* is the service
 * wiring around it: which providers end up in the chain (an enabled config AND a
 * stored credential), that a soft failure reaches Provider B while a hard or
 * unknown outcome does not, that each provider call lands a `transaction_attempts`
 * row, and that the decrypted credential never leaks into the result.
 */

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const TIMESTAMP = '2026-01-01T00:00:00.000Z';
const KLARNA_SECRET = 'klarna_user:klarna_password';
const SCALAPAY_SECRET = 'sk_scalapay_secret';

type Row = Record<string, unknown>;

interface QueryResult {
  data: unknown;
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
  private readonly tables = new Map<string, Row[]>();
  private sequence = 0;
  readonly rpcCalls: Array<{ fn: string; args: Row }> = [];
  /** provider -> plaintext the vault RPC returns; absent means "not stored". */
  readonly credentials = new Map<string, string>();

  private state(table: string): Row[] {
    let rows = this.tables.get(table);
    if (!rows) {
      rows = [];
      this.tables.set(table, rows);
    }
    return rows;
  }

  rows(table: string): Row[] {
    return this.state(table);
  }

  insert(table: string, payload: Row): Row {
    this.sequence += 1;
    const row: Row = {
      id: `${table}_${this.sequence}`,
      created_at: TIMESTAMP,
      ...defaultsFor(table),
      ...payload,
    };
    this.state(table).push(row);
    return row;
  }

  from(table: string): FakeQuery {
    return new FakeQuery(this, table);
  }

  /**
   * Emulates the two RPCs the checkout path uses: the atomic transition writer
   * and the checkout credential reader.
   */
  async rpc(fn: string, args: Row): Promise<QueryResult> {
    this.rpcCalls.push({ fn, args });
    if (fn === 'vault_read_provider_credential') {
      return { data: this.credentials.get(String(args.p_provider)) ?? null, error: null };
    }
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
      reason: args.p_reason,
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

  order(): this {
    return this;
  }

  limit(): this {
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every(([column, value]) => row[column] === value);
  }

  private collected(): Row[] {
    return this.db.rows(this.table).filter((row) => this.matches(row));
  }

  private async exec(): Promise<QueryResult> {
    if (this.mode === 'insert') {
      return { data: this.db.insert(this.table, this.payload), error: null };
    }
    if (this.mode === 'update') {
      const row = this.collected()[0];
      if (!row) {
        return { data: null, error: null };
      }
      Object.assign(row, this.payload);
      return { data: row, error: null };
    }
    return { data: this.collected(), error: null };
  }

  async maybeSingle(): Promise<QueryResult> {
    if (this.mode === 'insert') {
      return { data: this.db.insert(this.table, this.payload), error: null };
    }
    if (this.mode === 'update') {
      return this.exec();
    }
    return { data: this.collected()[0] ?? null, error: null };
  }

  async single(): Promise<QueryResult> {
    return this.maybeSingle();
  }

  /** Makes the builder awaitable, so `await client.from(t).select().eq(...)` works. */
  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.exec().then(onfulfilled, onrejected);
  }
}

interface AdapterOps {
  createPayment?: (request: PaymentRequest) => Promise<ProviderPaymentResult>;
  authorize?: (request: PaymentRequest) => Promise<ProviderPaymentResult>;
  capture?: (input: { providerReference: string; amount: Money }) => Promise<ProviderPaymentResult>;
  normalizeError?: (error: unknown) => NormalizedProviderError;
}

interface FakeAdapter {
  adapter: PaymentProviderAdapter;
  createPayment: ReturnType<typeof vi.fn>;
  authorize: ReturnType<typeof vi.fn>;
  capture: ReturnType<typeof vi.fn>;
}

/** A provider adapter double that only implements the five methods the engine calls. */
function fakeAdapter(provider: PaymentProvider, ops: AdapterOps = {}): FakeAdapter {
  const reference = `ref_${provider}`;
  const createPayment = vi.fn(
    ops.createPayment ??
      (async (request: PaymentRequest): Promise<ProviderPaymentResult> => ({
        provider,
        providerReference: reference,
        status: 'authorized',
        amount: request.amount,
      })),
  );
  const authorize = vi.fn(
    ops.authorize ??
      (async (request: PaymentRequest): Promise<ProviderPaymentResult> => ({
        provider,
        providerReference: reference,
        status: 'authorized',
        amount: request.amount,
      })),
  );
  const capture = vi.fn(
    ops.capture ??
      (async ({
        providerReference,
        amount,
      }: {
        providerReference: string;
        amount: Money;
      }): Promise<ProviderPaymentResult> => ({
        provider,
        providerReference,
        status: 'captured',
        amount,
      })),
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

function membership(
  role: MerchantRole,
  track: MerchantMembership['track'] = 'direct_orchestrator',
): MerchantMembership {
  return {
    merchantId: MERCHANT_ID,
    role,
    track,
    legalName: 'Test Merchant Srl',
    tradingName: null,
    joinedAt: TIMESTAMP,
  };
}

function contextFor(
  role: MerchantRole,
  track: MerchantMembership['track'] = 'direct_orchestrator',
): ActorContext {
  const member = membership(role, track);
  return {
    userId: USER_ID,
    email: 'member@example.com',
    profile: { id: USER_ID, email: 'member@example.com', fullName: 'Test Member', isActive: true },
    isPlatformAdmin: false,
    memberships: [member],
    activeMerchant: member,
  };
}

interface HarnessOptions {
  /** Providers with an enabled merchant_provider_configs row. Default: both. */
  enabled?: PaymentProvider[];
  /** Providers with a stored credential. Default: both. */
  credentials?: Partial<Record<PaymentProvider, string>>;
  /** The double returned by buildAdapter, keyed by provider. */
  adapters?: Partial<Record<PaymentProvider, PaymentProviderAdapter>>;
}

interface Harness {
  db: FakeDb;
  deps: BnplCheckoutDeps;
  /** The providers the service actually built an adapter for, in order. */
  built: PaymentProvider[];
}

function harness(options: HarnessOptions = {}): Harness {
  const db = new FakeDb();
  const enabled = options.enabled ?? ['klarna', 'scalapay'];
  for (const provider of enabled) {
    db.rows('merchant_provider_configs').push({
      merchant_id: MERCHANT_ID,
      provider,
      environment: 'sandbox',
      is_enabled: true,
      priority: 1,
    });
  }
  const credentials: Partial<Record<PaymentProvider, string>> = options.credentials ?? {
    klarna: KLARNA_SECRET,
    scalapay: SCALAPAY_SECRET,
  };
  for (const [provider, secret] of Object.entries(credentials)) {
    if (secret !== undefined) {
      db.credentials.set(provider, secret);
    }
  }

  const built: PaymentProvider[] = [];
  const deps: BnplCheckoutDeps = {
    client: db as unknown as SupabaseClient,
    now: () => new Date(TIMESTAMP),
    buildAdapter: (input) => {
      built.push(input.provider);
      const adapter = options.adapters?.[input.provider];
      if (!adapter) {
        throw new Error(`no fake adapter registered for ${input.provider}`);
      }
      return adapter;
    },
  };
  return { db, deps, built };
}

function input(overrides: Partial<BnplCheckoutInput> = {}): BnplCheckoutInput {
  return {
    merchant_id: MERCHANT_ID,
    amount_minor: 5000,
    currency: 'EUR',
    reference: 'ORDER-1',
    provider: 'klarna',
    ...overrides,
  };
}

describe('createBnplCheckout — waterfall', () => {
  it('falls back to the other provider after a soft failure and records attempt 2', async () => {
    const klarna = fakeAdapter('klarna', {
      createPayment: async () => {
        throw new Error('klarna down');
      },
      normalizeError: (error) => ({
        provider: 'klarna',
        category: 'provider_outage',
        message: String(error),
      }),
    });
    const scalapay = fakeAdapter('scalapay');
    const { db, deps, built } = harness({
      adapters: { klarna: klarna.adapter, scalapay: scalapay.adapter },
    });

    const result = await createBnplCheckout(deps, contextFor('owner'), input());

    expect(result.status).toBe('captured');
    expect(result.provider).toBe('scalapay');
    expect(result.replayed).toBe(false);
    // Both providers were in the chain: A was tried, then B.
    expect(built).toEqual(['klarna', 'scalapay']);
    expect(klarna.createPayment).toHaveBeenCalledTimes(1);
    expect(scalapay.createPayment).toHaveBeenCalledTimes(1);

    const attempts = db
      .rows('transaction_attempts')
      .slice()
      .sort((a, b) => Number(a.attempt_number) - Number(b.attempt_number));
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      attempt_number: 1,
      provider: 'klarna',
      status: 'failed',
      error_category: 'provider_outage',
    });
    expect(attempts[1]).toMatchObject({
      attempt_number: 2,
      provider: 'scalapay',
      status: 'captured',
    });

    // Two `provider_processing` rows: the initial entry and the fallback switch.
    expect(db.eventSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'provider_processing',
      'authorized',
      'captured',
    ]);
  });

  it('never leaks the decrypted credential into the result', async () => {
    const klarna = fakeAdapter('klarna');
    const { deps } = harness({ enabled: ['klarna'], adapters: { klarna: klarna.adapter } });

    const result = await createBnplCheckout(deps, contextFor('owner'), input());

    expect(JSON.stringify(result)).not.toContain(KLARNA_SECRET);
    expect(JSON.stringify(result)).not.toContain('klarna_password');
  });

  it('does not retry after a hard (conclusive, non-retryable) failure', async () => {
    const klarna = fakeAdapter('klarna', {
      createPayment: async () => {
        throw new Error('declined');
      },
      normalizeError: () => ({
        provider: 'klarna',
        category: 'provider_rejected',
        message: 'declined',
      }),
    });
    const scalapay = fakeAdapter('scalapay');
    const { db, deps } = harness({
      adapters: { klarna: klarna.adapter, scalapay: scalapay.adapter },
    });

    const result = await createBnplCheckout(deps, contextFor('owner'), input());

    expect(result.status).toBe('failed');
    expect(result.provider).toBe('klarna');
    expect(scalapay.createPayment).not.toHaveBeenCalled();
    expect(db.rows('transaction_attempts')).toHaveLength(1);
    expect(db.eventSequence()).toEqual(['initiated', 'routing', 'provider_processing', 'failed']);
  });

  it('never calls Provider B when Provider A\u2019s outcome is unknown', async () => {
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
    const { db, deps } = harness({
      adapters: { klarna: klarna.adapter, scalapay: scalapay.adapter },
    });

    const result = await createBnplCheckout(deps, contextFor('owner'), input());

    expect(result.status).toBe('pending_reconciliation');
    // The critical invariant: an unknown outcome must never trigger a second charge.
    expect(scalapay.createPayment).not.toHaveBeenCalled();
    expect(db.rows('transaction_attempts')).toHaveLength(1);
    expect(db.rows('transaction_attempts')[0]).toMatchObject({
      status: 'pending_reconciliation',
      error_category: 'unknown',
    });
    expect(db.eventSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'pending_reconciliation',
    ]);
  });

  it('leaves Provider A\u2019s outcome standing when the other provider is not enabled', async () => {
    const klarna = fakeAdapter('klarna', {
      createPayment: async () => {
        throw new Error('down');
      },
      normalizeError: () => ({ provider: 'klarna', category: 'provider_outage', message: 'down' }),
    });
    const scalapay = fakeAdapter('scalapay');
    const { db, deps, built } = harness({
      enabled: ['klarna'],
      credentials: { klarna: KLARNA_SECRET },
      adapters: { klarna: klarna.adapter, scalapay: scalapay.adapter },
    });

    const result = await createBnplCheckout(deps, contextFor('owner'), input());

    expect(result.status).toBe('failed');
    expect(built).toEqual(['klarna']);
    expect(scalapay.createPayment).not.toHaveBeenCalled();
    expect(db.rows('transaction_attempts')).toHaveLength(1);
  });

  it('does not fall back to a provider that is enabled but has no stored credential', async () => {
    const klarna = fakeAdapter('klarna', {
      createPayment: async () => {
        throw new Error('down');
      },
      normalizeError: () => ({ provider: 'klarna', category: 'provider_outage', message: 'down' }),
    });
    const { deps, built } = harness({
      enabled: ['klarna', 'scalapay'],
      credentials: { klarna: KLARNA_SECRET },
      adapters: { klarna: klarna.adapter },
    });

    const result = await createBnplCheckout(deps, contextFor('owner'), input());

    expect(result.status).toBe('failed');
    expect(built).toEqual(['klarna']);
  });

  it('drives Provider A to captured with no fallback configured', async () => {
    const klarna = fakeAdapter('klarna');
    const { db, deps } = harness({ enabled: ['klarna'], adapters: { klarna: klarna.adapter } });

    const result = await createBnplCheckout(deps, contextFor('owner'), input());

    expect(result.status).toBe('captured');
    expect(result.provider).toBe('klarna');
    expect(result.providerReference).toBe('ref_klarna');
    expect(db.eventSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'authorized',
      'captured',
    ]);
  });

  it('replays an existing transaction on the same idempotency key without calling the provider again', async () => {
    const klarna = fakeAdapter('klarna');
    const { db, deps } = harness({ enabled: ['klarna'], adapters: { klarna: klarna.adapter } });
    const key = 'order-1-key';

    const first = await createBnplCheckout(
      deps,
      contextFor('owner'),
      input({ idempotency_key: key }),
    );
    const second = await createBnplCheckout(
      deps,
      contextFor('owner'),
      input({ idempotency_key: key }),
    );

    expect(second.replayed).toBe(true);
    expect(second.transactionId).toBe(first.transactionId);
    expect(klarna.createPayment).toHaveBeenCalledTimes(1);
    expect(db.rows('transactions')).toHaveLength(1);
    expect(db.rows('transaction_attempts')).toHaveLength(1);
  });
});

describe('createBnplCheckout — guards', () => {
  it('refuses Provider A when it is not configured for the merchant', async () => {
    const { deps, built } = harness({
      enabled: ['scalapay'],
      credentials: {},
      adapters: {},
    });

    await expect(createBnplCheckout(deps, contextFor('owner'), input())).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(built).toEqual([]);
  });

  it('refuses a merchant that is not on the direct_orchestrator track', async () => {
    const { deps, built } = harness({ adapters: {} });

    await expect(
      createBnplCheckout(deps, contextFor('owner', 'merchant_of_record'), input()),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(built).toEqual([]);
  });

  it('refuses a role without transaction:create', async () => {
    const { deps, built } = harness({ adapters: {} });

    await expect(createBnplCheckout(deps, contextFor('viewer'), input())).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(built).toEqual([]);
  });

  it('404s when the payment link is not owned by the merchant', async () => {
    const { deps } = harness({ adapters: {} });

    await expect(
      createBnplCheckout(
        deps,
        contextFor('owner'),
        input({ payment_link_id: '33333333-3333-4333-8333-333333333333' }),
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
