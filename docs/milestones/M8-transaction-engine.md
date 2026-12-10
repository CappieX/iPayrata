# M8 — Transaction Engine + Stripe Connect (Track 1)

**Status:** Complete

**Delivered:** 2026-12-11 — uncommitted working tree on branch
`FM-FSE-M7—Scalapay-adapter`.

> Evidence note. Like M7, M8 has no commit. `git status` shows the Track 1 files and
> both new migrations as **untracked** on the branch `FM-FSE-M7—Scalapay-adapter`. There
> is no commit SHA and no author date to cite, so this document describes the
> working-tree state rather than a committed one.

## What the milestone delivered

The transaction engine and the first end-to-end Track 1 write path: a Track 1
(`direct_orchestrator`) merchant charges its own customers as a Stripe Connect **Direct
Charge** on its own connected account, and every state change is written to the
append-only ledger.

- **Engine.** `packages/payments/src/engine.ts` — `runPayment` drives
  `initiated → routing → provider_processing → authorized → captured`, writes each
  transition to `transaction_events`, records one `transaction_attempts` row per provider
  call, enforces idempotency on `(merchant_id, idempotency_key)` and
  `transaction_id + attempt_number`, and routes unknown/timeout outcomes to
  `pending_reconciliation`. It never marks a transaction `captured` without a confirmed
  provider authorization.
- **Store port.** `packages/payments/src/engine.ts` declares the five-method
  `TransactionStore` port (`findByIdempotencyKey`, `createTransaction`,
  `recordTransition`, `createAttempt`, `updateAttempt`); the engine itself stays free of
  PostgREST. `apps/web/lib/payments/store.ts` implements it against Supabase.
- **Atomic transition primitive.** `supabase/migrations/20261210160000_record_transition_rpc.sql`
  — the `record_transaction_transition` routine, which moves the transaction and appends
  its event in one transaction under a row lock.
- **Stripe Connect.** `apps/web/lib/stripe/` — `createConnectedAccount`,
  `createAccountLink`, `getAccountStatus` (`connect.ts`), the Direct Charge rail
  `createDirectCharge` / `directChargeTransactionStatus` (`direct-charge.ts`), the lazy
  client and mode derivation (`client.ts`), stored in `merchant_stripe_accounts`.
- **Provider enum.** `supabase/migrations/20261210150000_add_stripe_provider.sql` adds
  `'stripe'` to `public.payment_provider`, mirrored into `PAYMENT_PROVIDERS` in
  `packages/shared/src/enums.ts`.
- **First Track 1 route.** `POST /api/checkout/track1` —
  `apps/web/app/api/checkout/track1/route.ts` + `apps/web/lib/checkout/{validation,track1}.ts`.

## Files created / modified

Created (untracked):

- `packages/payments/src/engine.ts` (+ `engine.test.ts`).
- `apps/web/lib/payments/store.ts` (+ `store.test.ts`).
- `apps/web/lib/stripe/client.ts` (+ `client.test.ts`), `connect.ts` (+ `connect.test.ts`),
  `direct-charge.ts` (+ `direct-charge.test.ts`), `index.ts`.
- `apps/web/lib/checkout/validation.ts` (+ `validation.test.ts`), `track1.ts`
  (+ `track1.test.ts`).
- `apps/web/app/api/checkout/track1/route.ts`.
- `apps/web/tests/integration/track1-checkout.test.ts`.
- `supabase/migrations/20261210150000_add_stripe_provider.sql`,
  `supabase/migrations/20261210160000_record_transition_rpc.sql`.

Modified:

- `packages/shared/src/enums.ts` (adds `'stripe'` to `PAYMENT_PROVIDERS`).
- `packages/payments/src/index.ts` (exports the engine surface).

## Key decisions (and why)

- **A persistence port, not a Supabase client in the engine.** `packages/payments` is a
  platform library; keeping PostgREST out of it means the state machine can be tested
  against an in-memory store and reused by a future worker. `apps/web` supplies the
  Supabase implementation of the port.
