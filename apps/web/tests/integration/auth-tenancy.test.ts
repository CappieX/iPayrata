/**
 * M4 integration suite — authentication, tenancy, RBAC and merchant switching
 * against the live Supabase project.
 *
 * These tests deliberately use a real project rather than mocks, because the
 * properties M4 claims are properties of the database interaction:
 *
 *   * a sign-up materialises a `public.users` row through the auth trigger,
 *   * scope comes from RLS over live `merchant_memberships` rows, and
 *   * revoking a membership removes access on the very NEXT request, even though
 *     the JWT that request carries still names the revoked merchant.
 *
 * Fixtures are created with the service-role key (Phase 1 onboarding is
 * administrator-created) and removed in `afterAll`.
 */
import { randomUUID } from 'node:crypto';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { MerchantRole, MerchantTrack } from '@payrata/shared';

import { resolveActorContext } from '../../lib/auth/context';
import {
  requireActiveMerchant,
  requireMerchantAccess,
  requireMerchantPermission,
} from '../../lib/auth/guard';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL ?? '';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '';
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY ?? '';

const CAN_RUN = SUPABASE_URL !== '' && SUPABASE_ANON_KEY !== '' && SERVICE_ROLE_KEY !== '';

/** Fails the run loudly if the assertion is exercised in a broken state. */
function assertDefined<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) {
    throw new Error(message);
  }
  return value;
}

function anonClient(): SupabaseClient {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const segment = token.split('.')[1];
  if (!segment) {
    return {};
  }
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;
}

const createdMerchantIds: string[] = [];
const createdUserIds: string[] = [];

const admin = CAN_RUN
  ? createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : null;

function adminClient(): SupabaseClient {
  return assertDefined(admin, 'service-role client is not configured');
}

async function createMerchant(label: string, track: MerchantTrack): Promise<string> {
  const { data, error } = await adminClient()
    .from('merchants')
    .insert({
      legal_name: `${label} Srl`,
      trading_name: label,
      country: 'IT',
      contact_email: `${label.toLowerCase()}@example.com`,
      track,
    })
    .select('id')
    .single();
  if (error) {
    throw new Error(`creating merchant "${label}" failed: ${error.message}`);
  }
  const id = assertDefined((data as { id: string } | null)?.id, 'merchant insert returned no id');
  createdMerchantIds.push(id);
  return id;
}

async function createMembership(input: {
  merchantId: string;
  userId: string;
  role: MerchantRole;
  joinedAt: string | null;
}): Promise<void> {
  const { error } = await adminClient()
    .from('merchant_memberships')
    .insert({
      merchant_id: input.merchantId,
      user_id: input.userId,
      role: input.role,
      status: 'active',
      joined_at: input.joinedAt,
    });
  if (error) {
    throw new Error(`creating membership failed: ${error.message}`);
  }
}

async function revokeMembership(merchantId: string, userId: string): Promise<void> {
  const { error } = await adminClient()
    .from('merchant_memberships')
    .update({ status: 'revoked', revoked_at: new Date().toISOString() })
    .eq('merchant_id', merchantId)
    .eq('user_id', userId);
  if (error) {
    throw new Error(`revoking membership failed: ${error.message}`);
  }
}

interface TestUser {
  email: string;
  password: string;
  userId: string;
}

/**
 * Creates the credential for a fixture user.
 *
 * The public sign-up endpoint validates that the address's domain can receive
 * mail and then sends a confirmation e-mail. Neither is possible from an
 * automated test, so the credential is created pre-confirmed through the Auth
 * admin API instead. What this suite is actually asserting is unaffected: the
 * row still lands in `auth.users`, and it is the `on_auth_user_created` trigger
 * (20261210120000_auth_user_sync.sql) that must project it into `public.users`.
 */
async function createUser(fullName: string): Promise<TestUser> {
  const email = `payrata.m4.${Date.now()}.${randomUUID().slice(0, 8)}@gmail.com`;
  const password = 'M4-integration-password-91af';

  const { data, error } = await adminClient().auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName },
  });
  if (error) {
    throw new Error(`creating the fixture user failed: ${error.message}`);
  }
  const user = assertDefined(data.user, 'the Auth admin API returned no user');
  createdUserIds.push(user.id);

  return { email, password, userId: user.id };
}

async function signInAs(email: string, password: string): Promise<SupabaseClient> {
  const client = anonClient();
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) {
    throw new Error(`sign-in failed for ${email}: ${error.message}`);
  }
  return client;
}

