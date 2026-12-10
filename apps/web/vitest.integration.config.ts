import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/**
 * Integration-test configuration.
 *
 * These tests talk to a real Supabase project (auth + PostgREST + RLS) because
 * the behaviour under test IS the database interaction: that a revoked
 * membership removes access on the very next request, and that RLS — not the
 * JWT claim — decides scope. There is no way to fake that with a mock.
 *
 * Credentials come from the repo-root `.env.local` (see tests/integration/setup.ts).
 */
export default defineConfig({
  resolve: {
    alias: {
      '@payrata/payments': fileURLToPath(
        new URL('../../packages/payments/src/index.ts', import.meta.url),
      ),
      '@payrata/provider-adapters': fileURLToPath(
        new URL('../../packages/provider-adapters/src/index.ts', import.meta.url),
      ),
      '@payrata/shared': fileURLToPath(
        new URL('../../packages/shared/src/index.ts', import.meta.url),
      ),
      '@payrata/security': fileURLToPath(
        new URL('../../packages/security/src/index.ts', import.meta.url),
      ),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.test.ts'],
    setupFiles: ['tests/integration/setup.ts'],
    // Round trips to a remote project: allow generous time per case.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // The suites share one Supabase project and one fixture namespace.
    fileParallelism: false,
  },
});
