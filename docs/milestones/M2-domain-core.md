# M2 — Domain Core (shared, payments, provider-adapters contract)

**Status:** Complete

**Delivered:** 2026-12-09 — commit `38b2974`, whose subject is
"chore: fix prettier formatting in next-env.d.ts".

> Evidence note. The commit subject does not describe the commit's content.
> `git show --stat 38b2974` and `git log --diff-filter=A` show that this is where the
> whole domain core first appears: `packages/shared/src/{constants,enums,types,money,schemas}.ts`,
> `packages/payments/src/{errors,state-machine,invariants,error-classification,idempotency}.ts`,
> `packages/provider-adapters/src/{adapter,registry}.ts`, their unit tests, the ESLint
> and Prettier configuration, per-package `vitest.config.ts` files, `tsconfig.base.json`
> updates, and the first `apps/web` scaffold. The milestone mapping named M2 correctly
> as the domain core; only the commit message is misleading.

## What the milestone delivered

The provider-independent domain model and business rules, with no persistence and no
network I/O.

**`packages/shared`** — the vocabulary every other package speaks:

- `constants.ts` — `SUPPORTED_CURRENCIES`, `CURRENCY_EXPONENTS`,
  `DEFAULT_PROVIDER_TIMEOUT_MS` (`15_000`) and `MAX_ATTEMPTS_PER_TRANSACTION` (`3`).
- `enums.ts` — the provider, transaction, attempt, role, status and category enums
  shared with the database migrations.
- `types.ts` — `Money`, `PaymentRequest`, `ProviderPaymentResult`, `RefundRequest`,
  `RefundResult`, `NormalizedProviderError`, `ParsedWebhookEvent` and the related
  input/output types.
- `money.ts` — integer minor-unit arithmetic at the boundary (`toMinorUnits`,
  `fromMinorUnits`, `minorUnitExponent`).
- `schemas.ts` — the zod validation schemas for external input.
- `index.ts` re-exports the module surface.

**`packages/payments`** — the transaction rules:

- `state-machine.ts` — `TRANSACTION_TRANSITIONS`, `canTransition`, `assertTransition`,
  `isTerminal`.
- `invariants.ts` — `assertPositiveAmount`, `assertCaptureAllowed`,
  `assertRefundWithinCaptured`, `assertCapturableFromProviderResult`.
- `error-classification.ts` — `ERROR_CATEGORY_RETRYABILITY`, `isRetryable`,
  `isConclusiveFailure`, `canFallbackToNextProvider`.
- `idempotency.ts` — `transactionIdempotencyKey`, `attemptIdempotencyKey`,
  `refundIdempotencyKey`.
- `errors.ts` — the package's error types.

**`packages/provider-adapters`** — the contract, not yet any implementation:

- `adapter.ts` — the `PaymentProviderAdapter` interface and its input types
  (`ReferenceInput`, `CaptureInput`, `WebhookInput`).
- `registry.ts` — `ProviderRegistry`, `DuplicateProviderError`, `UnknownProviderError`
  and the shared `providerRegistry` instance. At M2 the registry is deliberately empty:
  no concrete adapter is registered yet, and `registerDefaultAdapters` does not exist.

Also introduced by this commit (scaffolding, not domain logic): `eslint.config.js`,
`.prettierrc.json`, `.prettierignore`, per-package `vitest.config.ts`, and the first
`apps/web` scaffold (`app/layout.tsx`, `app/page.tsx`, `next.config.mjs`).

## Files created / modified

- `packages/shared/src/` — `constants.ts`, `enums.ts`, `types.ts`, `money.ts`,
  `schemas.ts`, `index.ts`; tests `money.test.ts`, `schemas.test.ts`.
- `packages/payments/src/` — `errors.ts`, `state-machine.ts`, `invariants.ts`,
  `error-classification.ts`, `idempotency.ts`, `index.ts`; tests
  `state-machine.test.ts`, `invariants.test.ts`, `error-classification.test.ts`,
  `idempotency.test.ts`.
- `packages/provider-adapters/src/` — `adapter.ts`, `registry.ts`, `index.ts`; test
  `registry.test.ts`.
- Configuration — `eslint.config.js`, `.prettierrc.json`, `.prettierignore`,
  `tsconfig.base.json`, `turbo.json`, `pnpm-workspace.yaml`, per-package
  `vitest.config.ts`, and each package's `package.json`.

Evidence note on the mapping: it listed `packages/security` permissions under M2, but
`packages/security/src/permissions.ts` did **not** land in `38b2974` (that commit only
touched `packages/security/package.json`). The RBAC mirror was added later, in
`38fda66`, and is documented under M4.

## Key decisions (and why)

- **Money is integer minor units in the domain.** `money.ts` does the major↔minor
  conversion at the boundary so no monetary arithmetic ever happens on floating point.
- **Three-way error classification.** Every provider failure is reduced to retryable,
  conclusive or eligible-for-fallback (`error-classification.ts`), so orchestration can
  decide what to do without knowing the provider.
- **Deterministic idempotency keys.** `idempotency.ts` derives keys from stable inputs
  rather than random values, so a retried request reproduces the same key.
- **The registry is the only seam to providers.** The core resolves adapters through
  `ProviderRegistry` and never imports a concrete adapter, so adding a provider is a
  registration rather than a change to business logic.
- **Shared enums are the single source of truth.** `packages/shared/src/enums.ts` is
  mirrored by the database enums (M3) and consumed by the adapters (M6/M7).

## Tests

Unit tests ship with the code in the same commit:

- `packages/shared/src/money.test.ts`, `packages/shared/src/schemas.test.ts`.
- `packages/payments/src/state-machine.test.ts`, `invariants.test.ts`,
  `error-classification.test.ts`, `idempotency.test.ts`.
- `packages/provider-adapters/src/registry.test.ts`.

Test counts at M2 landing time: not recorded in the repository. Current workspace
counts (after later milestones, measured with `pnpm test` while writing this document):
`@payrata/shared` 14 tests / 2 files; `@payrata/payments` 34 tests / 5 files (the
`engine.test.ts` file is a later M7 addition); `@payrata/provider-adapters` 206 tests /
7 files (most of which are the M6/M7 adapters, not present at M2). These are current
totals, not counts at M2.

## Verification

`pnpm test` runs the Vitest suites per package from the root (each package has its own
`vitest.config.ts`); `pnpm typecheck` typechecks the workspace against
`tsconfig.base.json`. Both are wired into the CI pipeline from M1.

## Dependencies

- Internal: `packages/payments` and `packages/provider-adapters` depend on
  `@payrata/shared`; they do not depend on each other.
- `packages/security` remained an empty placeholder at M2 (its content arrives in M4).

## Known gaps

- No concrete provider adapter exists — the registry is empty at M2. Klarna is added in
  M6, Scalapay in M7.
- No persistence: the domain rules are pure and are not yet bound to the database
  schema (M3) or to the application (M4+).
- The payment orchestration engine (`packages/payments/src/engine.ts`) does not exist
  yet; it appears later in the working tree documented under M7.