async function currentAccessToken(client: SupabaseClient): Promise<string> {
  const { data } = await client.auth.getSession();
  return assertDefined(data.session?.access_token, 'expected an active session');
}

async function accessibleMerchantIds(client: SupabaseClient): Promise<string[]> {
  const { data, error } = await client.from('merchants').select('id');
  if (error) {
    throw new Error(`reading merchants failed: ${error.message}`);
  }
  return ((data ?? []) as { id: string }[]).map((row) => row.id).sort();
}

const DAY_MS = 24 * 60 * 60 * 1000;

describe.skipIf(!CAN_RUN)('M4 auth, tenancy and RBAC (live Supabase)', () => {
  // Fixture state, filled in beforeAll and shared by the scenarios below.
  let ownerUser: TestUser;
  let switcherUser: TestUser;
  let revokedUser: TestUser;

  let merchantOne = '';
  let merchantTwo = '';
  let merchantThree = '';
  let merchantFour = '';
  let merchantOther = '';

  let ownerClient: SupabaseClient;
  let switcherClient: SupabaseClient;
  let revokedClient: SupabaseClient;

  let hookClaimsPresent = false;

  beforeAll(async () => {
    ownerUser = await createUser('M4 Owner');
    switcherUser = await createUser('M4 Switcher');
    revokedUser = await createUser('M4 Revoked');

    merchantOne = await createMerchant('M4 One', 'direct_orchestrator');
    merchantTwo = await createMerchant('M4 Two', 'direct_orchestrator');
    merchantThree = await createMerchant('M4 Three', 'merchant_of_record');
    merchantFour = await createMerchant('M4 Four', 'direct_orchestrator');
    merchantOther = await createMerchant('M4 Other', 'direct_orchestrator');

    await createMembership({
      merchantId: merchantOne,
      userId: ownerUser.userId,
      role: 'owner',
      joinedAt: new Date(Date.now() - 2 * DAY_MS).toISOString(),
    });
    await createMembership({
      merchantId: merchantTwo,
      userId: switcherUser.userId,
      role: 'viewer',
      joinedAt: new Date(Date.now() - 2 * DAY_MS).toISOString(),
    });
    await createMembership({
      merchantId: merchantThree,
      userId: switcherUser.userId,
      role: 'operator',
      joinedAt: new Date(Date.now() - 1 * DAY_MS).toISOString(),
    });
    await createMembership({
      merchantId: merchantFour,
      userId: revokedUser.userId,
      role: 'admin',
      joinedAt: new Date(Date.now() - 1 * DAY_MS).toISOString(),
    });

    ownerClient = await signInAs(ownerUser.email, ownerUser.password);
    switcherClient = await signInAs(switcherUser.email, switcherUser.password);
    revokedClient = await signInAs(revokedUser.email, revokedUser.password);

    // Whether the custom access token hook is enabled on this project decides
    // whether the JWT carries merchant claims at all. The staleness assertion
    // below is only meaningful when it does.
    const claims = decodeJwtPayload(await currentAccessToken(revokedClient));
    hookClaimsPresent = Array.isArray(claims.merchant_ids) && claims.merchant_ids.length > 0;
  });

  afterAll(async () => {
    for (const merchantId of createdMerchantIds) {
      await adminClient().from('merchants').delete().eq('id', merchantId);
    }
    for (const userId of createdUserIds) {
      await adminClient().auth.admin.deleteUser(userId);
    }
  });

  describe('new auth user -> public.users row -> membership -> scoped access', () => {
    it('materialises the public.users profile row from the auth trigger', async () => {
      const { data, error } = await adminClient()
        .from('users')
        .select('id, email, full_name, is_active')
        .eq('id', ownerUser.userId)
        .single();
      expect(error).toBeNull();
      const profile = assertDefined(
        data as { email: string; full_name: string | null; is_active: boolean } | null,
        'no profile row was projected from auth.users',
      );
      expect(profile.email).toBe(ownerUser.email);
      expect(profile.full_name).toBe('M4 Owner');
      expect(profile.is_active).toBe(true);
    });

    it('resolves the actor and the active merchant from live membership rows', async () => {
      const context = await resolveActorContext(ownerClient);
      expect(context.userId).toBe(ownerUser.userId);
      expect(context.profile.email).toBe(ownerUser.email);
      expect(context.isPlatformAdmin).toBe(false);
      expect(context.memberships).toHaveLength(1);
      expect(context.activeMerchant?.merchantId).toBe(merchantOne);
      expect(context.activeMerchant?.role).toBe('owner');
      expect(context.activeMerchant?.track).toBe('direct_orchestrator');
      expect(context.activeMerchant?.legalName).toBe('M4 One Srl');
    });

    it('scopes reads to that merchant through RLS, not through the JWT claim', async () => {
      expect(await accessibleMerchantIds(ownerClient)).toEqual([merchantOne]);
    });

    it('lets the owner perform a membership:manage action', async () => {
      const context = await resolveActorContext(ownerClient);
      expect(requireMerchantPermission(context, merchantOne, 'membership:manage').role).toBe('owner');
    });

    it('denies that same action against a merchant the user is not a member of', async () => {
      const context = await resolveActorContext(ownerClient);
      expect(() => requireMerchantAccess(context, merchantOther)).toThrowError(
        expect.objectContaining({ code: 'merchant_access_denied', status: 403 }),
      );
    });
  });

  describe('multi-membership switching scopes every later query', () => {
    it('defaults to the oldest active membership when no preference is stored', async () => {
      const context = await resolveActorContext(switcherClient, null);
      expect(context.memberships.map((m) => m.merchantId)).toEqual([merchantTwo, merchantThree]);
      expect(context.activeMerchant?.merchantId).toBe(merchantTwo);
    });

    it('honours a stored preference that is still an active membership', async () => {
      const context = await resolveActorContext(switcherClient, merchantThree);
      expect(context.activeMerchant?.merchantId).toBe(merchantThree);
      expect(context.activeMerchant?.role).toBe('operator');
      expect(context.activeMerchant?.track).toBe('merchant_of_record');
    });

    it('falls back to the oldest membership when the preference is stale', async () => {
      const context = await resolveActorContext(switcherClient, randomUUID());
      expect(context.activeMerchant?.merchantId).toBe(merchantTwo);
    });

    it('ignores a preference for a merchant the user is not a member of', async () => {
      const context = await resolveActorContext(switcherClient, merchantOther);
      expect(context.activeMerchant?.merchantId).toBe(merchantTwo);
    });

    it('sees exactly its two merchants through RLS', async () => {
      expect(await accessibleMerchantIds(switcherClient)).toEqual(
        [merchantTwo, merchantThree].sort(),
      );
    });

    it('applies the role held in the merchant the action targets, not the active one', async () => {
      const context = await resolveActorContext(switcherClient, merchantTwo);

      // operator in merchantThree ...
      expect(requireMerchantPermission(context, merchantThree, 'transaction:create').role).toBe(
        'operator',
      );
      // ... but only viewer in merchantTwo.
      expect(() => requireMerchantPermission(context, merchantTwo, 'transaction:create')).toThrowError(
        expect.objectContaining({ code: 'forbidden', status: 403 }),
      );
    });
  });

  describe('revoking a membership mid-session denies the next request', () => {
    it('grants access while the membership is active', async () => {
      const context = await resolveActorContext(revokedClient);
      expect(context.activeMerchant?.merchantId).toBe(merchantFour);
      expect(requireActiveMerchant(context).role).toBe('admin');
    });

    it('denies the next request after the membership is revoked', async () => {
      const tokenBefore = await currentAccessToken(revokedClient);
      await revokeMembership(merchantFour, revokedUser.userId);

      // Same session, same (unexpired) access token — no refresh in between.
      const tokenAfter = await currentAccessToken(revokedClient);
      expect(tokenAfter).toBe(tokenBefore);

      const context = await resolveActorContext(revokedClient);
      expect(context.memberships).toEqual([]);
      expect(context.activeMerchant).toBeNull();
      expect(() => requireActiveMerchant(context)).toThrowError(
        expect.objectContaining({ code: 'no_active_merchant', status: 403 }),
      );
      expect(() => requireMerchantAccess(context, merchantFour)).toThrowError(
        expect.objectContaining({ code: 'merchant_access_denied', status: 403 }),
      );
    });

    it('no longer reaches the merchant through RLS either', async () => {
      expect(await accessibleMerchantIds(revokedClient)).toEqual([]);
    });

    it('the stale JWT still names the revoked merchant — proving it is not the authority', async ({
      skip,
    }) => {
      if (!hookClaimsPresent) {
        skip();
      }
      const claims = decodeJwtPayload(await currentAccessToken(revokedClient));
      expect(claims.merchant_ids).toContain(merchantFour);
      expect(claims.merchant_id).toBe(merchantFour);
    });
  });
});
