# M7 — Scalapay Adapter + HTTP Audit-Event Integration Test

**Status:** Complete

**Delivered:** 2026-12-10 — uncommitted working tree on branch
`FM-FSE-M7—Scalapay-adapter`.

> Evidence note. Unlike M1–M6, M7 has no commit. `git status` shows the Scalapay adapter
> and the HTTP integration test as **untracked** files on the branch
> `FM-FSE-M7—Scalapay-adapter`, and several other files as modified; there is no commit
> SHA and no author date to cite, and the repository records no merge for it. This
> document therefore describes the working-tree state rather than a committed one. The
> branch name is the only in-repository evidence naming M7.

## What the milestone delivered

The second concrete provider adapter — Scalapay — on the same contract as Klarna, plus
the HTTP-level integration test that closes the last untested seam from M5 (the
`provider.connection_tested` audit event).

- **Adapter.** `packages/provider-adapters/src/scalapay/adapter.ts` — `ScalapayAdapter`
  and `parseScalapayCredential`, with `SCALAPAY_BASE_URLS` (integration sandbox
  `https://integration.api.scalapay.com` / production `https://api.scalapay.com`) and a
  `ping()` connection test.
- **Error mapping.** `packages/provider-adapters/src/scalapay/errors.ts` — the Scalapay
  error types and classification.
- **Webhook verification.** `packages/provider-adapters/src/scalapay/webhook.ts` — HMAC
  verification and event parsing, plus the payment-status mapping.
- **Wiring.** `packages/provider-adapters/src/scalapay/index.ts`, the registry
  (`defaultScalapayAdapter` / `registerDefaultAdapters`) and the package exports, so both
  Scalapay and Klarna are registered on the shared `providerRegistry`.
- **App integration.** `apps/web/lib/providers/connection-test.ts` extended to run the
  Scalapay ping, `apps/web/app/api/providers/[id]/test/route.ts`,
  `apps/web/app/(dashboard)/settings/providers/test-connection-button.tsx`,
  `apps/web/lib/env.ts`.
- **HTTP audit-event test.** `apps/web/tests/integration/provider-connection-http.test.ts`.

## Files created / modified

Created (untracked):

- `packages/provider-adapters/src/scalapay/adapter.ts` (+ `adapter.test.ts`),
  `errors.ts` (+ `errors.test.ts`), `webhook.ts` (+ `webhook.test.ts`), `index.ts`.
- `apps/web/tests/integration/provider-connection-http.test.ts`.

Modified:

- `packages/provider-adapters/src/registry.ts`, `src/index.ts`, `src/registry.test.ts`.
- `packages/shared/src/enums.ts` (adds `'stripe'` to `PAYMENT_PROVIDERS`).
- `apps/web/lib/providers/connection-test.ts` (+ `connection-test.test.ts`),
  `apps/web/app/api/providers/[id]/test/route.ts`,
  `apps/web/app/(dashboard)/settings/providers/test-connection-button.tsx`,
  `apps/web/tests/integration/providers-vault.test.ts`, `apps/web/lib/env.ts`,
  `apps/web/package.json`, `apps/web/vitest.config.ts`, `apps/web/vitest.integration.config.ts`.
- `packages/payments/src/index.ts`, `pnpm-lock.yaml`.

Also present in the same working tree but **only loosely attributable to M7** (see Known
gaps): `apps/web/lib/stripe/{client,connect,direct-charge,index}.ts` (+ tests),
`packages/payments/src/engine.ts` (+ `engine.test.ts`), and
`supabase/migrations/20261210150000_add_stripe_provider.sql`.

## Key decisions (and why)

- **Bearer auth with a single API key.** A Scalapay credential is one API key string
  (`Authorization: Bearer <key>`, exactly one space), so a Vault credential for Scalapay
  is that single value — unlike Klarna's username/password pair.
- **Decimal-string amounts at the boundary.** Scalapay speaks decimal strings in major
  units (`{ "amount": "10.50", "currency": "EUR" }`), so `ScalapayAdapter` converts to and
  from the domain's integer minor units in both directions — the mirror image of Klarna.
