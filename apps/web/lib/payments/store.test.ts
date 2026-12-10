import { describe, expect, it } from 'vitest';

import type { SupabaseClient } from '@supabase/supabase-js';

import { createSupabaseTransactionStore } from './store';

/**
 * Supabase {@link TransactionStore} — unit tests against a fake PostgREST.
 *
 * The store is the persistence half of the engine, so the properties proven here
 * are the ones the engine's guarantees rest on: the right columns are written,
 * `recordTransition` goes through the atomic RPC (not a bare UPDATE), only the
 * fields a caller supplies are patched onto an attempt, and an unexpected enum
 * value from the database fails loudly instead of being coerced.
 */

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const TIMESTAMP = '2026-01-01T00:00:00.000Z';

type Row = Record<string, unknown>;

interface QueryResult {
  data: Row | null;
  error: { message: string } | null;
}

/** Column defaults the database would apply, so mapped reads look realistic. */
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

  /**
   * Emulates `record_transaction_transition`: it applies the status change and
   * appends the event row together, exactly as the SQL routine does.
   */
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
      actor_type: args.p_actor_type,
      actor_user_id: args.p_actor_user_id,
      provider: args.p_provider,
      reason: args.p_reason,
      metadata: args.p_metadata,
    });
    return { data: null, error: null };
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

function fakeDb(): { db: FakeDb; client: SupabaseClient } {
  const db = new FakeDb();
  return { db, client: db as unknown as SupabaseClient };
}

function store() {
  const { db, client } = fakeDb();
  return { db, client, store: createSupabaseTransactionStore(client) };
}

