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
 *   * a caller may supply a *chain* of providers (`provider` first, then
 *     `fallbackProviders`). Fallback is tried only after a conclusive, retryable
 *     failure, and each provider call is recorded in `transaction_attempts`,
 *     keyed so a retry cannot duplicate it (`transaction_id` + `attempt_number`);
 *   * a transaction is idempotent on `(merchant_id, idempotency_key)`: replaying
 *     the same request returns the original transaction without calling the
 *     provider again;
 *   * an *unknown* provider outcome — including a call the engine had to abandon
 *     on timeout — becomes `pending_reconciliation`, never `failed`;
 *   * the transaction is only moved to `captured` when a provider result
 *     confirms an authorization ({@link assertCapturableFromProviderResult}),
 *     never on a bare status update.
 *
 * Waterfall decision table (M9)
 * -----------------------------
 * When `input.fallbackProviders` names at least one further provider, the engine
 * tries them in order after a failure of the previous one. The decision is driven
 * by the normalized error's *classification*, and only from `provider_processing`
 * — i.e. before any authorization exists — because retrying after an
 * authorization would create a second, duplicate payment.
 *
 * | Provider A outcome            | Action                                                        |
 * | ----------------------------- | ------------------------------------------------------------- |
 * | soft error (`canFallbackToNextProvider`) | Retry with Provider B (if configured). Record attempt 2. |
 * | hard error (conclusive, not retryable)   | No retry. Transition to `failed`.                       |
 * | unknown (timeout, network)               | Transition to `pending_reconciliation`. **Never retry.** |
 *
 * The critical invariant: if Provider A's outcome is **unknown**, Provider B is
 * never called. A timeout does not mean failure — the request may already have
 * been applied at the provider — so retrying risks a double charge. This is the
 * single most important rule in the waterfall, and it is enforced by
 * {@link canFallbackToNextProvider} (which requires a *conclusive* failure)
 * rather than by the calling code.
 *
 * Every provider call records a `transaction_attempts` row (`attempt_number` 1 =
 * A, 2 = B); every status change — and the provider switch when falling back —
 * records a `transaction_events` row.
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
  /** Provider A — always tried first. */
  readonly provider: PaymentProvider;
  /**
   * Providers tried, in order, only after Provider A (or the previous fallback)
   * fails with a *conclusive, retryable* error. The engine does not know which
   * providers a merchant has configured; the caller supplies this list already
   * filtered to the ones that are (enabled config + stored credential). An empty
   * or omitted list means no waterfall: Provider A's outcome stands.
   */
  readonly fallbackProviders?: readonly PaymentProvider[];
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
const FALLBACK_REASON = 'Provider failed conclusively; falling back to the next provider.';
const AUTHORIZED_REASON = 'Provider confirmed the authorization.';
const CAPTURED_REASON = 'Provider confirmed the capture.';
const RECONCILIATION_REASON = 'Provider outcome could not be determined; held for reconciliation.';

/**
 * Provider A first, then the fallbacks, with duplicates removed. The primary is
 * never re-tried as its own fallback, so `['klarna'], ['klarna', 'scalapay']`
 * cannot call Klarna twice.
 */
function buildProviderChain(
  primary: PaymentProvider,
  fallbacks: readonly PaymentProvider[] | undefined,
): readonly PaymentProvider[] {
  const chain: PaymentProvider[] = [primary];
  for (const provider of fallbacks ?? []) {
    if (!chain.includes(provider)) {
      chain.push(provider);
    }
  }
  return chain;
}

/**
 * The outcome of one provider attempt: either a finished run, or a failure the
 * caller must route (fall back or fail).
 */
