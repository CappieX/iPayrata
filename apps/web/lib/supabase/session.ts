import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

import { supabaseAnonKey, supabaseUrl } from '../env';

/**
 * Server-side session refresh, run from `proxy.ts` on every matched request.
 *
 * Why this exists: access tokens are short-lived (`auth.jwt_expiry`, default
 * 3600s). Without a request-time refresh, a user is silently logged out the
 * moment the access token expires, and the browser would have to become the
 * authority on refreshing — which is exactly the client-only auth this project
 * forbids.
 *
 * `getClaims()` is called purely so that the Supabase client performs the
 * refresh and writes the rotated cookies through `setAll`. The claims it returns
 * are NOT used for authorization here: a proxy matcher is not an authorization
 * boundary (a future refactor can move a handler out from under the matcher
 * without any test noticing). Every protected Route Handler re-validates the
 * membership from the database — see lib/auth/actor.ts.
 */
export async function updateSession(request: NextRequest): Promise<NextResponse> {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(supabaseUrl(), supabaseAnonKey(), {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet, headers) {
        for (const { name, value } of cookiesToSet) {
          request.cookies.set(name, value);
        }

        response = NextResponse.next({ request });

        for (const { name, value, options } of cookiesToSet) {
          response.cookies.set(name, value, options);
        }

        for (const [key, value] of Object.entries(headers)) {
          response.headers.set(key, value);
        }
      },
    },
  });

  await supabase.auth.getClaims();

  return response;
}
