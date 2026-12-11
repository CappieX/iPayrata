import { describe, expect, it, vi } from 'vitest';

import type { PaymentProviderAdapter } from '@payrata/provider-adapters';
import type { MerchantRole } from '@payrata/security';
import type {
  Money,
  NormalizedProviderError,
  PaymentProvider,
  ProviderPaymentResult,
} from '@payrata/shared';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { ActorContext, MerchantMembership } from '../auth/context';
import { captureTransaction, type CaptureDeps } from './capture';

/**
 * Capture endpoint service — unit tests against a fake PostgREST and a mocked
 * provider adapter.
 *
 * Capture is the money-moving half of a two-phase payment, so the properties
 * asserted here are the safety ones: it only runs from `authorized` (a 409
 * otherwise), it re-derives authorization from live membership (403), it treats
 * an invisible transaction as non-existent (404), and it moves the transaction to
 * `captured` *only* on a provider-confirmed capture — a decline leaves it
 * `authorized` with the failure recorded as an event.
 */

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_MERCHANT_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const TIMESTAMP = '2026-01-01T00:00:00.000Z';
const KLARNA_SECRET = 'klarna_user:klarna_password';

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

  then<TResult1 = QueryResult, TResult2 = never>(
    onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.exec().then(onfulfilled, onrejected);
  }
}

interface AdapterOps {
  capture?: (input: { providerReference: string; amount: Money }) => Promise<ProviderPaymentResult>;
  normalizeError?: (error: unknown) => NormalizedProviderError;
}

interface FakeAdapter {
  adapter: PaymentProviderAdapter;
  capture: ReturnType<typeof vi.fn>;
}

function fakeAdapter(provider: PaymentProvider, ops: AdapterOps = {}): FakeAdapter {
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
      category: 'provider_rejected',
      message: String(error),
    }));
  const adapter = { provider, capture, normalizeError } as unknown as PaymentProviderAdapter;
  return { adapter, capture };
}

function membership(role: MerchantRole): MerchantMembership {
  return {
    merchantId: MERCHANT_ID,
    role,
    track: 'direct_orchestrator',
    legalName: 'Test Merchant Srl',
    tradingName: null,
    joinedAt: TIMESTAMP,
  };
}

function contextFor(role: MerchantRole): ActorContext {
  const member = membership(role);
  return {
    userId: USER_ID,
    email: 'member@example.com',
    profile: { id: USER_ID, email: 'member@example.com', fullName: 'Test Member', isActive: true },
    isPlatformAdmin: false,
    memberships: [member],
    activeMerchant: member,
  };
}

function transactionRow(overrides: Row = {}): Row {
  return {
    id: 'txn-1',
    merchant_id: MERCHANT_ID,
    status: 'authorized',
    provider: 'klarna',
    current_attempt_id: 'att-1',
    amount_minor: 5000,
    currency: 'EUR',
    ...overrides,
  };
}

interface HarnessOptions {
  /** The transaction the RLS-scoped read returns; null means "not visible". */
  transaction?: Row | null;
  /** The attempt row the provider reference is read from; null means "no attempt". */
  attempt?: Row | null;
  /** Providers with an enabled merchant_provider_configs row. Default: klarna. */
  enabled?: PaymentProvider[];
  /** The stored credential; null means "enabled but not configured". */
  credential?: string | null;
  adapter?: PaymentProviderAdapter;
}

function harness(options: HarnessOptions = {}): { db: FakeDb; deps: CaptureDeps } {
  const db = new FakeDb();

  const transaction = options.transaction === undefined ? transactionRow() : options.transaction;
  if (transaction) {
    db.rows('transactions').push(transaction);
  }
  const attempt =
    options.attempt === undefined ? { id: 'att-1', provider_reference: 'K-ref' } : options.attempt;
  if (attempt) {
    db.rows('transaction_attempts').push(attempt);
  }

  for (const provider of options.enabled ?? ['klarna']) {
    db.rows('merchant_provider_configs').push({
      merchant_id: MERCHANT_ID,
      provider,
      environment: 'sandbox',
      is_enabled: true,
      priority: 1,
    });
  }
  const credential = options.credential === undefined ? KLARNA_SECRET : options.credential;
  if (credential !== null) {
    db.credentials.set('klarna', credential);
  }

  const adapter = options.adapter ?? fakeAdapter('klarna').adapter;
  const deps: CaptureDeps = {
    client: db as unknown as SupabaseClient,
    now: () => new Date(TIMESTAMP),
    buildAdapter: () => adapter,
  };
  return { db, deps };
}

