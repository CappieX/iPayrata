/**
 * Supabase-backed {@link TransactionStore} — the persistence half of the
 * transaction engine.
 *
 * packages/payments/src/engine.ts stays free of PostgREST; this module is the
 * web-app implementation of its five-method port. Every write goes through the
 * caller's own client, so RLS (not this code) decides which merchant's rows may
 * be touched.
 *
 * `recordTransition` calls the `record_transaction_transition` RPC
 * (20261210160000_record_transition_rpc.sql) rather than issuing an UPDATE and an
 * INSERT separately: the engine's contract is that a status change and its
 * append-only transaction_events row are written *together*, and PostgREST cannot
 * put two statements in one transaction. The routine also locks the transaction
 * row, so concurrent transitions serialise.
 *
 * The provider catalog is deliberately not consulted here: transactions and
 * transaction_attempts reference `public.payment_provider` directly, so recording
 * a Track 1 Stripe charge (`provider = 'stripe'`) needs no catalog row (see
 * 20261210150000_add_stripe_provider.sql).
 */
import type {
  AttemptOutcome,
  NewAttempt,
  NewTransaction,
  StoredAttempt,
  StoredTransaction,
  TransactionStore,
  TransactionTransition,
} from '@payrata/payments';
import {
  PAYMENT_PROVIDERS,
  TRANSACTION_STATUSES,
  type PaymentProvider,
  type TransactionStatus,
} from '@payrata/shared';
import type { SupabaseClient } from '@supabase/supabase-js';

import { fromDatabase, internalError } from '../auth/errors';

const TRANSACTION_COLUMNS = 'id, merchant_id, status, provider, current_attempt_id';
const ATTEMPT_COLUMNS = 'id, attempt_number';

interface TransactionRow {
  id: string;
  merchant_id: string;
  status: string;
  provider: string | null;
  current_attempt_id: string | null;
}

interface AttemptRow {
  id: string;
  attempt_number: number;
}

function toStatus(value: string): TransactionStatus {
  if ((TRANSACTION_STATUSES as readonly string[]).includes(value)) {
    return value as TransactionStatus;
  }
  throw internalError(`Unsupported transaction status "${value}".`);
}

function toProvider(value: string | null): PaymentProvider | null {
  if (value === null) {
    return null;
  }
  if ((PAYMENT_PROVIDERS as readonly string[]).includes(value)) {
    return value as PaymentProvider;
  }
  throw internalError(`Unsupported payment provider "${value}".`);
}

/**
 * Binds the five engine store methods to one Supabase client.
 *
 * The client is passed in rather than constructed here so the Route Handler can
 * reuse its request-scoped (RLS-enforcing) client and the integration suite can
 * hand in a signed-in member's client.
 */
export function createSupabaseTransactionStore(client: SupabaseClient): TransactionStore {
  return {
    async findByIdempotencyKey({ merchantId, idempotencyKey }): Promise<StoredTransaction | null> {
      const { data, error } = await client
        .from('transactions')
        .select(TRANSACTION_COLUMNS)
        .eq('merchant_id', merchantId)
        .eq('idempotency_key', idempotencyKey)
        .maybeSingle();
      if (error) {
        throw fromDatabase(error, 'Loading the transaction by idempotency key');
      }
      if (!data) {
        return null;
      }
      const row = data as TransactionRow;

      // The latest provider reference lives on the current attempt, not the
      // transaction row.
      let providerReference: string | null = null;
      if (row.current_attempt_id) {
        const { data: attempt, error: attemptError } = await client
          .from('transaction_attempts')
          .select('provider_reference')
          .eq('id', row.current_attempt_id)
          .maybeSingle();
        if (attemptError) {
          throw fromDatabase(attemptError, 'Loading the transaction attempt');
        }
        providerReference =
          (attempt as { provider_reference: string | null } | null)?.provider_reference ?? null;
      }

      return {
        id: row.id,
        merchantId: row.merchant_id,
        status: toStatus(row.status),
        provider: toProvider(row.provider),
        attemptId: row.current_attempt_id,
        providerReference,
      };
    },

    async createTransaction(input: NewTransaction): Promise<StoredTransaction> {
      const { data, error } = await client
        .from('transactions')
        .insert({
          merchant_id: input.merchantId,
          idempotency_key: input.idempotencyKey,
          reference: input.reference,
          description: input.description,
          amount_minor: input.amountMinor,
          currency: input.currency,
          return_url: input.returnUrl,
        })
        .select(TRANSACTION_COLUMNS)
        .single();
      if (error) {
        throw fromDatabase(error, 'Creating the transaction');
      }
      const row = data as TransactionRow;
      return {
        id: row.id,
        merchantId: row.merchant_id,
        status: toStatus(row.status),
        provider: toProvider(row.provider),
        attemptId: row.current_attempt_id,
        providerReference: null,
      };
    },

    async recordTransition(input: TransactionTransition): Promise<void> {
      const { error } = await client.rpc('record_transaction_transition', {
        p_transaction_id: input.transactionId,
        p_previous_status: input.previousStatus,
        p_new_status: input.newStatus,
        p_provider: input.provider,
        p_attempt_id: input.attemptId,
        p_current_attempt_id: input.patch?.currentAttemptId ?? null,
        p_actor_type: input.actorType,
        p_actor_user_id: input.actorUserId,
        p_reason: input.reason,
        p_metadata: input.metadata,
      });
      if (error) {
        throw fromDatabase(error, `Recording the transition to '${input.newStatus}'`);
      }
    },

    async createAttempt(input: NewAttempt): Promise<StoredAttempt> {
      const { data, error } = await client
        .from('transaction_attempts')
        .insert({
          transaction_id: input.transactionId,
          merchant_id: input.merchantId,
          attempt_number: input.attemptNumber,
          provider: input.provider,
          idempotency_key: input.idempotencyKey,
          amount_minor: input.amountMinor,
          currency: input.currency,
          started_at: input.startedAt,
        })
        .select(ATTEMPT_COLUMNS)
        .single();
      if (error) {
        throw fromDatabase(error, 'Creating the transaction attempt');
      }
      const row = data as AttemptRow;
      return { id: row.id, attemptNumber: row.attempt_number };
    },

    async updateAttempt(input: AttemptOutcome): Promise<void> {
      // Only the fields the caller supplied are written, so an intermediate
      // 'processing' update cannot blank the outcome of a later one.
      const patch: Record<string, unknown> = { status: input.status };
      if (input.providerReference !== undefined) {
        patch.provider_reference = input.providerReference;
      }
      if (input.errorCategory !== undefined) {
        patch.error_category = input.errorCategory;
      }
      if (input.errorMessage !== undefined) {
        patch.error_message = input.errorMessage;
      }
      if (input.requestPayload !== undefined) {
        patch.request_payload = input.requestPayload;
      }
      if (input.responsePayload !== undefined) {
        patch.response_payload = input.responsePayload;
      }
      if (input.completedAt !== undefined) {
        patch.completed_at = input.completedAt;
      }

      const { error } = await client
        .from('transaction_attempts')
        .update(patch)
        .eq('id', input.attemptId)
        .select('id')
        .maybeSingle();
      if (error) {
        throw fromDatabase(error, 'Updating the transaction attempt');
      }
    },
  };
}
