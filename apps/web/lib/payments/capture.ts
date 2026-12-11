/**
 * Capture endpoint service — POST /api/payments/:id/capture.
 *
 * Capture is the second step of a two-phase payment: a transaction that a
 * provider *authorized* (funds reserved) is settled by calling the provider's
 * `capture`. Payrata records `authorized` → `captured` **only** when the provider
 * confirms the capture; a failed capture leaves the transaction where it is and
 * is recorded as an event.
 *
 * A note on the state name. The M9 spec calls the precondition
 * `requires_capture`, which is Stripe's PaymentIntent status. Payrata has no such
 * status: `lib/stripe/direct-charge.ts` maps Stripe's `requires_capture` onto the
 * platform's `authorized`, and `assertCaptureAllowed` requires exactly
 * `authorized`. So the assertion here is on `authorized`.
 *
 * Everything is scoped to the caller's own client, so RLS decides visibility: a
 * transaction belonging to another merchant is indistinguishable from a
 * non-existent one (404). The permission check is re-derived from the caller's
 * live membership, never from a JWT claim.
 */
import { assertCapturableFromProviderResult } from '@payrata/payments';
import {
  PAYMENT_PROVIDERS,
  type Currency,
  type ErrorCategory,
  type PaymentProvider,
  type TransactionStatus,
} from '@payrata/shared';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { ActorContext } from '../auth/context';
import { conflict, fromDatabase, internalError, notFound } from '../auth/errors';
import { requireMerchantPermission } from '../auth/guard';
import { buildProviderAdapter, type BuildProviderAdapter } from '../providers/adapter-factory';
import { resolveCheckoutCredential } from '../providers/checkout-credential';
import { createSupabaseTransactionStore } from './store';

/** Capability required to capture a transaction. */
export const CAPTURE_PERMISSION = 'transaction:update';

const TRANSACTION_COLUMNS =
  'id, merchant_id, status, provider, current_attempt_id, amount_minor, currency';

export interface CaptureDeps {
  /** The caller's own client, so RLS applies to every read and write. */
  client: SupabaseClient;
  /** Clock, injectable for deterministic tests. */
  now?: () => Date;
  /** Adapter factory override (tests); defaults to the real Klarna / Scalapay adapter. */
  buildAdapter?: BuildProviderAdapter;
}

export interface CaptureResult {
  transactionId: string;
  status: TransactionStatus;
  /** True only when the provider confirmed the capture and the transaction moved. */
  captured: boolean;
}

interface TransactionRow {
  id: string;
  merchant_id: string;
  status: string;
  provider: string | null;
  current_attempt_id: string | null;
  amount_minor: number;
  currency: string;
}

function toProvider(value: string): PaymentProvider {
  if ((PAYMENT_PROVIDERS as readonly string[]).includes(value)) {
    return value as PaymentProvider;
  }
  throw internalError(`Unsupported payment provider "${value}".`);
}

/** Loads the provider reference recorded on the transaction's current attempt. */
async function loadProviderReference(
  client: SupabaseClient,
  attemptId: string,
): Promise<string | null> {
  const { data, error } = await client
    .from('transaction_attempts')
    .select('provider_reference')
    .eq('id', attemptId)
    .maybeSingle();
  if (error) {
    throw fromDatabase(error, 'Loading the transaction attempt');
  }
  return (data as { provider_reference: string | null } | null)?.provider_reference ?? null;
}

/**
 * Captures an authorized transaction.
 *
 * @throws AppError `not_found` (not visible to the caller's merchant), `forbidden`
 *   (the role lacks `transaction:update`), `conflict` (not `authorized`, or the
 *   provider is not configured).
 */
