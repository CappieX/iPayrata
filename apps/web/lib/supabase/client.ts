'use client';

import { createBrowserClient } from '@supabase/ssr';

import { supabaseAnonKey, supabaseUrl } from '../env';

/**
 * Browser Supabase client.
 *
 * Phase 1 intentionally does NOT use this for authentication: sign-in, sign-up
 * and sign-out all go through Route Handlers so the session is established and
 * refreshed server-side. This client exists for reading the browser session and
 * for future realtime subscriptions — never as an authorization boundary.
 */
export function createSupabaseBrowserClient() {
  return createBrowserClient(supabaseUrl(), supabaseAnonKey());
}