- **One RPC for a transition.** The engine's contract is that a status change and its
  append-only `transaction_events` row are written _together_, so a transition can never
  be observed without its event. PostgREST cannot put two statements in one transaction,
  so `record_transaction_transition` does it — `SECURITY INVOKER`, `for update` on the
  transaction row so concurrent transitions serialise, and the M3 status trigger still
  fires so an illegal transition is refused by the database.
- **`captured` only on affirmative provider confirmation.** The state machine has no
  `provider_processing → captured` edge, so a succeeded Direct Charge is walked through
  `authorized` then `captured`, and the capture is recorded only because Stripe
  _confirmed_ it (`assertCapturableFromProviderResult('captured')`). A bare status write
  can never produce a capture.
- **The route drives the Stripe rail directly, not `runPayment`.** `runPayment` calls a
  registered provider adapter, and `stripe` is deliberately not a registry adapter: it is
  the platform's own Connect rail, driven with the platform key
  (`docs/TWO_TRACK_ARCHITECTURE.md` §2). The Track 1 service drives the same state machine
  and ledger directly, through `lib/stripe/direct-charge.ts`.
- **`'stripe'` in the enum, but not in the catalog.** The migration adds the enum label but
  does _not_ insert a `public.payment_providers` row: that catalog lists providers a
  merchant configures with its own credentials (klarna, scalapay), and it has a FK from
  `merchant_provider_configs`, so keeping Stripe out of it prevents a merchant config from
  being pointed at Stripe by mistake. `transactions`/`transaction_attempts` have no such
  FK, so recording a `provider = 'stripe'` row needs only the enum label.
- **`application_fee_amount` is caller-supplied.** `application_fee_minor` comes in on the
  request; only its type and sign are checked at the boundary, and `0 ≤ fee ≤ amount` is
  enforced by `createDirectCharge`'s `FinancialInvariantError`. Pricing lives with the
  caller until M9 introduces a `merchant_pricing` table.
- **`reference` required, `idempotency_key` optional.** Every ledger row carries the
  merchant's own order reference, so a transaction can be tied back to a real order and the
  dashboard / CSV export can match it. An `idempotency_key`, when supplied, is forwarded to
  Stripe as `Idempotency-Key` and stored on the transaction; when omitted the route
  generates one per call — so a retry _without_ a key is not de-duplicated.
- **EUR and USD only on the Track 1 rail.** `track1CheckoutSchema` restricts `currency` to
  `['EUR', 'USD']` even though the platform-wide `SUPPORTED_CURRENCIES` is wider.
- **The connected account id is never returned.** The response carries only the
  PaymentIntent client secret the browser needs to confirm; authorization happens inside
  the service (`requireMerchantPermission` + a `direct_orchestrator` track check) and again
  in RLS, so a lower-privileged member is refused before any row is read or written.
- **Test mode until the platform account is confirmed.** `lib/stripe/client.ts` derives the
  mode from the key prefix, and the environment from the mode (`sk_live_` → `production`,
  otherwise `sandbox`). Until Marco confirms the platform Stripe account only a test key
  exists, and `connect.test.ts` / `client.test.ts` pin that derivation so a misconfigured
  environment cannot silently look live.

## Tests

Created:

- `packages/payments/src/engine.test.ts` — the state machine, idempotency, attempt
  bookkeeping and the `captured`-only-after-confirmation rule against an in-memory store.
- `apps/web/lib/payments/store.test.ts` (12) — the Supabase store against a fake PostgREST
  with an emulated `rpc()`, including that `recordTransition` goes through the RPC (not a
  bare `UPDATE`) and that `updateAttempt` patches only supplied fields.
- `apps/web/lib/stripe/connect.test.ts` (8), `direct-charge.test.ts` (9), `client.test.ts`
  (4) — Connect onboarding, the Direct Charge request shape and `FinancialInvariantError`,
  and mode derivation.
- `apps/web/lib/checkout/validation.test.ts` (10) — the Zod boundary (amount bounds,
  EUR/USD only, reference 1–140, idempotency key 8–128).
