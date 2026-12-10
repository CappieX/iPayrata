# M4 — Authentication & Tenancy

**Status:** Complete

**Delivered:** 2026-12-09 → 2026-12-10, across two commits. The database and library
layer landed in `38fda66` ("feat(schema): two-track merchant model — Track 1 Connect,
Track 2 MoR with VAT + reserve ledger", 2026-12-09); the application layer landed in
`7b2b57d` ("applied migrations and M4", 2026-12-10).

> Evidence note. `38fda66`'s subject advertises the two-track merchant model, but the
> same commit also delivered the authentication/tenancy database layer
> (`2026121012xxxx` migrations), the `packages/security` RBAC mirror, the Supabase SSR
> session helpers and the web app's auth error module. The two-track model schema is
> bundled into that commit and is not separately assigned by the milestone mapping; it
> is recorded here as part of what `38fda66` delivered.

## What the milestone delivered

End-to-end authentication and multi-tenant authorization: Supabase Auth wired into the
Next.js app, database-side identity projection and invitation acceptance, a custom
access-token hook, the RBAC mirror in `@payrata/security`, and the application layer
(session resolution, actor-context resolution, guards, auth and invitation routes, and
the dashboard).

**Database (in `38fda66`):**

- `20261210120000_auth_user_sync.sql` — triggers on `auth.users` that project rows into
  `public.users`, with the hard-delete decision documented in the migration.
- `20261210120100_custom_access_token_hook.sql` — injects `merchant_id`,
  `merchant_role` and `merchant_ids` claims, carrying an explicit notice that the claims
  are a performance optimisation and **not** an authorisation source.
- `20261210120200_invitation_acceptance.sql` — `log_audit_event()`, an overridden
  `prevent_self_role_escalation()`, and `accept_invitation(p_token)`; invitation tokens
  are stored SHA-256 hashed.
- Two-track model: `20261210130000_merchant_tracks.sql` (`merchant_track`,
  `vat_treatment`, `stripe_onboarding_status`, `stripe_account_type`, `reserve_status`
  enums; `merchants.track`; `merchant_stripe_accounts`; the MoR columns on
  `transactions`; `merchant_reserves`; `vies_verifications`),
  `20261210130100_financial_model_integrity.sql` (track-dependent payout trigger,
  platform-admin-only track guard, reserve lifecycle trigger, VIES append-only) and
  `20261210130200_merchant_track_rls.sql`.
- pgTAP `03_merchant_tracks.test.sql` (`plan(27)`) and
  `04_merchant_track_rls.test.sql` (`plan(15)`).

**Library (in `38fda66`):**

- `packages/security/src/permissions.ts` — the RBAC mirror (`PERMISSIONS`, `ROLE_RANK`,
  `ROLE_PERMISSIONS`, `hasPermission`, `hasAtLeastRole`) with `permissions.test.ts` and
  its own `vitest.config.ts`.
- `packages/shared/src/enums.ts` — additional enums (roles, tracks).
- `apps/web/lib/supabase/{client,server,session}.ts`, `apps/web/proxy.ts`,
  `apps/web/lib/auth/errors.ts`, `apps/web/lib/env.ts`.

**Application (in `7b2b57d`):**

- Auth pages — `apps/web/app/(auth)/{login,register,forgot-password,reset-password,accept-invitation}`.
- Auth API — `apps/web/app/api/auth/{login,logout,me,merchant,signup,password/forgot}`.
- Invitations — `apps/web/app/api/invitations/[invitationId]/route.ts`,
  `apps/web/app/api/invitations/accept/route.ts`,
  `apps/web/app/api/merchants/[merchantId]/invitations/route.ts`.
- Dashboard — `apps/web/app/dashboard/{page.tsx,controls.tsx}`.
- Libraries — `apps/web/lib/auth/{context,guard,invitations,server,validation}.ts`,
  `apps/web/lib/api.ts`, `apps/web/lib/api-client.ts`.
- Tests/config — `apps/web/lib/auth/{context.test.ts,guard.test.ts}`,
  `apps/web/tests/integration/auth-tenancy.test.ts`, `apps/web/tests/integration/setup.ts`,
  `apps/web/vitest.config.ts`, `apps/web/vitest.integration.config.ts`.
- `docs/TWO_TRACK_ARCHITECTURE.md`.

## Files created / modified

- Migrations: `20261210120000_auth_user_sync.sql`, `20261210120100_custom_access_token_hook.sql`,
  `20261210120200_invitation_acceptance.sql`, `20261210130000_merchant_tracks.sql`,
  `20261210130100_financial_model_integrity.sql`, `20261210130200_merchant_track_rls.sql`.
- pgTAP: `supabase/tests/database/03_merchant_tracks.test.sql`,
  `supabase/tests/database/04_merchant_track_rls.test.sql`.
- `packages/security/src/{permissions.ts,permissions.test.ts,index.ts,vitest.config.ts}`.
- `packages/shared/src/enums.ts` (extended).
- `apps/web/lib/supabase/{client,server,session}.ts`, `apps/web/proxy.ts`,
  `apps/web/lib/env.ts`, `apps/web/lib/auth/errors.ts`.
- `apps/web/app/(auth)/**`, `apps/web/app/api/auth/**`, `apps/web/app/api/invitations/**`,
  `apps/web/app/api/merchants/[merchantId]/invitations/route.ts`,
  `apps/web/app/dashboard/**`.
- `apps/web/lib/auth/{context,guard,invitations,server,validation}.ts` and their tests.
- `apps/web/lib/api.ts`, `apps/web/lib/api-client.ts`.
- `apps/web/tests/integration/{auth-tenancy.test.ts,setup.ts}`,
  `apps/web/vitest.config.ts`, `apps/web/vitest.integration.config.ts`.
- `docs/TWO_TRACK_ARCHITECTURE.md`.
- Modified: `supabase/config.toml`, `supabase/seed.sql`, `apps/web/package.json`,
  `apps/web/app/layout.tsx`, `apps/web/app/page.tsx`.

## Key decisions (and why)

- **JWT claims are a hint, never the authority.** The custom access-token hook injects
  merchant claims for speed, but `resolveActorContext` re-reads `merchant_memberships`
  on every request — so revoking a membership removes access on the very next request
  even though the caller's JWT still names the revoked merchant. This is the property the
  M4 integration suite exists to prove.
- **Scope derives from RLS over live membership rows.** `requireActiveMerchant`,
  `requireMerchantAccess`, `requirePermission` and `requireMerchantPermission` layer on
  top of the database policies (M3) rather than re-implementing scope in the app.
- **Auth users project into `public.users` by trigger.** The sync migration owns the
  projection so the application never has to reconcile the two tables; the hard-delete
  behaviour is documented in the migration itself.
- **Invitations are hashed at rest.** Tokens are SHA-256 hashed and accepted through
  `accept_invitation(p_token)`, so a leaked table does not yield usable tokens.
- **One RBAC catalogue, two representations.** The role/permission matrix is seeded in
  the database and mirrored in `packages/security`, so the app can reason about
  permissions without a round-trip while the database remains authoritative.
- **Two-track merchant model.** Track 1 (`direct_orchestrator`) uses Stripe Connect
  Direct Charges; Track 2 (`merchant_of_record`) runs through the Payrata EU entity with
  VAT and a rolling reserve. The financial-model integrity triggers enforce the
  track-dependent payout formula and reserve lifecycle at the database.

## Tests

- Unit: `apps/web/lib/auth/context.test.ts`, `apps/web/lib/auth/guard.test.ts`;
  `packages/security/src/permissions.test.ts`.
- pgTAP (database): `03_merchant_tracks.test.sql` (`plan(27)`),
  `04_merchant_track_rls.test.sql` (`plan(15)`).
- Integration: `apps/web/tests/integration/auth-tenancy.test.ts` — runs against a live
  Supabase project (service-role fixtures created in `beforeAll`, removed in `afterAll`),
  and is skipped unless `NEXT_PUBLIC_SUPABASE_URL`/`SUPABASE_URL`,
  `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are set.

Test counts at M4 landing time: not recorded in the repository. Current counts (measured
with `pnpm test` while writing this document): `apps/web` 158 tests / 7 files, of which
the M4 suites are `guard.test.ts` (84) and `context.test.ts` (6).

## Verification

`pnpm test` for the unit suites; `pnpm --filter @payrata/web test:integration`
(`vitest.integration.config.ts`) for the live-Supabase authorization suite, which asserts
that a sign-up materialises a `public.users` row, that scope comes from RLS over live
`merchant_memberships`, and that a revoked membership loses access on the next request.
The pgTAP suites `03`/`04` are run via `scripts/test-db.sh`.

## Dependencies

- `packages/security` and `packages/shared` (M2); the M3 schema, helper functions and
  RLS policies.
- Supabase Auth (`@supabase/ssr`, `@supabase/supabase-js`) and the custom access-token
  hook configured in `supabase/config.toml`.

## Known gaps

- The live integration suite is skipped without credentials, so it is not exercised by
  a credential-free `pnpm test`.
- The two-track onboarding flow, the VIES API client, the payout engine and the CSV
  export are explicitly **not** implemented by the `20261210130000` migration, whose
  comment forwards them to "M6/M7". In the delivered sequence M6/M7 turned out to be the
  Klarna and Scalapay adapters, so those Track-2 items remain unimplemented; this is a
  discrepancy between the migration's forward-reference and the milestones as delivered.
- The Track-1 Stripe Connect integration (Direct Charges) first appears in the
  uncommitted M7 working tree (`apps/web/lib/stripe/`), not here.
