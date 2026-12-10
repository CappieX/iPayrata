# M5 — Provider Configuration (Vault credentials and connection tests)

**Status:** Complete

**Delivered:** 2026-12-10 — commit `63b7cd7` ("M% implmented")

## What the milestone delivered

Per-merchant provider configuration: credentials encrypted in Supabase Vault, the
service that stores/reads/rotates them, a credential shape gate, a connection-test
capability, and the provider settings UI and API routes that use them.

- **Vault wrapper (database).** `supabase/migrations/20261210140000_vault_secret_rpc.sql`
  enables `supabase_vault` and defines `private.fn_vault_assert_provider_owner` plus the
  `public` RPCs `vault_create_secret`, `vault_read_secret`, `vault_secret_name` and
  `vault_delete_secret`, all `SECURITY DEFINER`.
- **Vault wrapper (library).** `packages/security/src/vault.ts` — `createVault`,
  `buildSecretName`, and the `VAULT_SECRET_PREFIX = 'payrata'` naming convention, with
  `vault.test.ts`.
- **Credentials service.** `apps/web/lib/providers/credentials.ts` — `storeCredential`,
  `getCredential`, `rotateCredential`, `loadProviderConfiguration`,
  `listProviderStatuses` and `recordProviderAuditEvent`, with `credentials.test.ts`.
- **Connection test.** `apps/web/lib/providers/connection-test.ts` — the credential
  shape gate `inspectCredential` and `testProviderConnection`, with
  `connection-test.test.ts`.
- **API routes.** `apps/web/app/api/providers/[id]/credentials/route.ts` and
  `apps/web/app/api/providers/[id]/test/route.ts`.
- **UI.** `apps/web/app/(dashboard)/settings/providers/page.tsx` and the
  `test-connection-button.tsx` client component.
- **Integration test.** `apps/web/tests/integration/providers-vault.test.ts`.

## Files created / modified

- `supabase/migrations/20261210140000_vault_secret_rpc.sql`
- `packages/security/src/vault.ts`, `packages/security/src/vault.test.ts`,
  `packages/security/src/index.ts`, `packages/security/tsconfig.json`
- `apps/web/lib/providers/credentials.ts`, `apps/web/lib/providers/credentials.test.ts`
- `apps/web/lib/providers/connection-test.ts`, `apps/web/lib/providers/connection-test.test.ts`
- `apps/web/app/(dashboard)/settings/providers/page.tsx`,
  `apps/web/app/(dashboard)/settings/providers/test-connection-button.tsx`
- `apps/web/app/api/providers/[id]/credentials/route.ts`,
  `apps/web/app/api/providers/[id]/test/route.ts`
- `apps/web/tests/integration/providers-vault.test.ts`
- `apps/web/lib/auth/validation.ts` (extended)

## Key decisions (and why)

- **Credentials never touch application tables in plaintext.** They are written through
  `SECURITY DEFINER` RPCs into Supabase Vault, so the encryption boundary is the
  database, not the app.
- **An ownership check precedes every Vault operation.**
  `private.fn_vault_assert_provider_owner` asserts the caller may act on the merchant's
  configuration before the secret RPC runs, so one tenant cannot read another's secret.
- **A deterministic secret name.** `payrata/{merchant}/{provider}/{environment}/{uuid}`
  makes `vault_secret_name` resolvable without a separate lookup table and makes rotation
  auditable.
- **Shape gate before any network call.** `inspectCredential` validates the credential's
  shape before a connection attempt, so a malformed credential is reported as such rather
  than surfacing as an opaque provider error.
- **Every test attempt is audited.** The connection-test path records a
  `provider.connection_tested` audit event, attributed to the acting user and pointing at
  the configuration.

## Tests

- Unit: `packages/security/src/vault.test.ts`;
  `apps/web/lib/providers/credentials.test.ts`;
  `apps/web/lib/providers/connection-test.test.ts`.
- Integration: `apps/web/tests/integration/providers-vault.test.ts` — live Supabase,
  skipped without credentials.

Test counts at M5 landing time: not recorded in the repository. Current counts (measured
with `pnpm test` while writing this document): `credentials.test.ts` 20 tests;
`connection-test.test.ts` 29 tests (extended by M6/M7).

## Verification

`pnpm test` for the unit suites, and `pnpm --filter @payrata/web test:integration` for
the Vault round-trip against a live project. The connection-test route's behaviour at M5
is the shape gate plus provider enumeration; the live network pings arrive with the
concrete adapters in M6 (Klarna) and M7 (Scalapay).

## Dependencies

- `@payrata/security` (Vault wrapper) and `@payrata/shared`.
- The M3 schema (`merchant_provider_configs`, `provider_credentials`, `audit_logs`,
  `payment_providers`) and the Supabase Vault extension.

## Known gaps

- The `provider.connection_tested` audit event could not be asserted in-process at M5:
  `POST /api/providers/:id/test` resolves its actor through `next/headers` (the request
  cookies), so the Route Handler has no request scope when called as a plain function.
  The seam is closed by an HTTP-level integration test in M7
  (`apps/web/tests/integration/provider-connection-http.test.ts`).
- At M5 the connection test has no live provider to call; `testProviderConnection`
  gains real Klarna and Scalapay pings in M6/M7, and Stripe returns
  `unsupported_provider` as of the M7 working tree.
