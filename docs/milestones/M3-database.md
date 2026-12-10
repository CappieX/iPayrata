# M3 — Database (multi-tenant schema, RLS and integrity)

**Status:** Complete

**Delivered:** 2026-12-09 — commit `b8440e2` ("script added")

## What the milestone delivered

The Phase-1 Postgres schema for Payrata: the tenant model, the payment-infrastructure
tables, the refund/settlement bookkeeping tables, and the security posture (row-level
security plus database-level integrity constraints) — together with the pgTAP suite
that proves them and the script that runs it.

The schema ships as seven ordered migrations under `supabase/migrations/`:

- `20261209161757_enable_extensions_and_types.sql` — pgcrypto; the enums that mirror
  `packages/shared` (`transaction_status`, `attempt_status`, `payment_provider` =
  klarna / scalapay, `merchant_role`, `environment`, `error_category`, `refund_status`,
  `currency_code`) plus Payrata-specific enums (`merchant_approval_status`,
  `membership_status`, `invitation_status`, `payment_link_status`, `webhook_event_status`,
  `reconciliation_status`, `job_status`).
- `20261209161759_identity_and_tenancy.sql` — `users`, `merchants`, the RBAC catalogue
  (`roles`, `permissions`, `role_permissions`, seeded with 5 roles and 14 permissions),
  `platform_admins`, `merchant_memberships`, `invitations`, `audit_logs`.
- `20261209161802_payment_infrastructure.sql` — `payment_providers` (catalogue seeded
  with klarna and scalapay), `payment_links`, `transactions`, `transaction_attempts`,
  `transaction_events`, `merchant_provider_configs`, `provider_credentials`,
  `webhook_events`, `refunds`, `payment_reconciliations`, `payment_link_access`.
- `20261209161803_platform_infrastructure.sql` — `notifications`,
  `notification_preferences`, `background_jobs`, `system_settings`.
- `20261209161804_helper_functions.sql` — `private.fn_current_user_id`,
  `private.fn_current_merchant_ids`, `private.fn_has_merchant_role`,
  `private.fn_current_role` and `private.is_platform_admin`.
- `20261209161806_rls_policies.sql` — RLS enabled on every table, the policies, and the
  append-only revokes.
- `20261209161808_integrity_triggers.sql` — the append-only tables, refund-sum ≤ captured,
  the transaction status-transition graph, the no-self-role-escalation guard, the
  child-merchant match, and `updated_at` maintenance.

The same commit adds `scripts/test-db.sh` (invokes `pg_prove` over the pgTAP suite),
`supabase/config.toml`, `supabase/seed.sql`, `supabase/.gitignore`,
`apps/web/AGENTS.md` and `docs/MILESTONE_M3_VERIFICATION.md`.

## Files created / modified

- `supabase/migrations/20261209161757_enable_extensions_and_types.sql`
- `supabase/migrations/20261209161759_identity_and_tenancy.sql`
- `supabase/migrations/20261209161802_payment_infrastructure.sql`
- `supabase/migrations/20261209161803_platform_infrastructure.sql`
- `supabase/migrations/20261209161804_helper_functions.sql`
- `supabase/migrations/20261209161806_rls_policies.sql`
- `supabase/migrations/20261209161808_integrity_triggers.sql`
- `supabase/tests/database/01_authorization.test.sql`
- `supabase/tests/database/02_integrity.test.sql`
- `scripts/test-db.sh`
- `supabase/config.toml`, `supabase/seed.sql`, `supabase/.gitignore`
- `docs/MILESTONE_M3_VERIFICATION.md`, `apps/web/AGENTS.md`

Evidence note on the mapping: it described M3 as "all `supabase/migrations/*`". The
repository contradicts this. M3 delivered only the seven `20261209161*` migrations and
pgTAP files `01`/`02`. Later migrations were added by later commits — `2026121012xxxx`
(auth) and `2026121013xxxx` (two-track) in `38fda66`, `20261210140000_vault_secret_rpc.sql`
in `63b7cd7`, and `20261210150000_add_stripe_provider.sql` in the M7 working tree — and
pgTAP `03`/`04` were added in `38fda66`. The `20261209161802` migration carries a comment
forward-referencing "M5 (adapter) work" for the provider catalogue.

## Key decisions (and why)

- **A `private` schema for authorization helpers.** `fn_current_merchant_ids`,
  `fn_has_merchant_role` and `is_platform_admin` live outside the API-exposed schema and
  are the only mechanism RLS policies use to decide scope, keeping the policy bodies
  small and consistent.
- **RLS is the boundary, not the application.** RLS is enabled on every table and the
  tenant policies derive scope from live `merchant_memberships` rows via the helper
  functions — so scope cannot be widened by the client.
- **Append-only where history matters.** Audit, event and ledger tables are protected by
  revokes/triggers so rows cannot be updated or deleted after the fact.
- **Integrity lives in the database.** Invariants the application must never violate —
  capture ≤ amount, refund-sum ≤ captured, a fixed status-transition graph, three
  attempts maximum, no self role-escalation, child rows matching their parent merchant —
  are enforced by constraints and triggers rather than trusted to callers.
- **Platform admins are an explicit allow-list.** `platform_admins` is a small, explicit
  table rather than a role flag, so escalation to platform scope is a deliberate insert.

## Tests

pgTAP suites run by `scripts/test-db.sh` via `pg_prove`:

- `supabase/tests/database/01_authorization.test.sql` — `plan(22)`: multi-tenant
  authorization (AC-02, AC-13), impersonation via a `pg_temp.authenticate()` helper,
  cross-merchant read/write denial, credential isolation, immediate revocation,
  no self-escalation, and the explicit platform-admin allow-list.
- `supabase/tests/database/02_integrity.test.sql` — `plan(21)`: uniqueness, positive
  amounts, the three-attempt cap, webhook dedupe, refund-sum ≤ captured, no re-capture,
  the status-transition graph, append-only enforcement, child-merchant match,
  privilege-level defences, and RLS-enabled-everywhere.

Total for M3: 43 tests across 2 files (`22 + 21`). The two later suites
(`03_merchant_tracks.test.sql`, `04_merchant_track_rls.test.sql`) belong to M4, so the
current pgTAP total is 85 tests across 4 files.

## Verification

`docs/MILESTONE_M3_VERIFICATION.md` records the run result verbatim:

```
All tests successful.
Files=2, Tests=43, 22 wallclock secs ( 0.04 usr 0.03 sys + 0.08 cusr 0.07 csys = 0.22 CPU)
Result: PASS
```

This matches the two suites' `plan(22)` + `plan(21)` = 43. `scripts/test-db.sh` requires
`SUPABASE_DB_PASSWORD`, `SUPABASE_POOLER_HOST` and `SUPABASE_PROJECT_REF`, and connects as
`postgres.<ref>` on port 5432.

## Dependencies

- The enums in `20261209161757` mirror `packages/shared/src/enums.ts` (M2); the attempt
  cap uses the same `MAX_ATTEMPTS_PER_TRANSACTION = 3` constant.
- Requires the `pgcrypto` extension (enabled in the first migration) and the `pgTAP`
  extension for the test suites.

## Known gaps

- `provider_credentials` stores credentials at M3, but their encryption via Supabase
  Vault is not implemented until M5 (`20261210140000_vault_secret_rpc.sql`).
- The two-track merchant model (Track 1 Connect / Track 2 MoR) is **not** part of M3; it
  arrives in M4's `38fda66` commit (`2026121013xxxx` migrations + pgTAP `03`/`04`).
- Database verification requires live Supabase credentials; it is a manual/CI step, not
  part of `pnpm test`.
