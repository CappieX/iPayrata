# M9 — Waterfall Fallback + Capture Endpoint + Merchant Pricing

**Status:** Complete (integration suite pending two migrations being pushed)

**Delivered:** 2026-12-11 — uncommitted working tree on branch
`FM-FSE-M7—Scalapay-adapter`.

> Evidence note. Like M7 and M8, M9 has no commit. `git status` shows the M9 files
> as **untracked** or **modified** on the branch `FM-FSE-M7—Scalapay-adapter`.
> There is no commit SHA to cite, so this document describes the working-tree
> state rather than a committed one.

## What the milestone delivered

Three connected pieces:

1. **The BNPL waterfall rail.** `POST /api/checkout/bnpl` runs a
   `direct_orchestrator` merchant's BNPL checkout through Klarna or Scalapay, with
   a fallback to the other provider **only** when that provider is enabled and has
   a stored credential. It is the first route that drives
   `runPayment` (packages/payments/src/engine.ts), so the engine's waterfall
   decision table becomes load-bearing.
2. **The capture endpoint.** `POST /api/payments/:id/capture` settles an
   `authorized` transaction through the provider's `capture`, recording
   `authorized → captured` **only** on a confirmed provider capture.
3. **`public.merchant_pricing`.** A per-merchant, per-provider fee table so the
   Track 1 checkout's application fee is a server-side lookup instead of a value
   trusted from the request body.

## Files created / modified

Created (untracked):

- `packages/payments/src/engine.ts` (+ `engine.test.ts`) — the waterfall itself
  (chain resolution, attempt numbering, the fallback transition).
- `apps/web/lib/checkout/bnpl.ts` (+ `bnpl.test.ts`) — the BNPL service.
- `apps/web/app/api/checkout/bnpl/route.ts` — the route.
- `apps/web/lib/payments/capture.ts` (+ `capture.test.ts`) — the capture service.
- `apps/web/app/api/payments/[id]/capture/route.ts` — the route.
- `apps/web/lib/pricing/pricing.ts` (+ `pricing.test.ts`) — fee lookup.
- `apps/web/lib/providers/checkout-credential.ts` — the checkout credential read.
- `apps/web/lib/providers/adapter-factory.ts` — credential → adapter.
- `apps/web/tests/integration/bnpl-checkout.test.ts` — the live-Supabase suite.
- `supabase/migrations/20261210170000_merchant_pricing.sql`.
- `supabase/migrations/20261210180000_vault_read_for_checkout.sql`.

Modified:

- `packages/payments/src/engine.ts` / `engine.test.ts` (+491 / +252 lines) — the
  M9 waterfall and its tests.
- `apps/web/lib/checkout/validation.ts` — adds `bnplCheckoutSchema`; makes Track 1
  `application_fee_minor` optional.
- `apps/web/lib/checkout/track1.ts` — resolves the fee through
  `resolveApplicationFee` before creating the Direct Charge.
- `apps/web/lib/checkout/validation.test.ts` — BNPL schema coverage.

## Waterfall decision table

The chain is `[body.provider, the other of klarna/scalapay]`, but the second entry
is included **only if** it is enabled in `merchant_provider_configs` **and** has a
Vault credential (see `resolveCheckoutCredential`). A provider that is enabled but
has no credential is not routable and is dropped, so there is no fallback.

| Provider A outcome                                                     | Action                                                   |
| ---------------------------------------------------------------------- | -------------------------------------------------------- |
| soft error (`canFallbackToNextProvider`: conclusive **and** retryable) | Retry with Provider B (if configured). Record attempt 2. |
| hard error (conclusive, not retryable)                                 | No retry. Transition to `failed`.                        |
| unknown (timeout, network)                                             | Transition to `pending_reconciliation`. **Never retry.** |

**Critical invariant:** if Provider A's outcome is **unknown**, Provider B is never
called. A timeout does not mean the payment failed — the request may already have
been applied at the provider — so retrying risks a double charge. The engine
enforces this through `canFallbackToNextProvider`, which requires a _conclusive_
failure (`error.category !== 'unknown'`); the BNPL service never overrides it.
Fallback is also gated on the transaction still being in `provider_processing`, so
a failure after an authorization (the capture step) can never start a second
charge.

Bookkeeping: every provider call records a `transaction_attempts` row
(`attempt_number` 1 = A, 2 = B); every status change — including the
`provider_processing → provider_processing` provider switch when falling back —
records a `transaction_events` row.

## Capture endpoint behaviour