describe('createSupabaseTransactionStore', () => {
  it('inserts a transaction and maps the row back to the store read model', async () => {
    const { db, store: transactionStore } = store();

    const created = await transactionStore.createTransaction({
      merchantId: MERCHANT_ID,
      idempotencyKey: 'key-1',
      reference: 'ORDER-1',
      description: null,
      amountMinor: 5000,
      currency: 'EUR',
      returnUrl: '',
    });

    expect(created).toEqual({
      id: 'transactions_1',
      merchantId: MERCHANT_ID,
      status: 'initiated',
      provider: null,
      attemptId: null,
      providerReference: null,
    });
    expect(db.rows('transactions')[0]).toMatchObject({
      merchant_id: MERCHANT_ID,
      idempotency_key: 'key-1',
      reference: 'ORDER-1',
      description: null,
      amount_minor: 5000,
      currency: 'EUR',
      return_url: '',
    });
  });

  it('returns null when no transaction matches the idempotency key', async () => {
    const { store: transactionStore } = store();
    expect(
      await transactionStore.findByIdempotencyKey({
        merchantId: MERCHANT_ID,
        idempotencyKey: 'nope',
      }),
    ).toBeNull();
  });

  it('reads the provider reference from the current attempt, not the transaction row', async () => {
    const { db, store: transactionStore } = store();
    db.rows('transactions').push({
      id: 'txn-1',
      merchant_id: MERCHANT_ID,
      status: 'authorized',
      provider: 'stripe',
      current_attempt_id: 'att-1',
      idempotency_key: 'key-1',
    });
    db.rows('transaction_attempts').push({
      id: 'att-1',
      attempt_number: 1,
      provider_reference: 'pi_123',
    });

    const found = await transactionStore.findByIdempotencyKey({
      merchantId: MERCHANT_ID,
      idempotencyKey: 'key-1',
    });

    expect(found).toEqual({
      id: 'txn-1',
      merchantId: MERCHANT_ID,
      status: 'authorized',
      provider: 'stripe',
      attemptId: 'att-1',
      providerReference: 'pi_123',
    });
  });

  it('fails loudly on a status this build does not know', async () => {
    const { db, store: transactionStore } = store();
    db.rows('transactions').push({
      id: 'txn-bad',
      merchant_id: MERCHANT_ID,
      status: 'teleported',
      provider: null,
      current_attempt_id: null,
      idempotency_key: 'key-bad',
    });

    await expect(
      transactionStore.findByIdempotencyKey({ merchantId: MERCHANT_ID, idempotencyKey: 'key-bad' }),
    ).rejects.toMatchObject({ code: 'internal_error' });
  });

  it('fails loudly on a provider this build does not know', async () => {
    const { db, store: transactionStore } = store();
    db.rows('transactions').push({
      id: 'txn-bad',
      merchant_id: MERCHANT_ID,
      status: 'initiated',
      provider: 'paypal',
      current_attempt_id: null,
      idempotency_key: 'key-bad',
    });

    await expect(
      transactionStore.findByIdempotencyKey({ merchantId: MERCHANT_ID, idempotencyKey: 'key-bad' }),
    ).rejects.toMatchObject({ code: 'internal_error' });
  });

  it('records a transition through the atomic RPC, applying the patch', async () => {
    const { db, store: transactionStore } = store();
    db.rows('transactions').push({
      id: 'txn-1',
      merchant_id: MERCHANT_ID,
      status: 'initiated',
      provider: null,
      current_attempt_id: null,
      amount_minor: 5000,
    });

    await transactionStore.recordTransition({
      transactionId: 'txn-1',
      merchantId: MERCHANT_ID,
      previousStatus: 'initiated',
      newStatus: 'routing',
      provider: 'stripe',
      attemptId: 'att-1',
      actorType: 'user',
      actorUserId: USER_ID,
      reason: 'Stripe Connect selected.',
      metadata: { attempt_number: 1 },
      completedAt: TIMESTAMP,
      patch: { provider: 'stripe', currentAttemptId: 'att-1' },
    });

    expect(db.rpcCalls).toEqual([
      {
        fn: 'record_transaction_transition',
        args: {
          p_transaction_id: 'txn-1',
          p_previous_status: 'initiated',
          p_new_status: 'routing',
          p_provider: 'stripe',
          p_attempt_id: 'att-1',
          p_current_attempt_id: 'att-1',
          p_actor_type: 'user',
          p_actor_user_id: USER_ID,
          p_reason: 'Stripe Connect selected.',
          p_metadata: { attempt_number: 1 },
        },
      },
    ]);
    // The status change and the event row are written together.
    expect(db.rows('transactions')[0]).toMatchObject({ status: 'routing', provider: 'stripe' });
    expect(db.rows('transaction_events')).toHaveLength(1);
    expect(db.rows('transaction_events')[0]).toMatchObject({
      transaction_id: 'txn-1',
      merchant_id: MERCHANT_ID,
      previous_status: 'initiated',
      new_status: 'routing',
    });
  });

  it('sends null for the current attempt and previous status when there is no patch', async () => {
    const { db, store: transactionStore } = store();
    db.rows('transactions').push({
      id: 'txn-1',
      merchant_id: MERCHANT_ID,
      status: 'initiated',
      provider: null,
      current_attempt_id: null,
      amount_minor: 5000,
    });

    await transactionStore.recordTransition({
      transactionId: 'txn-1',
      merchantId: MERCHANT_ID,
      previousStatus: null,
      newStatus: 'initiated',
      provider: null,
      attemptId: null,
      actorType: 'user',
      actorUserId: USER_ID,
      reason: 'Transaction created.',
      metadata: { provider: 'stripe' },
      completedAt: TIMESTAMP,
    });

    const call = db.rpcCalls[0];
    expect(call?.args.p_previous_status).toBeNull();
    expect(call?.args.p_current_attempt_id).toBeNull();
    expect(call?.args.p_provider).toBeNull();
  });

  it('surfaces an RPC failure as an internal error rather than swallowing it', async () => {
    const { store: transactionStore } = store();

    await expect(
      transactionStore.recordTransition({
        transactionId: 'missing',
        merchantId: MERCHANT_ID,
        previousStatus: null,
        newStatus: 'initiated',
        provider: null,
        attemptId: null,
        actorType: 'user',
        actorUserId: USER_ID,
        reason: null,
        metadata: {},
        completedAt: TIMESTAMP,
      }),
    ).rejects.toMatchObject({ code: 'internal_error' });
  });

  it('creates an attempt and returns its id and attempt number', async () => {
    const { db, store: transactionStore } = store();

    const attempt = await transactionStore.createAttempt({
      transactionId: 'txn-1',
      merchantId: MERCHANT_ID,
      attemptNumber: 1,
      provider: 'stripe',
      idempotencyKey: 'att_key',
      amountMinor: 5000,
      currency: 'EUR',
      startedAt: TIMESTAMP,
    });

    expect(attempt).toEqual({ id: 'transaction_attempts_1', attemptNumber: 1 });
    expect(db.rows('transaction_attempts')[0]).toMatchObject({
      transaction_id: 'txn-1',
      merchant_id: MERCHANT_ID,
      attempt_number: 1,
      provider: 'stripe',
      idempotency_key: 'att_key',
      amount_minor: 5000,
      currency: 'EUR',
      started_at: TIMESTAMP,
    });
  });

  it('patches only the fields a caller supplies, so an in-flight update keeps the outcome', async () => {
    const { db, store: transactionStore } = store();
    db.rows('transaction_attempts').push({
      id: 'att-1',
      attempt_number: 1,
      status: 'created',
      provider_reference: 'pi_1',
    });

    // An intermediate 'processing' update without a reference must not blank it.
    await transactionStore.updateAttempt({ attemptId: 'att-1', status: 'processing' });
    expect(db.rows('transaction_attempts')[0]).toMatchObject({
      status: 'processing',
      provider_reference: 'pi_1',
    });

    await transactionStore.updateAttempt({
      attemptId: 'att-1',
      status: 'captured',
      providerReference: 'pi_2',
      responsePayload: { id: 'pi_2' },
      completedAt: '2026-01-02T00:00:00.000Z',
    });
    expect(db.rows('transaction_attempts')[0]).toMatchObject({
      status: 'captured',
      provider_reference: 'pi_2',
      response_payload: { id: 'pi_2' },
      completed_at: '2026-01-02T00:00:00.000Z',
    });
  });

  it('writes error fields when a caller supplies them', async () => {
    const { db, store: transactionStore } = store();
    db.rows('transaction_attempts').push({ id: 'att-1', attempt_number: 1, status: 'created' });

    await transactionStore.updateAttempt({
      attemptId: 'att-1',
      status: 'failed',
      errorCategory: 'provider_rejected',
      errorMessage: 'card declined',
    });

    expect(db.rows('transaction_attempts')[0]).toMatchObject({
      status: 'failed',
      error_category: 'provider_rejected',
      error_message: 'card declined',
    });
  });

  it('treats an update with no matching row as a no-op', async () => {
    const { store: transactionStore } = store();
    await expect(
      transactionStore.updateAttempt({ attemptId: 'missing', status: 'failed' }),
    ).resolves.toBeUndefined();
  });
});
