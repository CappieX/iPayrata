import { describe, expect, it, vi } from 'vitest';

import type {
  ErrorCategory,
  Money,
  NormalizedProviderError,
  PaymentProvider,
  ProviderPaymentResult,
  TransactionStatus,
} from '@payrata/shared';

import {
  type AttemptOutcome,
  type EngineAdapter,
  type NewAttempt,
  type NewTransaction,
  ProviderCallTimeoutError,
  runPayment,
  type StoredAttempt,
  type StoredTransaction,
  type TransactionStore,
  type TransactionTransition,
} from './engine';
import { FinancialInvariantError } from './errors';

const AMOUNT: Money = { amountMinor: 10_500, currency: 'EUR' };

interface AttemptRow {
  readonly id: string;
  readonly transactionId: string;
  readonly attemptNumber: number;
  readonly idempotencyKey: string;
  readonly provider: PaymentProvider;
  status: string;
  providerReference: string | null;
  errorCategory: string | null;
  completedAt: string | null;
}

/** In-memory {@link TransactionStore} used to observe what the engine writes. */
class InMemoryStore implements TransactionStore {
  private counter = 0;
  private readonly byId = new Map<string, StoredTransaction>();
  private readonly idempotencyIndex = new Map<string, string>();
  readonly events: TransactionTransition[] = [];
  readonly attempts = new Map<string, AttemptRow>();

