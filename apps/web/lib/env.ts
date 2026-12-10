/**
 * Environment access.
 *
 * Every value is read lazily, inside a function, and never at module scope. That
 * matters for two reasons:
 *   1. `next build` runs in environments where secrets are absent; importing a
 *      module must never throw there.
 *   2. `NEXT_PUBLIC_*` variables are inlined by Next.js only when they appear as
 *      a literal `process.env.NEXT_PUBLIC_X` member expression, so the literal
 *      form is used below rather than a generic `process.env[name]` lookup.
 *
 * The service-role key must never reach a client bundle: it is only referenced
 * from modules that are exclusively imported by Route Handlers.
 */

function required(name: string, value: string | undefined): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export function supabaseUrl(): string {
  return required('NEXT_PUBLIC_SUPABASE_URL', process.env.NEXT_PUBLIC_SUPABASE_URL);
}

export function supabaseAnonKey(): string {
  return required('NEXT_PUBLIC_SUPABASE_ANON_KEY', process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
}

/**
 * Server-only. Used to create merchants / memberships (Phase 1 onboarding is
 * administrator-created) and to run test fixtures.
 */
export function supabaseServiceRoleKey(): string {
  return required('SUPABASE_SERVICE_ROLE_KEY', process.env.SUPABASE_SERVICE_ROLE_KEY);
}

/**
 * Public origin the app is served from. Used to build links that Supabase Auth
 * and invitation e-mails have to send users back to.
 */
export function appBaseUrl(): string {
  return process.env.APP_BASE_URL ?? 'http://localhost:3000';
}

/**
 * Stripe secret API key. Server-only; must never reach a client bundle.
 *
 * Until Marco confirms the Payrata platform Stripe account (and its Connect
 * settings), the only key that exists is a Connect *test-mode* key
 * (`sk_test_...`). lib/stripe/client.ts derives the mode from the prefix so the
 * Connect code can state which mode it is running in; a live key must not be
 * added until the platform account is confirmed.
 */
export function stripeSecretKey(): string {
  return required('STRIPE_SECRET_KEY', process.env.STRIPE_SECRET_KEY);
}