describe('captureTransaction — confirmed capture', () => {
  it('captures an authorized transaction on a confirmed provider capture', async () => {
    const fake = fakeAdapter('klarna');
    const { db, deps } = harness({ adapter: fake.adapter });

    const result = await captureTransaction(deps, contextFor('owner'), 'txn-1');

    expect(result).toMatchObject({ transactionId: 'txn-1', status: 'captured', captured: true });
    expect(fake.capture).toHaveBeenCalledWith({
      providerReference: 'K-ref',
      amount: { amountMinor: 5000, currency: 'EUR' },
    });
    expect(db.rows('transactions')[0]).toMatchObject({
      status: 'captured',
      provider: 'klarna',
      captured_amount_minor: 5000,
    });
    expect(db.rows('transaction_attempts')[0]).toMatchObject({
      status: 'captured',
      provider_reference: 'K-ref',
    });
    // One transition: authorized -> captured.
    expect(db.eventSequence()).toEqual(['captured']);
  });
});

describe('captureTransaction — provider decline', () => {
  it('keeps the transaction authorized when the provider declines the capture', async () => {
    const fake = fakeAdapter('klarna', {
      capture: async () => {
        throw new Error('capture refused');
      },
      normalizeError: () => ({
        provider: 'klarna',
        category: 'provider_rejected',
        message: 'capture refused',
      }),
    });
    const { db, deps } = harness({ adapter: fake.adapter });

    const result = await captureTransaction(deps, contextFor('owner'), 'txn-1');

    expect(result).toMatchObject({ status: 'authorized', captured: false });
    // The transaction did not move ...
    expect(db.rows('transactions')[0]).toMatchObject({ status: 'authorized' });
    // ... the failed attempt is recorded ...
    expect(db.rows('transaction_attempts')[0]).toMatchObject({
      status: 'failed',
      error_category: 'provider_rejected',
      error_message: 'capture refused',
    });
    // ... and the failure is an append-only same-status event.
    expect(db.eventSequence()).toEqual(['authorized']);
  });

  it('keeps the transaction authorized when the provider does not confirm the capture', async () => {
    const fake = fakeAdapter('klarna', {
      capture: async ({ providerReference, amount }) => ({
        provider: 'klarna',
        providerReference,
        status: 'authorized',
        amount,
      }),
    });
    const { db, deps } = harness({ adapter: fake.adapter });

    const result = await captureTransaction(deps, contextFor('owner'), 'txn-1');

    expect(result).toMatchObject({ status: 'authorized', captured: false });
    expect(db.rows('transactions')[0]).toMatchObject({ status: 'authorized' });
    // An indeterminate provider answer is recorded as `unknown`, not a failure.
    expect(db.rows('transaction_attempts')[0]).toMatchObject({
      status: 'failed',
      error_category: 'unknown',
    });
  });
});

describe('captureTransaction — guards', () => {
  it('409s when the transaction is not authorized', async () => {
    const { deps } = harness({ transaction: transactionRow({ status: 'captured' }) });

    await expect(captureTransaction(deps, contextFor('owner'), 'txn-1')).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('404s when the transaction is not visible to the caller', async () => {
    const { deps } = harness({ transaction: null });

    await expect(
      captureTransaction(deps, contextFor('owner'), 'txn-missing'),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('403s when the caller is not a member of the transaction\u2019s merchant', async () => {
    const { deps } = harness({
      transaction: transactionRow({ merchant_id: OTHER_MERCHANT_ID }),
    });

    await expect(captureTransaction(deps, contextFor('owner'), 'txn-1')).rejects.toMatchObject({
      code: 'merchant_access_denied',
    });
  });

  it('403s when the caller\u2019s role lacks transaction:update', async () => {
    const { deps } = harness();

    await expect(captureTransaction(deps, contextFor('viewer'), 'txn-1')).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('409s when the transaction\u2019s attempt has no provider reference', async () => {
    const { deps } = harness({ attempt: { id: 'att-1', provider_reference: null } });

    await expect(captureTransaction(deps, contextFor('owner'), 'txn-1')).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('409s when the provider is not configured for the merchant', async () => {
    const { deps } = harness({ credential: null });

    await expect(captureTransaction(deps, contextFor('owner'), 'txn-1')).rejects.toMatchObject({
      code: 'conflict',
    });
  });
});