- **A stable lifecycle reference.** Scalapay authorises on its own hosted page, so
  `createPayment` returns an order `token` and every later operation (capture / refund /
  void / getStatus) works on that same `token`; `providerReference` is therefore stable
  across the lifecycle.
- **Webhook signature verification.** Scalapay webhooks are verified and parsed the same
  way Klarna's are, feeding the shared `ParsedWebhookEvent` shape and the
  `webhook_events` dedupe table.
- **HTTP-level test for the audit seam.** The `provider.connection_tested` audit event is
  written regardless of the connection outcome, and the route resolves its actor through
  `next/headers`; the only faithful way to exercise it is over HTTP against a real server.
  The test builds and starts Next, logs in, calls the route, and asserts exactly one audit
  row attributed to the acting user, naming Scalapay and carrying no secret material. It
  runs locally only and is skipped whenever `CI` is set.

## Tests

- `packages/provider-adapters/src/scalapay/errors.test.ts`, `webhook.test.ts`,
  `adapter.test.ts` (new), and `registry.test.ts` (extended to cover Scalapay).
- `apps/web/lib/providers/connection-test.test.ts` (extended).
- `apps/web/tests/integration/provider-connection-http.test.ts` (new; HTTP, local-only,
  skipped under `CI` and without Supabase credentials).

Current counts (measured with `pnpm test` while writing this document): Scalapay
`errors.test.ts` 32 tests, `webhook.test.ts` 24 tests, `adapter.test.ts` 39 tests,
`registry.test.ts` 12 tests. Workspace totals: `@payrata/provider-adapters` 206 tests /
7 files; `@payrata/payments` 34 tests / 5 files; `@payrata/shared` 14 tests / 2 files;
`@payrata/web` 158 tests / 7 files — 412 tests across the workspace. (Counts at M7 landing
time are the working-tree counts; the HTTP suite is excluded from `pnpm test` under CI.)

## Verification

`pnpm test` for the unit suites across the workspace. For the HTTP audit-event seam,
`pnpm --filter @payrata/web test:integration` (or invoking
`provider-connection-http.test.ts` via `vitest.integration.config.ts`) builds and starts
the app, creates an isolated fixture (user, merchant, active membership, provider config,
a placeholder Scalapay credential stored in Vault), logs in, calls
`POST /api/providers/:id/test`, and asserts the verdict plus exactly one
`provider.connection_tested` audit row. `PROVIDER_HTTP_PORT` moves the server off 3123 and
`PROVIDER_HTTP_SKIP_BUILD=1` reuses an existing `.next` build. Because the audit row is
written regardless of outcome, the assertion is stable even if Scalapay's sandbox is
briefly unreachable.

## Dependencies

- `@payrata/shared` and the `PaymentProviderAdapter` contract plus `ProviderRegistry` (M2).
- M5's credential store and connection-test shape gate; M6 established the registry
  wiring pattern the Scalapay adapter follows.

## Known gaps

- The milestone is **uncommitted**: it exists only as working-tree changes, so it can be
  lost and is not yet subject to CI.
- The HTTP integration test does not run under CI (a long-lived server process is
  considered flaky on a shared runner); the seam is covered indirectly by
  `apps/web/lib/providers/connection-test.test.ts` in CI.
- `apps/web/lib/stripe/**` (Track 1 Connect / Direct Charges), `packages/payments/src/engine.ts`
  and the `20261210150000_add_stripe_provider.sql` migration appear in the same working
  tree but are not part of the Scalapay deliverable. The milestone mapping assigns no
  milestone to Track-1 Stripe Connect, so these are recorded as orthogonal work-in-progress
  bundled with the M7 branch rather than as M7 deliverables.
- Stripe is listed in `PAYMENT_PROVIDERS` but is deliberately not a registry adapter, so
  the connection test reports it as `unsupported_provider`.
