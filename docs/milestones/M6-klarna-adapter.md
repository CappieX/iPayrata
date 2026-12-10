# M6 — Klarna Adapter + Webhook Verification

**Status:** Complete

**Delivered:** 2026-12-10 — commit `8a21989` ("M6 — Klarna adapter (sandbox) + webhook verification")

## What the milestone delivered

The first concrete payment-provider adapter: Klarna, sandbox-first, including signed
webhook verification, and the wiring that lets the M5 connection test actually reach
Klarna.

- **Adapter.** `packages/provider-adapters/src/klarna/adapter.ts` — `KlarnaAdapter` and
  `parseKlarnaCredential`, with `KLARNA_BASE_URLS` (sandbox / production) and a `ping()`
  connection test.
- **Error mapping.** `packages/provider-adapters/src/klarna/errors.ts` — the Klarna error
  types and their classification into the shared retryable/conclusive/fallback model.
- **Webhook verification.** `packages/provider-adapters/src/klarna/webhook.ts` — HMAC
  verification and event parsing.
- **Wiring.** `packages/provider-adapters/src/klarna/index.ts`, the registry
  (`defaultKlarnaAdapter` / `registerDefaultAdapters`) and package exports.
- **App integration.** `apps/web/lib/providers/connection-test.ts` extended to run the
  Klarna ping, `apps/web/app/api/providers/[id]/test/route.ts`,
  `apps/web/app/(dashboard)/settings/providers/test-connection-button.tsx`, and the
  `providers-vault.test.ts` integration suite.

## Files created / modified

- `packages/provider-adapters/src/klarna/adapter.ts` (+ `adapter.test.ts`),
  `errors.ts` (+ `errors.test.ts`), `webhook.ts` (+ `webhook.test.ts`), `index.ts`.
- `packages/provider-adapters/src/index.ts`, `packages/provider-adapters/package.json`,
  `packages/provider-adapters/tsconfig.json`.
- `apps/web/lib/providers/connection-test.ts` (+ `connection-test.test.ts`),
  `apps/web/app/api/providers/[id]/test/route.ts`,
  `apps/web/app/(dashboard)/settings/providers/test-connection-button.tsx`,
  `apps/web/tests/integration/providers-vault.test.ts`, `apps/web/package.json`,
  `apps/web/vitest.config.ts`, `apps/web/vitest.integration.config.ts`.

## Key decisions (and why)

- **Verify the signature over the raw body.** Klarna signs an HMAC-SHA256 digest over
  the bytes as received — not a re-serialised object — rendered as lowercase hexadecimal
  (64 characters, explicitly not Base64), carried in the `Klarna-Signature` header. The
  adapter therefore verifies against the raw request body.
- **Support key rotation.** The `Klarna-Signing-Key-Id` header names which signing key
  produced the digest, so several keys can be valid at once during a rotation.
- **Two independent replay defences.** A timestamp tolerance window rejects replayed
  deliveries, and `metadata.event_id` is persisted as `provider_event_id` where the
  `webhook_events` table is unique on `(provider, provider_event_id)` — so a redelivery
  of an already-stored event is discarded as a duplicate. The tolerance is deliberately
  far shorter than Klarna's retry horizon (up to 12 hours), so a genuinely old delivery
  is rejected rather than trusted.
- **Klarna speaks minor units.** Unlike Scalapay (M7), Klarna amounts are integer minor
  units, which matches the domain's internal `Money` representation with no boundary
  conversion.
- **Environment-default adapters.** The registry's `defaultKlarnaAdapter` builds an
  adapter from the platform sandbox environment; per-merchant credentials from Vault
  (M5) are supplied by the request path. An absent key still yields a constructible
  adapter whose calls simply fail authentication.

## Tests

- `packages/provider-adapters/src/klarna/errors.test.ts`, `webhook.test.ts`,
  `adapter.test.ts` — all added in the M6 commit.
- `apps/web/lib/providers/connection-test.test.ts` (extended) and
  `apps/web/tests/integration/providers-vault.test.ts` (extended).

Test counts at M6 landing time: not recorded in the repository. Current counts (measured
with `pnpm test` while writing this document): `klarna/errors.test.ts` 44 tests,
`klarna/webhook.test.ts` 19 tests, `klarna/adapter.test.ts` 36 tests.

## Verification

`pnpm test` across the workspace (the Klarna suites run under
`@payrata/provider-adapters`), plus the live-provider integration suite
`pnpm --filter @payrata/web test:integration` (`providers-vault.test.ts`), which exercises
the Klarna path against sandbox and is skipped without credentials.

## Dependencies

- `@payrata/shared` (types, `Money`, error classification) and the
  `PaymentProviderAdapter` contract plus `ProviderRegistry` from the same package (M2).
- M5's credential store and connection-test shape gate, which invoke the adapter's
  `ping()`.

## Known gaps

- Sandbox only: the adapter targets Klarna's sandbox. Production credentials and the
  platform production account are out of scope here.
- Only Klarna is implemented; Scalapay follows in M7, and the registry has no concrete
  Stripe adapter (Stripe is not a registry adapter as of the M7 working tree).
- Webhook delivery/retry infrastructure (the receiving endpoint and `webhook_events`
  ingestion path) is not added here; this milestone delivers verification and parsing.
