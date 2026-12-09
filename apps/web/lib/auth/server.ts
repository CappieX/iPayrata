/**
 * Next.js-facing half of the auth context.
 *
 * Only this module touches `next/headers`; lib/auth/context.ts stays a pure
 * function of (SupabaseClient, preferred merchant) so it can be integration
 * tested outside a request scope.
 */
import { cookies } from 'next/headers';

import { createSupabaseServerClient } from '../supabase/server';
import { resolveActorContext, type ActorContext } from './context';

/**
 * Cookie holding the caller's chosen active merchant ("merchant switching").
 *
 * It is a *preference*, never an authorization source: resolveActorContext
 * validates it against live memberships and silently falls back to the oldest
 * active membership when it is absent, stale, or points at a merchant the user
 * no longer belongs to.
 */
export const ACTIVE_MERCHANT_COOKIE = 'payrata-active-merchant';

const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/** Resolves the actor + tenant context for the current request. */
export async function loadActorContext(): Promise<ActorContext> {
  const cookieStore = await cookies();
  const client = await createSupabaseServerClient();
  return resolveActorContext(client, cookieStore.get(ACTIVE_MERCHANT_COOKIE)?.value ?? null);
}

/** Records the caller's active merchant for subsequent requests. */
export async function setActiveMerchantCookie(merchantId: string): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.set(ACTIVE_MERCHANT_COOKIE, merchantId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: COOKIE_MAX_AGE_SECONDS,
  });
}

/** Drops the stored merchant preference (sign-out). */
export async function clearActiveMerchantCookie(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(ACTIVE_MERCHANT_COOKIE);
}
