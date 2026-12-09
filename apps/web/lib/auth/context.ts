/**
 * Tenant context resolution (the data-access half of authentication).
 *
 * Three rules this module exists to enforce:
 *
 *   1. The JWT is never an authorization source. The `merchant_id` claim minted
 *      by the custom access token hook is a performance hint only; every
 *      protected request re-queries `merchant_memberships` here. That is what
 *      makes a revoked membership take effect on the *next* request instead of
 *      whenever the access token happens to expire.
 *   2. The database decides scope. All reads below go through the caller's own
 *      Supabase client, so RLS — not this code — is what limits the rows.
 *   3. It is framework-free. It takes a `SupabaseClient` rather than request
 *      objects, so the same code path can be exercised directly by the
 *      integration suite, by Route Handlers, Server Actions and Server
 *      Components.
 *
 * The merchant's `track` is part of the tenant context on purpose. Track 1
 * (direct orchestrator / Stripe Connect direct charges) and Track 2 (Payrata is
 * the merchant of record) have different money flows, so downstream code must
 * branch on it rather than assume a single model.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { MERCHANT_TRACKS, type MerchantRole, type MerchantTrack } from '@payrata/shared';
import { isMerchantRole } from '@payrata/security';

import {
  fromDatabase,
  internalError,
  profileInactive,
  profileMissing,
  unauthenticated,
} from './errors';

/** A live (status = 'active') membership, joined with its merchant. */
export interface MerchantMembership {
  merchantId: string;
  role: MerchantRole;
  /** Which native merchant model the tenant operates under. */
  track: MerchantTrack;
  legalName: string;
  tradingName: string | null;
  joinedAt: string | null;
}

export interface ActorProfile {
  id: string;
  email: string;
  fullName: string | null;
  isActive: boolean;
}

export interface ActorContext {
  userId: string;
  email: string | null;
  profile: ActorProfile;
  isPlatformAdmin: boolean;
  /** Every merchant this user may act in, oldest membership first. */
  memberships: MerchantMembership[];
  /** The merchant this request acts in, or null when the user has none. */
  activeMerchant: MerchantMembership | null;
}

interface ProfileRow {
  id: string;
  email: string;
  full_name: string | null;
  is_active: boolean;
}

interface MembershipRow {
  merchant_id: string;
  role: string;
  joined_at: string | null;
  merchants: {
    id: string;
    legal_name: string;
    trading_name: string | null;
    track: string;
  } | null;
}

function toTrack(value: string): MerchantTrack {
  if ((MERCHANT_TRACKS as readonly string[]).includes(value)) {
    return value as MerchantTrack;
  }
  // The database knows a track this build does not. Failing loudly is the only
  // safe option: silently defaulting would let a merchant-of-record tenant be
  // treated as a direct orchestrator, i.e. the wrong party would own the VAT
  // position and the payout arithmetic.
  throw internalError(`Unsupported merchant track "${value}".`);
}

function toMembership(row: MembershipRow): MerchantMembership {
  if (!isMerchantRole(row.role)) {
    throw internalError(`Unsupported merchant role "${row.role}".`);
  }
  const merchant = row.merchants;
  if (!merchant) {
    throw internalError(`Membership for merchant ${row.merchant_id} is missing its merchant.`);
  }
  return {
    merchantId: row.merchant_id,
    role: row.role,
    track: toTrack(merchant.track),
    legalName: merchant.legal_name,
    tradingName: merchant.trading_name,
    joinedAt: row.joined_at,
  };
}

/**
 * Resolves the signed-in actor and the tenant they are acting in.
 *
 * `preferredMerchantId` is the caller's stored choice (the active-merchant
 * cookie). It is honoured only if it still resolves to an active membership;
 * otherwise the oldest active membership becomes the default, so removing a
 * merchant from a user degrades them gracefully instead of locking them out.
 *
 * @throws AppError `unauthenticated`, `profile_missing`, `profile_inactive` or
 *   `internal_error`.
 */
export async function resolveActorContext(
  client: SupabaseClient,
  preferredMerchantId: string | null = null,
): Promise<ActorContext> {
  const { data: claimsData, error: claimsError } = await client.auth.getClaims();
  if (claimsError) {
    throw unauthenticated('The session is no longer valid.');
  }
  const claims = claimsData?.claims;
  const userId = claims?.sub;
  if (!userId) {
    throw unauthenticated();
  }

  const { data: profileData, error: profileError } = await client
    .from('users')
    .select('id, email, full_name, is_active')
    .eq('id', userId)
    .maybeSingle();
  if (profileError) {
    throw fromDatabase(profileError, 'Loading the Payrata profile');
  }
  if (!profileData) {
    throw profileMissing();
  }
  const profile = profileData as ProfileRow;
  if (!profile.is_active) {
    throw profileInactive();
  }

  // The authorization-critical query: live memberships, re-read on every
  // protected request. Ordered to match the token hook's "primary merchant"
  // ordering (oldest joined, then oldest created, then id) so the cookie-less
  // default agrees with the claim.
  const { data: membershipData, error: membershipError } = await client
    .from('merchant_memberships')
    .select('merchant_id, role, joined_at, merchants ( id, legal_name, trading_name, track )')
    .eq('user_id', userId)
    .eq('status', 'active')
    .order('joined_at', { ascending: true, nullsFirst: false })
    .order('created_at', { ascending: true })
    .order('merchant_id', { ascending: true });
  if (membershipError) {
    throw fromDatabase(membershipError, 'Loading merchant memberships');
  }

  const memberships = ((membershipData ?? []) as unknown as MembershipRow[]).map(toMembership);

  const { data: adminData, error: adminError } = await client
    .from('platform_admins')
    .select('user_id')
    .eq('user_id', userId)
    .maybeSingle();
  if (adminError) {
    throw fromDatabase(adminError, 'Checking platform administrator status');
  }

  return {
    userId,
    email: typeof claims.email === 'string' ? claims.email : profile.email,
    profile: {
      id: profile.id,
      email: profile.email,
      fullName: profile.full_name,
      isActive: profile.is_active,
    },
    isPlatformAdmin: adminData !== null,
    memberships,
    activeMerchant: pickActiveMerchant(memberships, preferredMerchantId),
  };
}

/**
 * Which membership is "the" merchant for this request.
 *
 * The stored preference wins only while it is still an active membership. This
 * is a preference, not a grant: the merchant list it is validated against came
 * from the database moments earlier.
 */
export function pickActiveMerchant(
  memberships: readonly MerchantMembership[],
  preferredMerchantId: string | null,
): MerchantMembership | null {
  if (preferredMerchantId) {
    const preferred = memberships.find(
      (membership) => membership.merchantId === preferredMerchantId,
    );
    if (preferred) {
      return preferred;
    }
  }
  return memberships[0] ?? null;
}

/** True when the tenant has Payrata acting as its merchant of record (Track 2). */
export function isMerchantOfRecord(membership: MerchantMembership | null): boolean {
  return membership?.track === 'merchant_of_record';
}
