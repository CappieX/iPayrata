/**
 * BNPL checkout — the waterfall rail.
 *
 * A direct_orchestrator merchant offers Klarna and/or Scalapay at checkout. The
 * request names one as Provider A; the *other* BNPL provider becomes Provider B
 * **only if** it is enabled in `merchant_provider_configs` and has a credential
 * in Vault. If it is not configured there is no waterfall — Provider A's outcome
 * stands. This module resolves that chain and hands it to
 * {@link runPayment} (packages/payments/src/engine.ts), which owns the waterfall
 * decision table and the state machine.
 *
 * Waterfall decision table (the engine's, reproduced here for the reader):
 *
 * | Provider A outcome                       | Action                                                    |
 * | ---------------------------------------- | --------------------------------------------------------- |
 * | soft error (`canFallbackToNextProvider`) | Retry with Provider B (if configured). Record attempt 2.  |
 * | hard error (conclusive, not retryable)   | No retry. Transition to `failed`.                         |
 * | unknown (timeout, network)               | Transition to `pending_reconciliation`. **Never retry.**  |
 *
 * The invariant that matters most: if Provider A's outcome is **unknown**,
 * Provider B is never called. A timeout does not mean the payment failed — it
 * may already exist at the provider — so retrying risks a double charge. The
 * engine enforces this (`canFallbackToNextProvider` requires a *conclusive*
 * failure); this module never overrides it.
 *
 * Credentials are read with the caller's own client through
 * {@link resolveCheckoutCredential}; see that module and
 * 20261210180000_vault_read_for_checkout.sql for why that is the only
 * credential read outside owner/admin, and why it is not a service-role client.
 * The plaintext never leaves this module: it is used to build an adapter and
 * discarded, and nothing derived from it is put into the result.
 */
import { randomUUID } from 'node:crypto';

import { PaymentDomainError, runPayment } from '@payrata/payments';
import type { PaymentProviderAdapter } from '@payrata/provider-adapters';
import type { PaymentProvider, TransactionStatus } from '@payrata/shared';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { ActorContext } from '../auth/context';
import { conflict, forbidden, fromDatabase, notFound } from '../auth/errors';
import { requireMerchantPermission } from '../auth/guard';
import { createSupabaseTransactionStore } from '../payments/store';
import { buildProviderAdapter, type BuildProviderAdapter } from '../providers/adapter-factory';
import { resolveCheckoutCredential } from '../providers/checkout-credential';
import type { BnplCheckoutInput } from './validation';

/** Capability required to create a BNPL transaction. */
export const BNPL_CREATE_PERMISSION = 'transaction:create';

/** The two Phase 1 BNPL providers the waterfall may route to. */
export const BNPL_PROVIDERS = ['klarna', 'scalapay'] as const;

export interface BnplCheckoutDeps {
  /** The caller's own client, so RLS applies to every read and write. */
  client: SupabaseClient;
  /** Clock, injectable for deterministic tests. */
  now?: () => Date;
  /**
   * Builds the provider adapter for a decrypted credential. Injectable so tests
   * can supply fakes; the default constructs the real Klarna / Scalapay adapter.
   */
  buildAdapter?: BuildProviderAdapter;
}

export interface BnplCheckoutResult {
  transactionId: string;
  status: TransactionStatus;
  /** The provider that produced the outcome (A, or B after a fallback). */
  provider: PaymentProvider;
  providerReference: string | null;
  /** True when the result came from an existing transaction (idempotent replay). */
  replayed: boolean;
}

/** The other BNPL provider — the only possible fallback for a given Provider A. */
function fallbackFor(provider: PaymentProvider): PaymentProvider | null {
  if (provider === 'klarna') {
    return 'scalapay';
  }
  if (provider === 'scalapay') {
    return 'klarna';
  }
  return null;
}

/** The default adapter factory: the real Klarna / Scalapay adapter from a credential. */
const defaultBuildAdapter = buildProviderAdapter;

/**
 * Creates a BNPL transaction through the waterfall and records it in the ledger.
 *
 * @throws AppError `forbidden` (wrong track / missing capability),
 *   `conflict` (Provider A is not configured with a credential) or `not_found`
 *   (payment link not owned by the merchant).
 */
export async function createBnplCheckout(
  deps: BnplCheckoutDeps,
  context: ActorContext,
  input: BnplCheckoutInput,
): Promise<BnplCheckoutResult> {
  const membership = requireMerchantPermission(context, input.merchant_id, BNPL_CREATE_PERMISSION);
  if (membership.track !== 'direct_orchestrator') {
    throw forbidden('BNPL checkout is only available to direct_orchestrator merchants.');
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

  const buildAdapter = deps.buildAdapter ?? defaultBuildAdapter;

  // Resolve the chain: Provider A, then the other BNPL provider only if it is
  // enabled AND has a stored credential. A provider that is enabled but has no
  // credential is not routable, so it is simply left out of the chain.
  const candidates = [input.provider, fallbackFor(input.provider)].filter(
    (provider): provider is PaymentProvider => provider !== null,
  );

  const adapters = new Map<PaymentProvider, PaymentProviderAdapter>();
  const chain: PaymentProvider[] = [];
  for (const provider of candidates) {
    const credential = await resolveCheckoutCredential(deps.client, input.merchant_id, provider);
    if (credential === null) {
      continue;
    }
    adapters.set(provider, buildAdapter({ provider, ...credential }));
    chain.push(provider);
  }

  if (!adapters.has(input.provider)) {
    throw conflict(`Provider ${input.provider} is not configured for this merchant.`);
  }
  const fallbackProviders = chain.filter((provider) => provider !== input.provider);

  const options = {
    store: createSupabaseTransactionStore(deps.client),
    getAdapter: (provider: PaymentProvider): PaymentProviderAdapter => {
      const adapter = adapters.get(provider);
      if (!adapter) {
        // runPayment resolves every chain member before writing anything, so this
        // is a programming error rather than a runtime condition.
        throw new PaymentDomainError(`No adapter resolved for provider '${provider}'.`);
      }
      return adapter;
    },
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  };

  const result = await runPayment(options, {
    merchantId: input.merchant_id,
    provider: input.provider,
    fallbackProviders,
    amount: { amountMinor: input.amount_minor, currency: input.currency },
    reference: input.reference,
    ...(input.description !== undefined ? { description: input.description } : {}),
    // The BNPL rail returns the customer to the provider, not to a Payrata URL.
    returnUrl: '',
    idempotencyKey: input.idempotency_key ?? randomUUID(),
    actorUserId: context.userId,
  });

  return {
    transactionId: result.transactionId,
    status: result.status,
    provider: result.provider,
    providerReference: result.providerReference,
    replayed: result.replayed,
  };
}
