import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/**
 * Unit-test configuration.
 *
 * These tests exercise the framework-free half of the auth layer only: RBAC
 * guards are pure functions over an `ActorContext`, and the context resolver
 * takes a `SupabaseClient` rather than request objects. That is why the full
 * 5 x 14 permission matrix runs here with no HTTP server, no cookies and no
 * database.
 *
 * The live-database suite is a separate run — see vitest.integration.config.ts.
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
    include: ['lib/**/*.test.ts'],
  },
});