- `apps/web/lib/checkout/track1.test.ts` (15) — the service against a fake PostgREST +
  mocked Stripe SDK: the full transition sequence, `requires_capture → authorized`,
  `requires_confirmation` staying `provider_processing`, `canceled → cancelled`, idempotent
  replay, per-call UUID when no key, conflict/forbidden/not-found paths, provider rejection
  → `failed`, and `FinancialInvariantError → validation_error`.
- `apps/web/tests/integration/track1-checkout.test.ts` (5, live Supabase) — the ledger read
  back with the service-role client: the full event sequence and `(previous → new)` link
  chain, the attempt's `provider_reference`, `captured_amount_minor`, that
  `requires_confirmation` never reaches `captured`, idempotency, a conclusive failure, and
  RLS hiding another merchant's rows.

Current counts (measured while writing this document): `@payrata/web` **197 unit tests
across 10 files** (store 12, validation 10, track1 15 new; plus connect 8, credentials 20,
guard 84, connection-test 29, direct-charge 9, context 6, client 4);
`pnpm --filter @payrata/web test:integration` → **39 passed, 3 skipped** across
`providers-vault.test.ts` (21), `track1-checkout.test.ts` (5 new) and
`auth-tenancy.test.ts` (15). CI runs the unit suites only.

## Verification

- `pnpm --filter @payrata/web typecheck` — exit 0.
- `pnpm --filter @payrata/web test` → 197 passed.
- `pnpm --filter @payrata/web test:integration` → 39 passed, 3 skipped (live Supabase; the
  Stripe SDK is faked, so no network call to Stripe is made).
- `supabase db push --remote --yes` applied both migrations
  (`20261210150000_add_stripe_provider.sql`, `20261210160000_record_transition_rpc.sql`) —
  `supabase migration list --remote` confirmed them applied. The Management API SQL endpoint
  was **not** used.
- `prettier --write .`, then the CI chain (`format:check`, `lint`, `typecheck`, `test`,
  `build`) kept green.

## Dependencies

- `@payrata/shared` enums and the `TransactionStore`/engine contract (M2, M3).
- `public.transactions` / `transaction_attempts` / `transaction_events` and the M3
  status-transition trigger (M3).
- `merchant_stripe_accounts` and its RLS (20261210130000 / 20261210130200).
- The RBAC guards (`requireMerchantPermission`) and the API boundary (`route`,
  `readJsonBody`, `parseWith`) from M4.

## Known gaps

- **Uncommitted.** Like M7, M8 exists only as working-tree changes on
  `FM-FSE-M7—Scalapay-adapter`, so it can be lost and is not yet a committed unit.
- **`runPayment` is not yet wired to a route.** The engine is exercised by its unit tests
  but no Route Handler calls it: the Track 1 route drives the Stripe rail directly. The
  engine becomes load-bearing when M9 adds the waterfall fallback.
- **Pricing lives in the caller.** `application_fee_minor` is supplied per request until M9
  adds a `merchant_pricing` table.
- **`providerRegistry.get('stripe')` is undefined.** `PAYMENT_PROVIDERS` now lists
  `'stripe'`, but there is no Stripe registry adapter — the Track 1 route calls the Direct
  Charge code directly. The connection test reports Stripe as `unsupported_provider`.
- **Retries without an idempotency key are not de-duplicated.** A caller must supply a key
  for safe retry; when omitted the server generates a fresh one per call.
- **The PaymentIntent client secret is not persisted.** An idempotent replay returns
  `clientSecret: null`, because the value is not stored (it is only needed at confirmation
  time, which the caller performs on the first response).
- **Stripe Connect is in test mode.** Until Marco confirms the platform Stripe account,
  only a test key exists; the environment is derived from the key prefix.
- **No webhook processing (M10) and no capture endpoint (M9).** `captured_amount_minor` is
  set when the new status is `captured`; capture via a provider webhook is M10.
- **Both migrations must be applied with `supabase db push --remote` only** — never the
  Management API SQL endpoint.