type AttemptRun =
  | { readonly kind: 'success'; readonly result: PaymentRunResult }
  | {
      readonly kind: 'failure';
      readonly transaction: StoredTransaction;
      readonly error: NormalizedProviderError;
      readonly timedOut: boolean;
      readonly callName: string;
    };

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

  // Resolve every provider in the chain up front: a mis-wired resolver should
  // fail before anything is written, not halfway through a live payment.
  const chain = buildProviderChain(input.provider, input.fallbackProviders);
  const plan = chain.map((provider) => {
    const adapter = options.getAdapter(provider);
    if (adapter.provider !== provider) {
      throw new PaymentDomainError(
        `Adapter mismatch: requested '${provider}' but the resolver returned '${adapter.provider}'.`,
      );
    }
    return { provider, adapter } as const;
  });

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

  // --- attempt 1 + routing -------------------------------------------------
  // Attempt 1 is always Provider A; the chain's later entries are reached only
  // after a conclusive, retryable failure of the previous one.
  let attempt = await options.store.createAttempt({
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

  /** Persists only the attempt row outcome; the status transition is the caller's. */
  const recordAttemptFailure = async (
    attemptId: string,
    error: NormalizedProviderError,
    timedOut: boolean,
  ): Promise<void> => {
    await options.store.updateAttempt({
      attemptId,
      status: attemptStatusForFailure(error, timedOut),
      errorCategory: error.category,
      errorMessage: error.message,
      completedAt: now().toISOString(),
    });
  };

  /**
   * Runs one provider attempt end to end. It persists a failure on the *attempt*
   * row but never writes a failure *status transition*: the caller decides
   * between falling back and failing, so that decision lives in exactly one place.
   */
  const runAttempt = async (
    adapter: EngineAdapter,
    activeAttempt: StoredAttempt,
    current: StoredTransaction,
    provider: PaymentProvider,
  ): Promise<AttemptRun> => {
    // --- createPayment (already in provider_processing) --------------------
    const created = await callProvider(adapter, timeoutMs, () => adapter.createPayment(request));
    if (!created.ok) {
      return {
        kind: 'failure',
        transaction: current,
        error: created.error,
        timedOut: created.timedOut,
        callName: 'createPayment',
      };
    }
    const createdStatus = statusFromProviderResult(created.value);
    if (createdStatus === 'failed' || createdStatus === 'cancelled') {
      return {
        kind: 'failure',
        transaction: current,
        error: {
          provider,
          category: 'provider_rejected',
          message: `Provider reported '${created.value.status}' when creating the payment.`,
        },
        timedOut: false,
        callName: 'createPayment',
      };
    }
    if (createdStatus === 'pending_reconciliation') {
      return {
        kind: 'failure',
        transaction: current,
        error: {
          provider,
          category: 'unknown',
          message: `Provider reported '${created.value.status}' when creating the payment.`,
        },
        timedOut: false,
        callName: 'createPayment',
      };
    }
    await options.store.updateAttempt({
      attemptId: activeAttempt.id,
      status: 'processing',
      providerReference: created.value.providerReference,
      responsePayload: created.value,
    });

    // --- authorize -> authorized -------------------------------------------
    const authorized = await callProvider(adapter, timeoutMs, () => adapter.authorize(request));
    if (!authorized.ok) {
      return {
        kind: 'failure',
        transaction: current,
        error: authorized.error,
        timedOut: authorized.timedOut,
        callName: 'authorize',
      };
    }
    const authorizedStatus = statusFromProviderResult(authorized.value);
    if (authorizedStatus !== 'authorized' && authorizedStatus !== 'captured') {
      // The provider answered, but not with a confirmed authorization. A reported
      // failure/cancellation is conclusive; anything else is an indeterminate
      // outcome. In neither case may the transaction be captured.
      return {
        kind: 'failure',
        transaction: current,
        error: {
          provider,
          category:
            authorizedStatus === 'failed' || authorizedStatus === 'cancelled'
              ? 'provider_rejected'
              : 'unknown',
          message: `Provider reported '${authorized.value.status}' after authorize.`,
        },
        timedOut: false,
        callName: 'authorize',
      };
    }
    await options.store.updateAttempt({
      attemptId: activeAttempt.id,
      status: 'authorized',
      providerReference: authorized.value.providerReference,
      responsePayload: authorized.value,
    });
    const authorizedTxn = await transition(current, 'authorized', AUTHORIZED_REASON, {
      provider_reference: authorized.value.providerReference,
    });
    const providerReference = authorized.value.providerReference;

    // A provider that already reports the payment captured needs no capture call.
    if (authorizedStatus === 'captured') {
      assertCapturableFromProviderResult(authorized.value.status);
      assertCaptureAllowed(authorizedTxn.status);
      await options.store.updateAttempt({
        attemptId: activeAttempt.id,
        status: 'captured',
        providerReference,
        completedAt: now().toISOString(),
      });
      const captured = await transition(authorizedTxn, 'captured', CAPTURED_REASON, {
        provider_reference: providerReference,
        confirmed_by: 'authorize',
      });
      return {
        kind: 'success',
        result: {
          transactionId: captured.id,
          status: captured.status,
          provider,
          providerReference,
          amount: input.amount,
          attemptId: activeAttempt.id,
          replayed: false,
        },
      };
    }

    // --- capture -> captured -----------------------------------------------
    const captured = await callProvider(adapter, timeoutMs, () =>
      adapter.capture({ providerReference, amount: input.amount }),
    );
    if (!captured.ok) {
      // `authorized` is already past the point of no return: a second provider
      // could create a second charge, so this never falls back. The caller holds
      // the transaction for reconciliation instead.
      return {
        kind: 'failure',
        transaction: authorizedTxn,
        error: captured.error,
        timedOut: captured.timedOut,
        callName: 'capture',
      };
    }
    assertCapturableFromProviderResult(captured.value.status);
    assertCaptureAllowed(authorizedTxn.status);
    await options.store.updateAttempt({
      attemptId: activeAttempt.id,
      status: 'captured',
      providerReference: captured.value.providerReference,
      responsePayload: captured.value,
      completedAt: now().toISOString(),
    });
    const done = await transition(authorizedTxn, 'captured', CAPTURED_REASON, {
      provider_reference: captured.value.providerReference,
    });
    return {
      kind: 'success',
      result: {
        transactionId: done.id,
        status: done.status,
        provider,
        providerReference: captured.value.providerReference,
        amount: input.amount,
        attemptId: activeAttempt.id,
        replayed: false,
      },
    };
  };

  // --- waterfall -----------------------------------------------------------
  for (const [index, step] of plan.entries()) {
    const { provider, adapter } = step;
    const run = await runAttempt(adapter, attempt, transaction, provider);

    if (run.kind === 'success') {
      return run.result;
    }

    await recordAttemptFailure(attempt.id, run.error, run.timedOut);

    const nextProvider = plan[index + 1]?.provider;
    // Fall back only from `provider_processing` (no authorization exists yet)
    // and only on a *conclusive, retryable* failure. An unknown outcome never
    // qualifies, because `canFallbackToNextProvider` requires a conclusive
    // failure — that is what guarantees Provider B is never called after a
    // timeout or network error.
    const shouldFallback =
      nextProvider !== undefined &&
      run.transaction.status === 'provider_processing' &&
      canFallbackToNextProvider(run.error);

    if (!shouldFallback) {
      const next = failureStatus(run.transaction.status, run.error);
      const updated = await transition(
        run.transaction,
        next,
        next === 'failed' ? `${run.callName} failed.` : RECONCILIATION_REASON,
        {
          call: run.callName,
          error_category: run.error.category,
          retryable: canFallbackToNextProvider(run.error),
        },
      );
      return {
        transactionId: updated.id,
        status: updated.status,
        provider,
        providerReference: null,
        amount: input.amount,
        attemptId: attempt.id,
        replayed: false,
      };
    }

    // Start attempt N+1 on the next provider. The provider switch is a
    // same-status `provider_processing -> provider_processing` event. The app
    // state machine has no self edge, so it is written through the store
    // directly, mirroring the database trigger's explicitly-allowed same-status
    // update; the transaction stays in `provider_processing` throughout.
    const attemptNumber = index + 2;
    const nextAttempt = await options.store.createAttempt({
      transactionId: run.transaction.id,
      merchantId: input.merchantId,
      attemptNumber,
      provider: nextProvider,
      idempotencyKey: attemptIdempotencyKey({
        transactionId: run.transaction.id,
        attemptNumber,
        provider: nextProvider,
      }),
      amountMinor: input.amount.amountMinor,
      currency: input.amount.currency,
      startedAt: now().toISOString(),
    });
    await options.store.recordTransition({
      transactionId: run.transaction.id,
      merchantId: run.transaction.merchantId,
      previousStatus: 'provider_processing',
      newStatus: 'provider_processing',
      provider: nextProvider,
      attemptId: nextAttempt.id,
      actorType,
      actorUserId,
      reason: FALLBACK_REASON,
      metadata: {
        from_provider: provider,
        to_provider: nextProvider,
        attempt_number: attemptNumber,
        error_category: run.error.category,
      },
      completedAt: now().toISOString(),
      patch: { provider: nextProvider, currentAttemptId: nextAttempt.id },
    });

    transaction = { ...run.transaction, provider: nextProvider, attemptId: nextAttempt.id };
    attempt = nextAttempt;
  }

  // Unreachable: the final provider always returns (success or failure).
  throw new PaymentDomainError('Provider chain produced no result.');
}
