/**
 * Track 1 checkout — the direct_orchestrator rail.
 *
 * Track 1 merchants are their own merchant of record. Payrata does not touch the
 * money flow: the charge is a Stripe Connect *Direct Charge* created on the
 * merchant's connected account with the platform key and an
 * `application_fee_amount`, so Stripe settles the merchant's payout directly and
 * Payrata records only the fee (docs/TWO_TRACK_ARCHITECTURE.md §2).
 *
 * This is the first end-to-end Track 1 write path, and it deliberately drives the
 * state machine (packages/payments/src/state-machine.ts) exactly as the engine
 * does — initiated -> routing -> provider_processing -> [authorized ->] captured
 * — recording every transition in the append-only transaction_events log and one
 * transaction_attempts row for the Stripe call. It does *not* go through
 * runPayment: the engine calls a provider adapter, and `stripe` is not a registry
 * adapter (see packages/shared/src/enums.ts). The Direct Charge code in
 * lib/stripe is the provider call here.
 *
 * Guarantees carried over from the engine:
 *   * the transaction is idempotent on (merchant_id, idempotency_key): a replay
 *     returns the original transaction without creating a second charge;
 *   * it is only moved to `captured` when Stripe confirms it
 *     ({@link assertCapturableFromProviderResult}), never on a bare status write;
 *   * it enters `provider_processing` *before* the Stripe call, because from that
 *     instant the charge may exist.
 *
 * Test mode: lib/stripe/client.ts derives the mode from the key prefix, and the
 * environment is derived from it too — a `sk_live_` key selects the `production`
 * connected account, any other key the `sandbox` one. Until Marco confirms the
 * platform Stripe account, only a test-mode key exists.
 */
import { randomUUID } from 'node:crypto';

import {
  assertCapturableFromProviderResult,
  attemptIdempotencyKey,
  FinancialInvariantError,
} from '@payrata/payments';
import type { AttemptStatus, Currency, Environment, TransactionStatus } from '@payrata/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';

import type { ActorContext } from '../auth/context';
import { conflict, forbidden, fromDatabase, notFound, validationError } from '../auth/errors';
import { requireMerchantPermission } from '../auth/guard';
import { createSupabaseTransactionStore } from '../payments/store';
import { resolveApplicationFee } from '../pricing/pricing';
import { stripeMode } from '../stripe/client';
import { loadStripeAccount } from '../stripe/connect';
import { createDirectCharge, directChargeTransactionStatus } from '../stripe/direct-charge';
import type { Track1CheckoutInput } from './validation';

/** Capability required to create a Track 1 transaction. */
export const TRACK1_CREATE_PERMISSION = 'transaction:create';

export interface Track1CheckoutDeps {
  /** The caller's own client, so RLS applies to every write. */
  client: SupabaseClient;
  stripe: Stripe;
  /** Clock, injectable for deterministic tests. */
  now?: () => Date;
}

export interface Track1CheckoutResult {
  transactionId: string;
  /** Null on an idempotent replay of a transaction that had no attempt yet. */
  attemptId: string | null;
  status: TransactionStatus;
  provider: 'stripe';
  paymentIntentId: string | null;
  /**
   * The PaymentIntent client secret the browser confirms with. Null on a replay —
   * the value is not persisted (see Known gaps in docs/milestones/M8-*.md).
   */
  clientSecret: string | null;
  amountMinor: number;
  currency: Currency;
  /** True when the result came from an existing transaction (idempotent replay). */
  replayed: boolean;
}

/** The environment whose connected account matches the configured Stripe key. */
function environmentForMode(): Environment {
  return stripeMode() === 'live' ? 'production' : 'sandbox';
}

/**
 * The attempt status matching a Direct Charge transaction status.
 *
 * The two enums agree on every terminal value; only the in-flight state is named
 * differently (`provider_processing` on the transaction, `processing` on the
 * attempt). A Direct Charge never yields `initiated` or `routing`, so the
 * remaining values line up.
 */
function attemptStatusForCharge(status: TransactionStatus): AttemptStatus {
  return status === 'provider_processing' ? 'processing' : (status as AttemptStatus);
}

/**
 * Creates a Track 1 Direct Charge and records it in the ledger.
 *
 * @throws AppError `forbidden` (wrong track / missing capability),
 *   `conflict` (no connected account, or it cannot accept charges yet),
 *   `not_found` (payment link not owned by the merchant) or `validation_error`
 *   (a fee larger than the amount — precondition of {@link createDirectCharge}).
 */
