import {
  DEFAULT_PROVIDER_TIMEOUT_MS,
  type AttemptStatus,
  type Currency,
  type ErrorCategory,
  type Money,
  type NormalizedProviderError,
  type PaymentProvider,
  type PaymentRequest,
  type ProviderPaymentResult,
  type TransactionStatus,
} from '@payrata/shared';

import { PaymentDomainError } from './errors';
import { canFallbackToNextProvider, isConclusiveFailure } from './error-classification';
import { attemptIdempotencyKey, transactionIdempotencyKey } from './idempotency';
import {
  assertCaptureAllowed,
  assertCapturableFromProviderResult,
  assertPositiveAmount,
} from './invariants';
import { assertTransition, canTransition } from './state-machine';

/**
 * Transaction engine.
 *
 * Drives the M2 state machine from `initiated` to a terminal outcome by calling a
 * provider adapter. It is deliberately persistence-agnostic: the store and the
 * adapter resolver are injected ports, so the engine depends only on
 * @payrata/shared and can be unit-tested with in-memory fakes. The Supabase
 * implementation of {@link TransactionStore} lives in the web app
 * (apps/web/lib/payments), not here.
 *
 * Guarantees this module exists to provide:
 *
 *   * every status change goes through {@link assertTransition} — the same graph
 *     the database trigger enforces — and is written to the append-only
 *     `transaction_events` log by the store's `recordTransition`;
 *   * one provider is called per run (no waterfall; that is M9) and each attempt
 *     is recorded in `transaction_attempts`, keyed so a retry cannot duplicate
 *     it (`transaction_id` + `attempt_number`);
 *   * a transaction is idempotent on `(merchant_id, idempotency_key)`: replaying
 *     the same request returns the original transaction without calling the
 *     provider again;
 *   * an *unknown* provider outcome — including a call the engine had to abandon
 *     on timeout — becomes `pending_reconciliation`, never `failed`;
 *   * the transaction is only moved to `captured` when a provider result
 *     confirms an authorization ({@link assertCapturableFromProviderResult}),
 *     never on a bare status update.
 */

/** Actor recorded against an event row (mirror of the DB check constraint). */
export type EventActorType = 'user' | 'system' | 'webhook' | 'platform_admin';

/** Columns the engine may patch on a transaction alongside a status change. */
export interface TransactionPatch {
  readonly provider?: PaymentProvider;
  readonly currentAttemptId?: string;
}

/** Read model of a persisted transaction. */
export interface StoredTransaction {
  readonly id: string;
  readonly merchantId: string;
  readonly status: TransactionStatus;
  readonly provider: PaymentProvider | null;
  readonly attemptId: string | null;
  /** Latest provider reference known for the transaction's current attempt. */
  readonly providerReference: string | null;
}

/** Input to create the transaction row (status always starts at `initiated`). */
export interface NewTransaction {
  readonly merchantId: string;
  readonly idempotencyKey: string;
  readonly reference: string;
  readonly description: string | null;
  readonly amountMinor: number;
  readonly currency: Currency;
  readonly returnUrl: string;
}

/** A status change plus the matching append-only event row. */
export interface TransactionTransition {
  readonly transactionId: string;
  readonly merchantId: string;
  readonly previousStatus: TransactionStatus | null;
  readonly newStatus: TransactionStatus;
  readonly provider: PaymentProvider | null;
  readonly attemptId: string | null;
  readonly actorType: EventActorType;
  readonly actorUserId: string | null;
  readonly reason: string | null;
  readonly metadata: Record<string, unknown>;
  readonly completedAt: string;
  readonly patch?: TransactionPatch;
}

/** Input to create a provider attempt row. */
export interface NewAttempt {
  readonly transactionId: string;
  readonly merchantId: string;
  readonly attemptNumber: number;
  readonly provider: PaymentProvider;
  readonly idempotencyKey: string;
  readonly amountMinor: number;
  readonly currency: Currency;
  readonly startedAt: string;
}

export interface StoredAttempt {
  readonly id: string;
  readonly attemptNumber: number;
}

/** A terminal (or in-flight) update to an attempt row. */
export interface AttemptOutcome {
  readonly attemptId: string;
  readonly status: AttemptStatus;
  readonly providerReference?: string | null;
  readonly errorCategory?: ErrorCategory | null;
  readonly errorMessage?: string | null;
  readonly requestPayload?: unknown;
  readonly responsePayload?: unknown;
  readonly completedAt?: string | null;
}

/**
 * Persistence port. The only module that knows how a transition is stored is the
 * implementation: `recordTransition` must write the status change *and* the
 * append-only event row together, so a transition can never be observed without
 * its event.
 */
