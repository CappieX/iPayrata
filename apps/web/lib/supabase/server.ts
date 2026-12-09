import { createServerClient } from '@supabase/ssr';
import { cookies } from 'next/headers';

import { supabaseAnonKey, supabaseUrl } from '../env';

/**
 * Request-scoped Supabase client for Server Components, Server Actions and
 * Route Handlers.
 *
 * A NEW client must be created for every request. `@supabase/ssr` keeps session
 * state on the instance, and the cache headers that accompany a token refresh
 * are only emitted once per instance — reusing a client across requests would
 * leave later responses without them.
 *
 * Session initialization is lazy: `getSession()`, `getUser()` or `getClaims()`
 * must be called early in the request, before the response is committed,
 * otherwise a rotated refresh token cannot be persisted.
 */
export async function createSupabaseServerClient() {
  const cookieStore = await cookies();

  return createServerClient(supabaseUrl(), supabaseAnonKey(), {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          for (const { name, value, options } of cookiesToSet) {
            cookieStore.set(name, value, options);
          }
        } catch {
          // Server Components may not write cookies. proxy.ts performs the
          // session refresh (and therefore the cookie write) on every request,
          // so this is a no-op rather than an error.
        }
      },
    },
  });
}