export async function createTrack1Checkout(
  deps: Track1CheckoutDeps,
  context: ActorContext,
  input: Track1CheckoutInput,
): Promise<Track1CheckoutResult> {
  const membership = requireMerchantPermission(
    context,
    input.merchant_id,
    TRACK1_CREATE_PERMISSION,
  );
  if (membership.track !== 'direct_orchestrator') {
    throw forbidden('Track 1 checkout is only available to direct_orchestrator merchants.');
  }

  const environment = environmentForMode();
  const account = await loadStripeAccount(deps.client, input.merchant_id, environment);
  if (!account) {
    throw conflict(
      `No Stripe account is connected for this merchant in ${environment}. Complete Connect onboarding first.`,
    );
  }
  if (!account.chargesEnabled) {
    throw conflict('The connected Stripe account cannot accept charges yet.');
  }

  if (input.payment_link_id) {
    const { data, error } = await deps.client
      .from('payment_links')
      .select('id')
      .eq('id', input.payment_link_id)
      .eq('merchant_id', input.merchant_id)
      .maybeSingle();
    if (error) {
      throw fromDatabase(error, 'Loading the payment link');
    }
    if (!data) {
      throw notFound('No payment link with that id exists for this merchant.');
    }
  }

  // An explicit key makes the call idempotent; without one a fresh key is
  // generated per call, so a retry is not de-duplicated (see validation.ts).
  const idempotencyKey = input.idempotency_key ?? randomUUID();
  const store = createSupabaseTransactionStore(deps.client);
  const now = deps.now ?? ((): Date => new Date());
  const timestamp = (): string => now().toISOString();

  const existing = await store.findByIdempotencyKey({
    merchantId: input.merchant_id,
    idempotencyKey,
  });
  if (existing) {
    return {
      transactionId: existing.id,
      attemptId: existing.attemptId,
      status: existing.status,
      provider: 'stripe',
      paymentIntentId: existing.providerReference,
      clientSecret: null,
      amountMinor: input.amount_minor,
      currency: input.currency,
      replayed: true,
    };
  }

  // The fee lives in `merchant_pricing` unless the caller overrode it. Resolved
  // before the transaction is created so a missing pricing row fails without
  // leaving a stray ledger row behind.
  const applicationFeeMinor = await resolveApplicationFee(deps.client, {
    merchantId: input.merchant_id,
    provider: 'stripe',
    amountMinor: input.amount_minor,
    ...(input.application_fee_minor !== undefined
      ? { overrideMinor: input.application_fee_minor }
      : {}),
  });

  const transaction = await store.createTransaction({
    merchantId: input.merchant_id,
    idempotencyKey,
    reference: input.reference,
    description: input.description ?? null,
    amountMinor: input.amount_minor,
    currency: input.currency,
    // Track 1 hosts the confirmation itself; there is no merchant return URL.
    returnUrl: '',
  });

  await store.recordTransition({
    transactionId: transaction.id,
    merchantId: transaction.merchantId,
    previousStatus: null,
    newStatus: 'initiated',
    provider: null,
    attemptId: null,
    actorType: 'user',
    actorUserId: context.userId,
    reason: 'Track 1 checkout started.',
    metadata: { provider: 'stripe' },
    completedAt: timestamp(),
  });

  const attempt = await store.createAttempt({
    transactionId: transaction.id,
    merchantId: transaction.merchantId,
    attemptNumber: 1,
    provider: 'stripe',
    idempotencyKey: attemptIdempotencyKey({
      transactionId: transaction.id,
      attemptNumber: 1,
      provider: 'stripe',
    }),
    amountMinor: input.amount_minor,
    currency: input.currency,
    startedAt: timestamp(),
  });

  await store.recordTransition({
    transactionId: transaction.id,
    merchantId: transaction.merchantId,
    previousStatus: 'initiated',
    newStatus: 'routing',
    provider: 'stripe',
    attemptId: attempt.id,
    actorType: 'user',
    actorUserId: context.userId,
    reason: 'Stripe Connect selected.',
    metadata: { attempt_number: attempt.attemptNumber },
    completedAt: timestamp(),
    patch: { provider: 'stripe', currentAttemptId: attempt.id },
  });

  // Enter provider_processing before the charge is created: from here the charge
  // may exist, so this is the state an indeterminate outcome must be reconciled
  // from.
  await store.recordTransition({
    transactionId: transaction.id,
    merchantId: transaction.merchantId,
    previousStatus: 'routing',
    newStatus: 'provider_processing',
    provider: 'stripe',
    attemptId: attempt.id,
    actorType: 'user',
    actorUserId: context.userId,
    reason: 'Creating the Stripe Direct Charge.',
    metadata: { attempt_number: attempt.attemptNumber },
    completedAt: timestamp(),
  });

  let charge;
  try {
    charge = await createDirectCharge(
      { stripe: deps.stripe },
      {
        stripeAccountId: account.stripeAccountId,
        amountMinor: input.amount_minor,
        currency: input.currency,
        applicationFeeMinor,
        environment,
        ...(input.description !== undefined ? { description: input.description } : {}),
        metadata: {
          payrata_merchant_id: input.merchant_id,
          payrata_reference: input.reference,
        },
        idempotencyKey,
      },
    );
  } catch (error) {
    await store.updateAttempt({
      attemptId: attempt.id,
      status: 'failed',
      errorMessage: error instanceof Error ? error.message : 'Stripe call failed.',
      completedAt: timestamp(),
    });
    await store.recordTransition({
      transactionId: transaction.id,
      merchantId: transaction.merchantId,
      previousStatus: 'provider_processing',
      newStatus: 'failed',
      provider: 'stripe',
      attemptId: attempt.id,
      actorType: 'user',
      actorUserId: context.userId,
      reason: 'Stripe rejected the Direct Charge.',
      metadata: { call: 'createDirectCharge' },
      completedAt: timestamp(),
    });
    if (error instanceof FinancialInvariantError) {
      throw validationError(error.message);
    }
    throw error;
  }

  const mapped = directChargeTransactionStatus(charge.stripeStatus);
  const finalStatus: TransactionStatus = mapped;
  const terminal = mapped === 'captured' || mapped === 'authorized' || mapped === 'cancelled';

  await store.updateAttempt({
    attemptId: attempt.id,
    status: attemptStatusForCharge(mapped),
    providerReference: charge.paymentIntentId,
    responsePayload: charge,
    ...(terminal ? { completedAt: timestamp() } : {}),
  });

  if (mapped === 'captured') {
    // A Direct Charge that already succeeded was authorized and captured in one
    // step; the transaction must still walk provider_processing -> authorized ->
    // captured, because neither state machine allows the shortcut. The capture is
    // only recorded because Stripe *confirmed* it.
    assertCapturableFromProviderResult('captured');
    await store.recordTransition({
      transactionId: transaction.id,
      merchantId: transaction.merchantId,
      previousStatus: 'provider_processing',
      newStatus: 'authorized',
      provider: 'stripe',
      attemptId: attempt.id,
      actorType: 'user',
      actorUserId: context.userId,
      reason: 'Stripe confirmed the payment authorization.',
      metadata: { provider_reference: charge.paymentIntentId },
      completedAt: timestamp(),
    });
    await store.recordTransition({
      transactionId: transaction.id,
      merchantId: transaction.merchantId,
      previousStatus: 'authorized',
      newStatus: 'captured',
      provider: 'stripe',
      attemptId: attempt.id,
      actorType: 'user',
      actorUserId: context.userId,
      reason: 'Stripe confirmed the capture.',
      metadata: { provider_reference: charge.paymentIntentId, confirmed_by: 'direct_charge' },
      completedAt: timestamp(),
    });
  } else if (mapped === 'authorized' || mapped === 'cancelled') {
    await store.recordTransition({
      transactionId: transaction.id,
      merchantId: transaction.merchantId,
      previousStatus: 'provider_processing',
      newStatus: mapped,
      provider: 'stripe',
      attemptId: attempt.id,
      actorType: 'user',
      actorUserId: context.userId,
      reason:
        mapped === 'authorized'
          ? 'Stripe confirmed the payment authorization.'
          : 'Stripe reported the payment as cancelled.',
      metadata: { provider_reference: charge.paymentIntentId },
      completedAt: timestamp(),
    });
  }
  // mapped === 'provider_processing': the intent awaits the customer, so the
  // transaction simply stays where it already is.

  return {
    transactionId: transaction.id,
    attemptId: attempt.id,
    status: finalStatus,
    provider: 'stripe',
    paymentIntentId: charge.paymentIntentId,
    clientSecret: charge.clientSecret,
    amountMinor: charge.amountMinor,
    currency: input.currency,
    replayed: false,
  };
}