export async function captureTransaction(
  deps: CaptureDeps,
  context: ActorContext,
  transactionId: string,
): Promise<CaptureResult> {
  const { data, error } = await deps.client
    .from('transactions')
    .select(TRANSACTION_COLUMNS)
    .eq('id', transactionId)
    .maybeSingle();
  if (error) {
    throw fromDatabase(error, 'Loading the transaction');
  }
  if (!data) {
    throw notFound('No transaction with that id is visible to this merchant.');
  }
  const row = data as TransactionRow;

  // Authorization is re-derived from the caller's live membership, not the JWT.
  requireMerchantPermission(context, row.merchant_id, CAPTURE_PERMISSION);

  if (row.status !== 'authorized') {
    throw conflict(`Only an authorized transaction can be captured; this one is '${row.status}'.`);
  }
  if (row.provider === null) {
    throw conflict('The transaction has no provider to capture.');
  }
  const provider = toProvider(row.provider);

  const attemptId = row.current_attempt_id;
  if (attemptId === null) {
    throw conflict('The transaction has no provider attempt to capture.');
  }
  const providerReference = await loadProviderReference(deps.client, attemptId);
  if (providerReference === null) {
    throw conflict('The transaction has no provider reference to capture.');
  }

  const credential = await resolveCheckoutCredential(deps.client, row.merchant_id, provider);
  if (credential === null) {
    throw conflict(`Provider ${provider} is not configured for this merchant.`);
  }

  const buildAdapter = deps.buildAdapter ?? buildProviderAdapter;
  const adapter = buildAdapter({ provider, ...credential });

  const store = createSupabaseTransactionStore(deps.client);
  const now = deps.now ?? ((): Date => new Date());
  const amount = { amountMinor: row.amount_minor, currency: row.currency as Currency };

  /**
   * Records a failed capture without moving the transaction: the error is written
   * to the attempt row and to the append-only transaction_events log as a
   * same-status (`authorized` → `authorized`) entry, so the failed attempt is
   * auditable and the transaction stays capturable.
   */
  const recordFailure = async (category: ErrorCategory, message: string): Promise<void> => {
    await store.updateAttempt({
      attemptId,
      status: 'failed',
      errorCategory: category,
      errorMessage: message,
      completedAt: now().toISOString(),
    });
    await store.recordTransition({
      transactionId: row.id,
      merchantId: row.merchant_id,
      previousStatus: 'authorized',
      newStatus: 'authorized',
      provider,
      attemptId,
      actorType: 'user',
      actorUserId: context.userId,
      reason: 'Capture failed; the transaction remains authorized.',
      metadata: { call: 'capture', error_category: category, error_message: message },
      completedAt: now().toISOString(),
    });
  };

  let result;
  try {
    result = await adapter.capture({ providerReference, amount });
  } catch (error) {
    const normalized = adapter.normalizeError(error);
    await recordFailure(normalized.category, normalized.message);
    return { transactionId: row.id, status: row.status as TransactionStatus, captured: false };
  }

  if (result.status !== 'captured') {
    // The provider answered but did not confirm a capture. A reported failure is
    // conclusive; anything else is indeterminate — in neither case may the
    // transaction be marked captured.
    const conclusive = result.status === 'failed' || result.status === 'cancelled';
    await recordFailure(
      conclusive ? 'provider_rejected' : 'unknown',
      `Provider reported '${result.status}' after capture.`,
    );
    return { transactionId: row.id, status: row.status as TransactionStatus, captured: false };
  }

  // Belt and braces: a capture is only ever recorded from a confirmed provider
  // result, never from a bare status write.
  assertCapturableFromProviderResult(result.status);

  await store.updateAttempt({
    attemptId,
    status: 'captured',
    providerReference: result.providerReference,
    responsePayload: result,
    completedAt: now().toISOString(),
  });
  await store.recordTransition({
    transactionId: row.id,
    merchantId: row.merchant_id,
    previousStatus: 'authorized',
    newStatus: 'captured',
    provider,
    attemptId,
    actorType: 'user',
    actorUserId: context.userId,
    reason: 'Provider confirmed the capture.',
    metadata: { provider_reference: result.providerReference, confirmed_by: 'capture_endpoint' },
    completedAt: now().toISOString(),
  });

  return { transactionId: row.id, status: 'captured', captured: true };
}