export interface TransactionStore {
  findByIdempotencyKey(input: {
    merchantId: string;
    idempotencyKey: string;
  }): Promise<StoredTransaction | null>;
  createTransaction(input: NewTransaction): Promise<StoredTransaction>;
  recordTransition(input: TransactionTransition): Promise<void>;
  createAttempt(input: NewAttempt): Promise<StoredAttempt>;
  updateAttempt(input: AttemptOutcome): Promise<void>;
}

/**
 * The subset of the provider adapter contract the engine needs.
 *
 * Declared locally (structurally) rather than imported from
 * `@payrata/provider-adapters` so this package keeps its single dependency on
 * @payrata/shared; a real `PaymentProviderAdapter` satisfies it unchanged.
 */
export interface EngineAdapter {
  readonly provider: PaymentProvider;
  createPayment(request: PaymentRequest): Promise<ProviderPaymentResult>;
  authorize(request: PaymentRequest): Promise<ProviderPaymentResult>;
  capture(input: { providerReference: string; amount: Money }): Promise<ProviderPaymentResult>;
  normalizeError(error: unknown): NormalizedProviderError;
}

export interface TransactionEngineOptions {
  readonly store: TransactionStore;
  readonly getAdapter: (provider: PaymentProvider) => EngineAdapter;
  /** Per provider call timeout, in ms. Defaults to {@link DEFAULT_PROVIDER_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Clock, injectable for deterministic tests. */
  readonly now?: () => Date;
}

export interface RunPaymentInput {
  readonly merchantId: string;
  readonly provider: PaymentProvider;
  readonly amount: Money;
  readonly reference: string;
  readonly description?: string;
  readonly returnUrl: string;
  /** Caller-supplied idempotency key; hashed into the internal transaction key. */
  readonly idempotencyKey: string;
  readonly actorUserId?: string | null;
}

export interface PaymentRunResult {
  readonly transactionId: string;
  readonly status: TransactionStatus;
  readonly provider: PaymentProvider;
  readonly providerReference: string | null;
  readonly amount: Money;
  readonly attemptId: string | null;
  /** True when the result came from an existing transaction (idempotent replay). */
  readonly replayed: boolean;
}

/** Raised when a provider call exceeds the engine's timeout. The outcome is unknown. */
export class ProviderCallTimeoutError extends PaymentDomainError {
  constructor(ms: number) {
    super(`Provider did not respond within ${ms}ms; the outcome is unknown.`);
  }
}

type ProviderCall<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: NormalizedProviderError; readonly timedOut: boolean };

/** Races a promise against a timeout, rejecting with {@link ProviderCallTimeoutError}. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) {
    return promise;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ProviderCallTimeoutError(ms)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Runs a provider call, normalizing both transport failures and timeouts. */
async function callProvider<T>(
  adapter: EngineAdapter,
  timeoutMs: number,
  call: () => Promise<T>,
): Promise<ProviderCall<T>> {
  try {
    const value = await withTimeout(call(), timeoutMs);
    return { ok: true, value };
  } catch (error) {
    if (error instanceof ProviderCallTimeoutError) {
      // The request may already have been applied at the provider, so the outcome
      // is explicitly unknown rather than a failure.
      return {
        ok: false,
        timedOut: true,
        error: { provider: adapter.provider, category: 'unknown', message: error.message },
      };
    }
    return { ok: false, timedOut: false, error: adapter.normalizeError(error) };
  }
}

/**
 * The transaction status a failed attempt resolves to.
 *
 * An unknown outcome is never a failure. A conclusive failure is only recorded as
 * `failed` when the current state allows it; from a state where it does not
 * (notably `authorized`, where the app graph has no `failed` edge but the
 * database does) the transaction is held for reconciliation instead, so the
 * engine can never emit a transition the state machine refuses.
 */
function failureStatus(
  current: TransactionStatus,
  error: NormalizedProviderError,
): TransactionStatus {
  if (!isConclusiveFailure(error)) {
    return 'pending_reconciliation';
  }
  return canTransition(current, 'failed') ? 'failed' : 'pending_reconciliation';
}

function attemptStatusForFailure(error: NormalizedProviderError, timedOut: boolean): AttemptStatus {
  if (timedOut) {
    return 'timed_out';
  }
  return error.category === 'unknown' ? 'pending_reconciliation' : 'failed';
}

/** The next transaction status a provider result implies, or null when inconclusive. */
function statusFromProviderResult(result: ProviderPaymentResult): TransactionStatus | null {
  switch (result.status) {
    case 'authorized':
      return 'authorized';
    case 'captured':
      return 'captured';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'cancelled';
    case 'pending_reconciliation':
      return 'pending_reconciliation';
    default:
      return null;
  }
}