- Loads the transaction by id through the caller's own RLS-scoped client; a
  transaction belonging to another merchant is indistinguishable from a missing
  one (`not_found`).
- Re-derives authorization from the caller's live membership:
  `requireMerchantPermission(context, merchant_id, 'transaction:update')`.
- Requires the transaction to be **`authorized`**. The M9 spec calls this state
  `requires_capture` (Stripe's name); Payrata has no such status —
  `lib/stripe/direct-charge.ts` maps Stripe's `requires_capture` onto `authorized`,
  and `assertCaptureAllowed` requires exactly `authorized`.
- Calls the provider adapter's `capture({ providerReference, amount })` with the
  provider reference stored on the transaction's current attempt.
- **Moves to `captured` only when the provider confirms a capture**
  (`assertCapturableFromProviderResult`). A provider decline, or a response that
  does not confirm, leaves the transaction `authorized`; the failure is written to
  the attempt row and to the append-only log as a same-status
  (`authorized → authorized`) event, so the transaction stays capturable.
- Returns `{ transaction_id, status }`.

## Merchant pricing table

Schema (`20261210170000_merchant_pricing.sql`): one row per `(merchant_id, provider)`
with `fee_bps` (0–10000) and `fee_fixed_minor` (≥ 0), an `updated_at` trigger, and
RLS — any active member may **read**; owner/admin may **write**. Every merchant is
seeded with a default row for `klarna`, `scalapay` and `stripe` (150 bps = 1.5%, 0
fixed), both by a backfill and by an `after insert on merchants` trigger.

Fee for an amount, in integer minor units:

```
fee = round(amount_minor * fee_bps / 10000) + fee_fixed_minor
```

`apps/web/lib/pricing/pricing.ts` implements the lookup. The Track 1 checkout now
resolves `application_fee_minor` through `resolveApplicationFee`: the request-body
value **wins when supplied** (kept as an optional override for tests and one-off
cases), otherwise the `merchant_pricing` row is read for `(merchant, 'stripe')`. A
missing row with no override is a `conflict` (a server-side configuration problem,
not a bad request).

## Permission naming

The M9 spec names `payment:create` and `payment:capture`. Those permissions do not
exist in the catalogue, and M9 **adds no new permissions**. The implementation maps
onto the existing capability model:

| M9 spec           | Implementation       | Held by                |
| ----------------- | -------------------- | ---------------------- |
| `payment:create`  | `transaction:create` | owner, admin, operator |
| `payment:capture` | `transaction:update` | owner, admin, operator |

(`packages/security/src/permissions.ts` is the source of truth for capability
naming; the database seed is the source of truth for tenant scoping.)

## Credential read in the BNPL checkout (and why)

To call Klarna or Scalapay the checkout needs the merchant's credential in
plaintext, and the actor driving a checkout holds `transaction:create` —
owner/admin **or** operator. Neither existing path fits:

- `getCredential` (lib/providers) requires `credentials:read`, which only
  owner/admin hold — an operator could not run a checkout.
- A service-role client would bypass RLS, which is exactly the property M5
  established that credential access must not forfeit.

The narrow middle path is `public.vault_read_provider_credential`
(`20261210180000_vault_read_for_checkout.sql`): a `SECURITY DEFINER` function that
re-derives the caller's authorization from `merchant_memberships` at call time
(owner/admin/**operator** or platform admin), then reads the named merchant's
credential from Vault. It is granted to `authenticated` only — deliberately **not**
to `service_role`. `resolveCheckoutCredential` calls it with the caller's **own**
client, never a service-role one.

The environment is not in either request body; it comes from the merchant's
highest-priority enabled `merchant_provider_configs` row (readable by any active
member under RLS). The plaintext is used to build an adapter and discarded; it is
never logged or serialised into a response, which the integration suite asserts
against the result body.

## Tests

Unit (`packages/payments` + `apps/web`, `pnpm test`):

- `packages/payments/src/engine.test.ts` (20) — includes `describe('transaction
engine waterfall (M9)')`: soft → retry B with attempt 2; hard → no retry;
  timeout → reconciliation with Provider B **never** called; unknown → Provider B
  never called; no fallback after authorize (double-charge guard); both fail →
  failed; no fallback configured; the primary is never tried twice.
- `apps/web/lib/checkout/bnpl.test.ts` (12) — the service wiring: chain resolution
  (enabled config **and** credential), soft/hard/unknown paths with two mocked
  adapters, attempt rows, the credential never appearing in the result, idempotent
  replay, and the track/permission/ownership guards.
- `apps/web/lib/payments/capture.test.ts` (9) — confirmed capture, provider
  decline, non-confirming response, and the guards (wrong state → `conflict`,
  invisible row → `not_found`, missing membership → `merchant_access_denied`,
  viewer → `forbidden`, missing reference/credential → `conflict`).
- `apps/web/lib/checkout/validation.test.ts` (21) — now covers
  `bnplCheckoutSchema` (provider required and restricted to klarna/scalapay,
  amount bounds, EUR/USD, reference/idempotency bounds) and the Track 1 fee being
  optional.
- `apps/web/lib/pricing/pricing.test.ts` (9) — `calculateFeeMinor` (bps + flat,
  rounding, zero case), `loadMerchantPricing` (null / row mapping / bigint as
  string), and `resolveApplicationFee` (override short-circuits without touching
  the table; lookup path; `conflict` when nothing is configured).

Counts: `@payrata/web` **238 unit tests across 13 files**; `@payrata/payments`
**42** (incl. `engine.test.ts` 20); `@payrata/security` 107; `@payrata/shared` 14;
`@payrata/provider-adapters` 206 — **607 unit tests** in total. CI runs the unit
suites only.

Integration (`apps/web/tests/integration/bnpl-checkout.test.ts`, live Supabase, 4
tests): creates a `direct_orchestrator` merchant with Klarna and Scalapay enabled
and credentialed in Vault, then

- forces Provider A soft failure → asserts Provider B is called, **two**
  `transaction_attempts` rows (1 klarna/failed/`provider_outage`, 2
  scalapay/captured), the event sequence
  `initiated, routing, provider_processing, provider_processing, authorized,
captured`, and a `captured` transaction;
- forces Provider A's outcome to be unknown → asserts Provider B is **not** called,
  one attempt, state `pending_reconciliation`;
- asserts the decrypted credential never appears in the result body;
- asserts RLS hides another merchant's transactions and events.

## Verification

- `pnpm exec prettier --write .` then `prettier --check .` — clean.
- `pnpm lint` — 8 packages, exit 0.
- `pnpm typecheck` — 8 packages, exit 0.
- `pnpm test` — green (607 unit tests).
- `pnpm --filter @payrata/web build` — exit 0; the new routes `/api/checkout/bnpl`
  and `/api/payments/[id]/capture` are built.
- `pnpm --filter @payrata/web test:integration` → **39 passed, 3 skipped, 4
  failed**. The four failures are the new M9 BNPL tests and all share one cause:
  `public.vault_read_provider_credential` is not yet deployed on the remote
  project (`Could not find the function ... in the schema cache`). Fixture
  creation, provider-config writes and Vault credential storage all succeed; only
  the credential-read RPC is missing.

## Applying the two migrations

Both new migrations must be applied **only** with the Supabase CLI, never the
Management API SQL endpoint:

```
supabase db push --remote
```

- `supabase/migrations/20261210170000_merchant_pricing.sql` — the pricing table,
  its RLS, the seed function/trigger and the backfill.
- `supabase/migrations/20261210180000_vault_read_for_checkout.sql` — the
  `vault_read_provider_credential` RPC.

Once pushed, `pnpm --filter @payrata/web test:integration` is expected to be green
(43 passed, 3 skipped). The integration suite could not be run green before the
push because only the operator of the Supabase project may apply migrations.

## Known gaps

- **Uncommitted.** M9 exists only as working-tree changes on
  `FM-FSE-M7—Scalapay-adapter`; it can be lost and is not yet a committed unit.
- **Integration suite blocked until the two migrations are pushed** (see above).
- **The adapter `authorize` step needs a customer token.** Klarna's `authorize`
  requires a customer authorization token and Scalapay's an `orderToken`; the
  engine's `createPayment → authorize → capture` flow does not thread one through,
  so against the **real** adapters a BNPL checkout fails at `authorize`. The
  waterfall and its ledger trail are proven with adapter doubles; a redirect/
  token-exchange step is a later milestone.
- **No fallback after `authorized`.** By design: a failure past the authorization
  (the capture step) holds the transaction for reconciliation rather than routing
  to a second provider, to avoid a double charge.
- **`returnUrl` is empty on the BNPL rail.** Klarna/Scalapay return the customer
  to their own flow, not to a Payrata URL, so the engine is called with
  `returnUrl: ''`.
- **No webhook processing (M10).** Reconciliation of `pending_reconciliation`
  transactions and capture-by-webhook are M10; M9 only records the state.
- **No dashboard (M12).** The pricing table and the capture endpoint have no UI.