  private nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter}`;
  }

  async findByIdempotencyKey(input: {
    merchantId: string;
    idempotencyKey: string;
  }): Promise<StoredTransaction | null> {
    const id = this.idempotencyIndex.get(`${input.merchantId}|${input.idempotencyKey}`);
    return id === undefined ? null : (this.byId.get(id) ?? null);
  }

  async createTransaction(input: NewTransaction): Promise<StoredTransaction> {
    const transaction: StoredTransaction = {
      id: this.nextId('txn'),
      merchantId: input.merchantId,
      status: 'initiated',
      provider: null,
      attemptId: null,
      providerReference: null,
    };
    this.byId.set(transaction.id, transaction);
    this.idempotencyIndex.set(`${input.merchantId}|${input.idempotencyKey}`, transaction.id);
    return transaction;
  }

  async recordTransition(input: TransactionTransition): Promise<void> {
    // The contract: the status change and the append-only event row are written
    // together, so a transition can never be observed without its event.
    this.events.push(input);
    const current = this.byId.get(input.transactionId);
    if (current === undefined) {
      return;
    }
    this.byId.set(input.transactionId, {
      ...current,
      status: input.newStatus,
      provider: input.patch?.provider ?? current.provider,
      attemptId: input.patch?.currentAttemptId ?? current.attemptId,
    });
  }

  async createAttempt(input: NewAttempt): Promise<StoredAttempt> {
    const id = this.nextId('att');
    this.attempts.set(id, {
      id,
      transactionId: input.transactionId,
      attemptNumber: input.attemptNumber,
      idempotencyKey: input.idempotencyKey,
      provider: input.provider,
      status: 'created',
      providerReference: null,
      errorCategory: null,
      completedAt: null,
    });
    return { id, attemptNumber: input.attemptNumber };
  }

  async updateAttempt(input: AttemptOutcome): Promise<void> {
    const row = this.attempts.get(input.attemptId);
    if (row === undefined) {
      return;
    }
    row.status = input.status;
    if (input.providerReference !== undefined) {
      row.providerReference = input.providerReference;
    }
    if (input.errorCategory !== undefined) {
      row.errorCategory = input.errorCategory;
    }
    if (input.completedAt !== undefined) {
      row.completedAt = input.completedAt;
    }
  }

  /** The statuses recorded in the append-only event log, in order. */
  statusSequence(): TransactionStatus[] {
    return this.events.map((event) => event.newStatus);
  }
}

function result(
  status: TransactionStatus,
  providerReference: string,
  amount: Money = AMOUNT,
  provider: PaymentProvider = 'klarna',
): ProviderPaymentResult {
  return { provider, providerReference, status, amount };
}

function normalize(
  error: unknown,
  category: ErrorCategory = 'provider_outage',
): NormalizedProviderError {
  return {
    provider: 'klarna',
    category,
    message: error instanceof Error ? error.message : String(error),
  };
}

function makeAdapter(overrides: Partial<EngineAdapter> = {}): EngineAdapter {
  return {
    provider: 'klarna',
    createPayment: async (request) => result('initiated', 'ref_create', request.amount),
    authorize: async (request) => result('authorized', 'ref_auth', request.amount),
    capture: async ({ providerReference, amount }) => result('captured', providerReference, amount),
    normalizeError: (error) => normalize(error),
    ...overrides,
  };
}

function baseInput(overrides: Partial<Parameters<typeof runPayment>[1]> = {}) {
  return {
    merchantId: 'merchant_1',
    provider: 'klarna' as PaymentProvider,
    amount: AMOUNT,
    reference: 'ORDER-1',
    returnUrl: 'https://example.test/return',
    idempotencyKey: 'idem-1',
    ...overrides,
  };
}

describe('transaction engine', () => {
  it('drives the happy path and records the full event sequence', async () => {
    const store = new InMemoryStore();
    const adapter = makeAdapter();

    const outcome = await runPayment({ store, getAdapter: () => adapter }, baseInput());

    expect(outcome.status).toBe('captured');
    expect(outcome.providerReference).toBe('ref_auth');
    expect(outcome.replayed).toBe(false);
    expect(store.statusSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'authorized',
      'captured',
    ]);
    // Every event carries the previous status and the acting provider.
    expect(store.events[0]?.previousStatus).toBeNull();
    const authorized = store.events.find((event) => event.newStatus === 'authorized');
    expect(authorized?.previousStatus).toBe('provider_processing');
    expect(authorized?.provider).toBe('klarna');
  });

  it('records a single attempt for the provider call, keyed by transaction + attempt number', async () => {
    const store = new InMemoryStore();
    const adapter = makeAdapter();

    const outcome = await runPayment({ store, getAdapter: () => adapter }, baseInput());

    expect(store.attempts.size).toBe(1);
    const attempt = [...store.attempts.values()][0];
    expect(attempt?.attemptNumber).toBe(1);
    expect(attempt?.transactionId).toBe(outcome.transactionId);
    expect(attempt?.status).toBe('captured');
    expect(attempt?.providerReference).toBe('ref_auth');
    // att_<sha256(transactionId|attemptNumber|provider)>
    expect(attempt?.idempotencyKey).toMatch(/^att_[0-9a-f]{64}$/);
  });

  it('replays an existing transaction for the same idempotency key without calling the provider', async () => {
    const store = new InMemoryStore();
    const createPayment = vi.fn(async (request: Parameters<EngineAdapter['createPayment']>[0]) =>
      result('initiated', 'ref_create', request.amount),
    );
    const adapter = makeAdapter({ createPayment });

    const first = await runPayment({ store, getAdapter: () => adapter }, baseInput());
    const second = await runPayment({ store, getAdapter: () => adapter }, baseInput());

    expect(second.replayed).toBe(true);
    expect(second.transactionId).toBe(first.transactionId);
    expect(second.status).toBe('captured');
    // The provider is called exactly once across both runs.
    expect(createPayment).toHaveBeenCalledTimes(1);
    expect(store.attempts.size).toBe(1);
    expect(store.statusSequence()).toHaveLength(5);
  });

  it('moves to failed on a conclusive createPayment failure', async () => {
    const store = new InMemoryStore();
    const adapter = makeAdapter({
      createPayment: async () => {
        throw new Error('card declined');
      },
      normalizeError: (error) => normalize(error, 'provider_rejected'),
    });

    const outcome = await runPayment({ store, getAdapter: () => adapter }, baseInput());

    expect(outcome.status).toBe('failed');
    expect(store.statusSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'failed',
    ]);
    const attempt = [...store.attempts.values()][0];
    expect(attempt?.status).toBe('failed');
    expect(attempt?.errorCategory).toBe('provider_rejected');
  });

  it('holds the transaction for reconciliation when a provider call times out', async () => {
    const store = new InMemoryStore();
    const adapter = makeAdapter({
      authorize: () => new Promise<ProviderPaymentResult>(() => {}),
    });

    const outcome = await runPayment(
      { store, getAdapter: () => adapter, timeoutMs: 5 },
      baseInput(),
    );

    expect(outcome.status).toBe('pending_reconciliation');
    expect(outcome.providerReference).toBeNull();
    expect(store.statusSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'pending_reconciliation',
    ]);
    const attempt = [...store.attempts.values()][0];
    // A timeout is explicitly an unknown outcome, not a failure.
    expect(attempt?.status).toBe('timed_out');
    expect(attempt?.errorCategory).toBe('unknown');
  });

  it('holds the transaction for reconciliation on an unknown (non-conclusive) error', async () => {
    const store = new InMemoryStore();
    const adapter = makeAdapter({
      authorize: async () => {
        throw new Error('gateway exploded');
      },
      normalizeError: (error) => normalize(error, 'unknown'),
    });

    const outcome = await runPayment({ store, getAdapter: () => adapter }, baseInput());

    expect(outcome.status).toBe('pending_reconciliation');
    const attempt = [...store.attempts.values()][0];
    expect(attempt?.status).toBe('pending_reconciliation');
    expect(attempt?.errorCategory).toBe('unknown');
  });

  it('never marks captured without a confirmed authorization', async () => {
    const store = new InMemoryStore();
    // authorize answers, but with a status that is not a confirmation.
    const adapter = makeAdapter({
      authorize: async (request) => result('initiated', 'ref_auth', request.amount),
    });

    const outcome = await runPayment({ store, getAdapter: () => adapter }, baseInput());

    expect(outcome.status).not.toBe('captured');
    expect(outcome.status).toBe('pending_reconciliation');
    expect(store.statusSequence()).not.toContain('captured');
  });

  it('captures without a second provider call when authorize already reports captured', async () => {
    const store = new InMemoryStore();
    const capture = vi.fn(
      async ({ providerReference, amount }: Parameters<EngineAdapter['capture']>[0]) =>
        result('captured', providerReference, amount),
    );
    const adapter = makeAdapter({
      authorize: async (request) => result('captured', 'ref_auth', request.amount),
      capture,
    });

    const outcome = await runPayment({ store, getAdapter: () => adapter }, baseInput());

    expect(outcome.status).toBe('captured');
    expect(capture).not.toHaveBeenCalled();
    expect(store.statusSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'authorized',
      'captured',
    ]);
  });

  it('holds for reconciliation when a conclusive capture failure has no `failed` edge', async () => {
    const store = new InMemoryStore();
    const adapter = makeAdapter({
      capture: async () => {
        throw new Error('capture refused');
      },
      normalizeError: (error) => normalize(error, 'provider_rejected'),
    });

    const outcome = await runPayment({ store, getAdapter: () => adapter }, baseInput());

    // `authorized` has no `failed` edge in the app state machine, so the engine
    // must not fabricate one — it holds the transaction instead.
    expect(outcome.status).toBe('pending_reconciliation');
    expect(store.statusSequence()).toEqual([
      'initiated',
      'routing',
      'provider_processing',
      'authorized',
      'pending_reconciliation',
    ]);
  });

  it('rejects a non-positive amount before touching the store', async () => {
    const store = new InMemoryStore();
    const adapter = makeAdapter();

    await expect(
      runPayment(
        { store, getAdapter: () => adapter },
        baseInput({ amount: { amountMinor: 0, currency: 'EUR' } }),
      ),
    ).rejects.toBeInstanceOf(FinancialInvariantError);
    expect(store.events).toHaveLength(0);
  });

  it('throws when the resolver returns an adapter for a different provider', async () => {
    const store = new InMemoryStore();
    const adapter = makeAdapter({ provider: 'scalapay' });

    await expect(runPayment({ store, getAdapter: () => adapter }, baseInput())).rejects.toThrow(
      /Adapter mismatch/,
    );
  });

  it('exposes ProviderCallTimeoutError for the timed-out call', () => {
    expect(new ProviderCallTimeoutError(5).message).toContain('5ms');
  });
});