const CREATED_REASON = 'Transaction created.';
const ROUTING_REASON = 'Provider selected.';
const PROCESSING_REASON = 'Provider accepted the payment for processing.';
const AUTHORIZED_REASON = 'Provider confirmed the authorization.';
const CAPTURED_REASON = 'Provider confirmed the capture.';
const RECONCILIATION_REASON = 'Provider outcome could not be determined; held for reconciliation.';

/**
 * Drives a single payment through the state machine.
 *
 * @throws {FinancialInvariantError} when `input.amount` is not positive.
 * @throws {InvalidTransactionTransitionError} when a transition the engine wants
 *   is not in the graph (which would indicate a programming error, not bad input).
 */
export async function runPayment(
  options: TransactionEngineOptions,
  input: RunPaymentInput,
): Promise<PaymentRunResult> {
  assertPositiveAmount(input.amount.amountMinor);

  const now = options.now ?? ((): Date => new Date());
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const idempotencyKey = transactionIdempotencyKey(input.merchantId, input.idempotencyKey);

  const existing = await options.store.findByIdempotencyKey({
    merchantId: input.merchantId,
    idempotencyKey,
  });
  if (existing) {
    return {
      transactionId: existing.id,
      status: existing.status,
      provider: existing.provider ?? input.provider,
      providerReference: existing.providerReference,
      amount: input.amount,
      attemptId: existing.attemptId,
      replayed: true,
    };
  }

  const adapter = options.getAdapter(input.provider);
  if (adapter.provider !== input.provider) {
    throw new PaymentDomainError(
      `Adapter mismatch: requested '${input.provider}' but the resolver returned '${adapter.provider}'.`,
    );
  }

  const actorType: EventActorType = input.actorUserId ? 'user' : 'system';
  const actorUserId = input.actorUserId ?? null;

  const transition = async (
    transaction: StoredTransaction,
    newStatus: TransactionStatus,
    reason: string,
    metadata: Record<string, unknown> = {},
    patch?: TransactionPatch,
  ): Promise<StoredTransaction> => {
    assertTransition(transaction.status, newStatus);
    await options.store.recordTransition({
      transactionId: transaction.id,
      merchantId: transaction.merchantId,
      previousStatus: transaction.status,
      newStatus,
      provider: patch?.provider ?? transaction.provider,
      attemptId: transaction.attemptId,
      actorType,
      actorUserId,
      reason,
      metadata,
      completedAt: now().toISOString(),
      ...(patch !== undefined ? { patch } : {}),
    });
    return {
      ...transaction,
      status: newStatus,
      provider: patch?.provider ?? transaction.provider,
    };
  };

  // --- initiated -----------------------------------------------------------
  let transaction = await options.store.createTransaction({
    merchantId: input.merchantId,
    idempotencyKey,
    reference: input.reference,
    description: input.description ?? null,
    amountMinor: input.amount.amountMinor,
    currency: input.amount.currency,
    returnUrl: input.returnUrl,
  });
  await options.store.recordTransition({
    transactionId: transaction.id,
    merchantId: transaction.merchantId,
    previousStatus: null,
    newStatus: 'initiated',
    provider: null,
    attemptId: null,
    actorType,
    actorUserId,
    reason: CREATED_REASON,
    metadata: { provider: input.provider },
    completedAt: now().toISOString(),
  });

  // --- attempt + routing ---------------------------------------------------
  const attempt = await options.store.createAttempt({
    transactionId: transaction.id,
    merchantId: input.merchantId,
    attemptNumber: 1,
    provider: input.provider,
    idempotencyKey: attemptIdempotencyKey({
      transactionId: transaction.id,
      attemptNumber: 1,
      provider: input.provider,
    }),
    amountMinor: input.amount.amountMinor,
    currency: input.amount.currency,
    startedAt: now().toISOString(),
  });
  transaction = { ...transaction, attemptId: attempt.id };

  transaction = await transition(
    transaction,
    'routing',
    ROUTING_REASON,
    {
      attempt_number: attempt.attemptNumber,
    },
    { provider: input.provider, currentAttemptId: attempt.id },
  );

  // Enter `provider_processing` *before* the first provider call. The request is
  // in flight from this point, and the app state machine (unlike the database)
  // has no `routing -> pending_reconciliation` edge, so an indeterminate outcome
  // must be reconciled from a state that can reach it.
  transaction = await transition(transaction, 'provider_processing', PROCESSING_REASON, {
    attempt_number: attempt.attemptNumber,
  });

  const request: PaymentRequest = {
    merchantId: input.merchantId,
    amount: input.amount,
    reference: input.reference,
    ...(input.description !== undefined ? { description: input.description } : {}),
    returnUrl: input.returnUrl,
    idempotencyKey,
  };

  const fail = async (
    current: StoredTransaction,
    error: NormalizedProviderError,
    timedOut: boolean,
    callName: string,
  ): Promise<PaymentRunResult> => {
    const next = failureStatus(current.status, error);
    await options.store.updateAttempt({
      attemptId: attempt.id,
      status: attemptStatusForFailure(error, timedOut),
      errorCategory: error.category,
      errorMessage: error.message,
      completedAt: now().toISOString(),
    });
    const updated = await transition(
      current,
      next,
      next === 'failed' ? `${callName} failed.` : RECONCILIATION_REASON,
      {
        call: callName,
        error_category: error.category,
        retryable: canFallbackToNextProvider(error),
      },
    );
    return {
      transactionId: updated.id,
      status: updated.status,
      provider: input.provider,
      providerReference: null,
      amount: input.amount,
      attemptId: attempt.id,
      replayed: false,
    };
  };

  // --- createPayment (already in provider_processing) ----------------------
  const created = await callProvider(adapter, timeoutMs, () => adapter.createPayment(request));
  if (!created.ok) {
    return fail(transaction, created.error, created.timedOut, 'createPayment');
  }
  const createdStatus = statusFromProviderResult(created.value);
  if (createdStatus === 'failed' || createdStatus === 'cancelled') {
    return fail(
      transaction,
      {
        provider: input.provider,
        category: 'provider_rejected',
        message: `Provider reported '${created.value.status}' when creating the payment.`,
      },
      false,
      'createPayment',
    );
  }
  if (createdStatus === 'pending_reconciliation') {
    return fail(
      transaction,
      {
        provider: input.provider,
        category: 'unknown',
        message: `Provider reported '${created.value.status}' when creating the payment.`,
      },
      false,
      'createPayment',
    );
  }
  await options.store.updateAttempt({
    attemptId: attempt.id,
    status: 'processing',
    providerReference: created.value.providerReference,
    responsePayload: created.value,
  });

  // --- authorize -> authorized ---------------------------------------------
  const authorized = await callProvider(adapter, timeoutMs, () => adapter.authorize(request));
  if (!authorized.ok) {
    return fail(transaction, authorized.error, authorized.timedOut, 'authorize');
  }
  const authorizedStatus = statusFromProviderResult(authorized.value);
  if (authorizedStatus !== 'authorized' && authorizedStatus !== 'captured') {
    // The provider answered, but not with a confirmed authorization. A reported
    // failure/cancellation is conclusive; anything else is an indeterminate
    // outcome. In neither case may the transaction be captured.
    return fail(
      transaction,
      {
        provider: input.provider,
        category:
          authorizedStatus === 'failed' || authorizedStatus === 'cancelled'
            ? 'provider_rejected'
            : 'unknown',
        message: `Provider reported '${authorized.value.status}' after authorize.`,
      },
      false,
      'authorize',
    );
  }
  await options.store.updateAttempt({
    attemptId: attempt.id,
    status: 'authorized',
    providerReference: authorized.value.providerReference,
    responsePayload: authorized.value,
  });
  transaction = await transition(transaction, 'authorized', AUTHORIZED_REASON, {
    provider_reference: authorized.value.providerReference,
  });

  const providerReference = authorized.value.providerReference;

  // A provider that already reports the payment captured needs no capture call.
  if (authorizedStatus === 'captured') {
    assertCapturableFromProviderResult(authorized.value.status);
    assertCaptureAllowed(transaction.status);
    await options.store.updateAttempt({
      attemptId: attempt.id,
      status: 'captured',
      providerReference,
      completedAt: now().toISOString(),
    });
    const captured = await transition(transaction, 'captured', CAPTURED_REASON, {
      provider_reference: providerReference,
      confirmed_by: 'authorize',
    });
    return {
      transactionId: captured.id,
      status: captured.status,
      provider: input.provider,
      providerReference,
      amount: input.amount,
      attemptId: attempt.id,
      replayed: false,
    };
  }

  // --- capture -> captured -------------------------------------------------
  const captured = await callProvider(adapter, timeoutMs, () =>
    adapter.capture({ providerReference, amount: input.amount }),
  );
  if (!captured.ok) {
    return fail(transaction, captured.error, captured.timedOut, 'capture');
  }
  assertCapturableFromProviderResult(captured.value.status);
  assertCaptureAllowed(transaction.status);
  await options.store.updateAttempt({
    attemptId: attempt.id,
    status: 'captured',
    providerReference: captured.value.providerReference,
    responsePayload: captured.value,
    completedAt: now().toISOString(),
  });
  const done = await transition(transaction, 'captured', CAPTURED_REASON, {
    provider_reference: captured.value.providerReference,
  });
  return {
    transactionId: done.id,
    status: done.status,
    provider: input.provider,
    providerReference: captured.value.providerReference,
    amount: input.amount,
    attemptId: attempt.id,
    replayed: false,
  };
}
