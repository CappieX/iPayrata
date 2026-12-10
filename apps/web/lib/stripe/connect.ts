/**
 * Stripe Connect — connected accounts (Track 1).
 *
 * Track 1 merchants are `direct_orchestrator`: the merchant is the merchant of
 * record, funds settle to its own connected account, and Payrata's revenue is
 * the `application_fee_amount` taken on each charge (see
 * docs/TWO_TRACK_ARCHITECTURE.md). This module owns the *account* half of that
 * model — creating the Express account, handing back an onboarding link, and
 * reading its capability state — and persists the linkage in
 * `public.merchant_stripe_accounts` (introduced by
 * 20261210130000_merchant_tracks.sql).
 *
 * Authorization mirrors provider_credentials and the table's RLS: creating,
 * updating and reading a connected account is restricted to a merchant member
 * holding `credentials:manage` / `credentials:read`, which in the Phase 1 RBAC
 * catalogue is owner and admin only. RLS independently enforces the same
 * restriction, so the guard and the database agree.
 *
 * The Stripe account id is money-movement-sensitive: it is never returned to a
 * browser by this module. Only the non-secret onboarding URL is.
 *
 * Test mode: see lib/stripe/client.ts. Until Marco confirms the platform
 * account, this runs against Connect test mode.
 */
