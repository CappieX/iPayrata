# M1 — Monorepo Foundation

**Status:** Complete

**Delivered:** 2026-12-09 — commit `c0afd1f` ("chore: monorepo skeleton (turbo + pnpm + strict TS + CI)")

## What the milestone delivered

The workspace skeleton every later milestone builds on: a pnpm-workspaces monorepo
orchestrated by Turborepo, a single strict TypeScript baseline, shared lint and format
configuration, and a CI pipeline that gates every push.

Concretely:

- `pnpm-workspace.yaml` declares the two workspace globs, `apps/*` and `packages/*`.
- `turbo.json` defines the task graph — `build` (depends on `^build`, emits `.next/**`
  and `dist/**`), `lint`, `typecheck` (depends on `^build`), `test` (depends on
  `^build`) and `dev` (uncached, persistent).
- `tsconfig.base.json` is the strict compiler baseline every package extends.
- `.github/workflows/ci.yml` runs the quality gate on a pinned toolchain.
- Seven placeholder packages are created so the dependency graph exists before any
  behaviour does: `config`, `database`, `payments`, `provider-adapters`, `security`,
  `shared`, `ui`. Each is a `package.json`, a one-line `src/index.ts` (`export {};`)
  and a `tsconfig.json`.

Nothing in M1 has behaviour: the packages are deliberately empty so that the graph,
the toolchain and the CI gate can be proven before the code that fills them exists.

## Files created / modified

Root:

- `package.json` — workspace root; scripts `dev`, `build`, `lint`, `typecheck`, `test`,
  `format`, `format:check`; `"packageManager": "pnpm@12.28.0"`; `"type": "module"`.
- `turbo.json` — the task graph described above.
- `pnpm-workspace.yaml` — the `apps/*` and `packages/*` globs.
- `tsconfig.base.json` — strict compiler options shared by every package.
- `.github/workflows/ci.yml` — checkout, `pnpm/action-setup` (12.28.0), Node 22,
  `pnpm install --frozen-lockfile`, then `format:check`, `lint`, `typecheck`, `test`,
  `build`.
- `.env.example`, `.gitignore`.

Packages — each `package.json` + `src/index.ts` + `tsconfig.json`:

- `packages/config`, `packages/database`, `packages/payments`,
  `packages/provider-adapters`, `packages/security`, `packages/shared`, `packages/ui`.

Evidence note: `turbo.json`, `tsconfig.base.json`, the root `package.json`,
`pnpm-workspace.yaml` and `.github/workflows/ci.yml` were all subsequently edited by
later commits (for example `38b2974`), so the copies in the tree today differ from the
M1 originals.

## Key decisions (and why)

- **Turborepo over hand-rolled pnpm scripts.** The declared task graph and outputs make
  a cold CI run a single `turbo run`, and let `build` be a prerequisite of both
  `typecheck` and `test` — so a package is never typechecked against stale `dist` output.
- **Strict TypeScript from day one.** `tsconfig.base.json` enables `strict`,
  `noUncheckedIndexedAccess`, `noImplicitOverride` and `exactOptionalPropertyTypes`.
  Turning these on at the skeleton stage avoids a later migration of an established
  codebase.
- **ESM throughout.** The root is `"type": "module"` with `module: ESNext` and
  `moduleResolution: Bundler`, matching the Next.js app and the tooling.
- **Placeholder packages up front.** Creating all seven packages at once fixes the
  dependency graph and the Turbo ordering before the code that fills them exists.
- **A single, unbypassable gate.** `pnpm install --frozen-lockfile` then
  `format:check`, `lint`, `typecheck`, `test`, `build`: any failure blocks the merge,
  and the frozen lockfile makes CI deterministic.

## Tests

No tests are authored in M1. The placeholder packages export nothing (`export {};`),
so there is no behaviour to test and the `test` task finds no test files at this
commit. This is recorded for completeness — M1 is infrastructure only.

## Verification

The milestone is verified by the CI pipeline introduced in the same commit: a clean
`pnpm install --frozen-lockfile` followed by `pnpm format:check`, `pnpm lint`,
`pnpm typecheck`, `pnpm test` and `pnpm build` at the workspace root. Test counts at
M1 landing time: not recorded in the repository (no test files existed at this commit).
Current workspace test totals, which belong to later milestones, are recorded in the
M2–M7 documents.

## Dependencies

- Internal: none. The skeleton is self-contained and the packages do not import one
  another yet.
- Toolchain (from the root `package.json`): Turborepo `^2.11.14`, TypeScript
  (`@typescript/typescript6`), ESLint `^10.16.0` with `typescript-eslint ^8.75.0`,
  Prettier `^3.10.2`, Vitest `^5.1.2`, and Node 22 in CI.

## Known gaps

- `packages/config`, `packages/database` and `packages/ui` remain placeholders — their
  `src/index.ts` is still `export {};` in the latest state read while writing this
  document.
- No application (`apps/web`) exists at this commit; the web app is introduced in
  `38b2974`.
- No README, licence file or package-publishing metadata is created.
