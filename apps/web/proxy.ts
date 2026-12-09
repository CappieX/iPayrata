import type { NextRequest } from 'next/server';

import { updateSession } from './lib/supabase/session';

/**
 * Next.js 16 renamed the `middleware` file convention to `proxy` (see
 * node_modules/next/dist/docs/app/api-reference/file-conventions/proxy.md).
 * The exported function is named `proxy` accordingly; `runtime` is not a valid
 * option here because proxy files default to the Node.js runtime.
 */
export async function proxy(request: NextRequest) {
  return updateSession(request);
}

export const config = {
  matcher: [
    /*
     * Run on everything except Next.js internals and static assets. Auth
     * cookies must be refreshed on HTML routes as well as API routes,
     * otherwise a Server Component render can see an expired session.
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