import {
  ENVIRONMENTS,
  STRIPE_ACCOUNT_TYPES,
  STRIPE_ONBOARDING_STATUSES,
  type Environment,
  type StripeAccountType,
  type StripeOnboardingStatus,
} from '@payrata/shared';
import type { SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';

import type { ActorContext } from '../auth/context';
import { conflict, fromDatabase, internalError, notFound } from '../auth/errors';
import { requireMerchantPermission } from '../auth/guard';

/** Capability required to create/refresh a connected account. */
export const STRIPE_ACCOUNT_MANAGE_PERMISSION = 'credentials:manage';
/** Capability required to read a connected account's status. */
export const STRIPE_ACCOUNT_READ_PERMISSION = 'credentials:read';

const STRIPE_ACCOUNT_COLUMNS =
  'id, merchant_id, environment, stripe_account_id, account_type, onboarding_status, capabilities, charges_enabled, payouts_enabled, details_submitted, created_at, updated_at';

/** The account row as the application sees it. */
export interface MerchantStripeAccount {
  id: string;
  merchantId: string;
  environment: Environment;
  stripeAccountId: string;
  accountType: StripeAccountType;
  onboardingStatus: StripeOnboardingStatus;
  /** Raw Stripe capability map, e.g. `{ card_payments: 'active' }`. */
  capabilities: Record<string, string>;
  chargesEnabled: boolean;
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StripeAccountDeps {
  /** The caller's own client, so RLS applies. */
  client: SupabaseClient;
  stripe: Stripe;
}

export interface ConnectAccountInput {
  merchantId: string;
  environment: Environment;
  /** Prefills the Stripe account's contact email when known. */
  email?: string | null;
  /** ISO-3166 alpha-2 country. Stripe requires it for Express in most regions. */
  country?: string | null;
}

export interface AccountLinkInput {
  merchantId: string;
  environment: Environment;
  /** Where Stripe sends the merchant when the link expires or is interrupted. */
  refreshUrl: string;
  /** Where Stripe sends the merchant once onboarding is finished. */
  returnUrl: string;
}

export interface AccountStatusInput {
  merchantId: string;
  environment: Environment;
}

export interface AccountLinkResult {
  url: string;
  /** Unix seconds at which the onboarding link stops working. */
  expiresAt: number;
}

interface StripeAccountRow {
  id: string;
  merchant_id: string;
  environment: string;
  stripe_account_id: string;
  account_type: string;
  onboarding_status: string;
  capabilities: Record<string, string>;
  charges_enabled: boolean;
  payouts_enabled: boolean;
  details_submitted: boolean;
  created_at: string;
  updated_at: string;
}

function toEnvironment(value: string): Environment {
  if ((ENVIRONMENTS as readonly string[]).includes(value)) {
    return value as Environment;
  }
  throw internalError(`Unsupported environment "${value}".`);
}

function toAccountType(value: string): StripeAccountType {
  if ((STRIPE_ACCOUNT_TYPES as readonly string[]).includes(value)) {
    return value as StripeAccountType;
  }
  throw internalError(`Unsupported Stripe account type "${value}".`);
}

function toOnboardingStatus(value: string): StripeOnboardingStatus {
  if ((STRIPE_ONBOARDING_STATUSES as readonly string[]).includes(value)) {
    return value as StripeOnboardingStatus;
  }
  throw internalError(`Unsupported Stripe onboarding status "${value}".`);
}

function toStripeAccount(row: StripeAccountRow): MerchantStripeAccount {
  return {
    id: row.id,
    merchantId: row.merchant_id,
    environment: toEnvironment(row.environment),
    stripeAccountId: row.stripe_account_id,
    accountType: toAccountType(row.account_type),
    onboardingStatus: toOnboardingStatus(row.onboarding_status),
    capabilities: row.capabilities,
    chargesEnabled: row.charges_enabled,
    payoutsEnabled: row.payouts_enabled,
    detailsSubmitted: row.details_submitted,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Stripe's capability map, narrowed to the string values we persist. */
function describeCapabilities(account: Stripe.Account): Record<string, string> {
  const capabilities: Record<string, string> = {};
  for (const [key, value] of Object.entries(account.capabilities ?? {})) {
    if (typeof value === 'string') {
      capabilities[key] = value;
    }
  }
  return capabilities;
}

/**
 * The onboarding lifecycle Payrata records, derived from Stripe's account flags.
 *
 * `not_started` is only ever set at creation (the merchant has no link yet);
 * every read after that is derived here. `details_submitted` without
 * `charges_enabled` is `restricted` — Stripe has the information but has not
 * enabled charging — and a `disabled_reason` is likewise `restricted`.
 */
function deriveOnboardingStatus(account: Stripe.Account): StripeOnboardingStatus {
  if (account.details_submitted && account.charges_enabled) {
    return 'complete';
  }
  if (account.requirements?.disabled_reason) {
    return 'restricted';
  }
  if (account.details_submitted) {
    return 'restricted';
  }
  return 'in_progress';
}

/** The stored connected account for a merchant + environment, or null. */
export async function loadStripeAccount(
  client: SupabaseClient,
  merchantId: string,
  environment: Environment,
): Promise<MerchantStripeAccount | null> {
  const { data, error } = await client
    .from('merchant_stripe_accounts')
    .select(STRIPE_ACCOUNT_COLUMNS)
    .eq('merchant_id', merchantId)
    .eq('environment', environment)
    .maybeSingle();
  if (error) {
    throw fromDatabase(error, 'Loading the Stripe connected account');
  }
  return data ? toStripeAccount(data as StripeAccountRow) : null;
}

/**
 * Creates a Stripe Express account for the merchant and records the linkage.
 *
 * One account per merchant per environment (enforced by a unique constraint).
 * A second attempt is a 409 rather than silently reusing or overwriting the
 * existing account — the environment/account pairing is money-movement state and
 * must change deliberately.
 */
export async function createConnectedAccount(
  deps: StripeAccountDeps,
  context: ActorContext,
  input: ConnectAccountInput,
): Promise<MerchantStripeAccount> {
  requireMerchantPermission(context, input.merchantId, STRIPE_ACCOUNT_MANAGE_PERMISSION);

  if (await loadStripeAccount(deps.client, input.merchantId, input.environment)) {
    throw conflict(
      `A Stripe account is already connected for this merchant in ${input.environment}.`,
    );
  }

  const account = await deps.stripe.accounts.create({
    type: 'express',
    // card_payments + transfers are the minimum an Express account needs to
    // accept a Direct Charge and receive its payout.
    capabilities: {
      card_payments: { requested: true },
      transfers: { requested: true },
    },
    ...(input.email ? { email: input.email } : {}),
    ...(input.country ? { country: input.country } : {}),
    metadata: {
      payrata_merchant_id: input.merchantId,
      payrata_environment: input.environment,
    },
  });

  const { data, error } = await deps.client
    .from('merchant_stripe_accounts')
    .insert({
      merchant_id: input.merchantId,
      environment: input.environment,
      stripe_account_id: account.id,
      account_type: 'express',
      onboarding_status: 'not_started',
      capabilities: describeCapabilities(account),
      charges_enabled: account.charges_enabled,
      payouts_enabled: account.payouts_enabled,
      details_submitted: account.details_submitted,
    })
    .select(STRIPE_ACCOUNT_COLUMNS)
    .single();

  if (error) {
    throw fromDatabase(error, 'Storing the Stripe connected account');
  }
  return toStripeAccount(data as StripeAccountRow);
}

/**
 * Issues a fresh onboarding link for a connected account.
 *
 * Links are single-use and short-lived (Stripe expires them), so this is called
 * again each time the merchant resumes onboarding. The merchant must already
 * have an account.
 */
export async function createAccountLink(
  deps: StripeAccountDeps,
  context: ActorContext,
  input: AccountLinkInput,
): Promise<AccountLinkResult> {
  requireMerchantPermission(context, input.merchantId, STRIPE_ACCOUNT_MANAGE_PERMISSION);

  const account = await loadStripeAccount(deps.client, input.merchantId, input.environment);
  if (!account) {
    throw notFound('No Stripe account is connected for this merchant yet.');
  }

  const link = await deps.stripe.accountLinks.create({
    account: account.stripeAccountId,
    type: 'account_onboarding',
    refresh_url: input.refreshUrl,
    return_url: input.returnUrl,
  });

  return { url: link.url, expiresAt: link.expires_at };
}

/**
 * Reads the authoritative account state from Stripe and reflects it locally.
 *
 * Stripe is the source of truth for capabilities; the local row is a cache for
 * query performance and for RLS-scoped reads. This is the only place the two are
 * reconciled.
 */
export async function getAccountStatus(
  deps: StripeAccountDeps,
  context: ActorContext,
  input: AccountStatusInput,
): Promise<MerchantStripeAccount> {
  requireMerchantPermission(context, input.merchantId, STRIPE_ACCOUNT_READ_PERMISSION);

  const account = await loadStripeAccount(deps.client, input.merchantId, input.environment);
  if (!account) {
    throw notFound('No Stripe account is connected for this merchant yet.');
  }

  const remote = await deps.stripe.accounts.retrieve(account.stripeAccountId);

  const { data, error } = await deps.client
    .from('merchant_stripe_accounts')
    .update({
      onboarding_status: deriveOnboardingStatus(remote),
      capabilities: describeCapabilities(remote),
      charges_enabled: remote.charges_enabled,
      payouts_enabled: remote.payouts_enabled,
      details_submitted: remote.details_submitted,
      updated_at: new Date().toISOString(),
    })
    .eq('id', account.id)
    .select(STRIPE_ACCOUNT_COLUMNS)
    .single();

  if (error) {
    throw fromDatabase(error, 'Updating the Stripe connected account');
  }
  return toStripeAccount(data as StripeAccountRow);
}
