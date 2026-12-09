-- Migration: merchant_track_rls
-- Purpose:  Row Level Security for the tables introduced by the merchant_tracks
--           migration, following exactly the same tenant-isolation model as the
--           rest of the schema:
--
--   * tenant scope    -> `merchant_id in (select private.fn_current_merchant_ids())`
--                        (resolved from merchant_memberships at query time, only
--                        active memberships, never from a JWT claim)
--   * platform admin  -> private.is_platform_admin() (explicit allow-list)
--   * sensitive write -> private.fn_has_merchant_role(merchant_id, roles[])
--
-- Privileges are granted/revoked explicitly (and revoked from anon) so the
-- behaviour does not rely on Supabase's auto-expose default for new tables.

-- ---------------------------------------------------------------------------
-- Enable RLS
-- ---------------------------------------------------------------------------
alter table public.merchant_stripe_accounts enable row level security;
alter table public.merchant_reserves        enable row level security;
alter table public.vies_verifications       enable row level security;

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on public.merchant_stripe_accounts to authenticated;
grant select, insert, update, delete on public.merchant_reserves        to authenticated;
grant select, insert, update, delete on public.vies_verifications       to authenticated;

grant all on public.merchant_stripe_accounts to service_role;
grant all on public.merchant_reserves        to service_role;
grant all on public.vies_verifications       to service_role;

revoke all on public.merchant_stripe_accounts from anon;
revoke all on public.merchant_reserves        from anon;
revoke all on public.vies_verifications       from anon;

-- The rolling reserve is a ledger maintained by the payout engine (service
-- role, which bypasses RLS). Tenant members may only read it.
revoke insert, update, delete on public.merchant_reserves from authenticated;

-- The VIES consultation log is append-only: members may read and append only.
-- (Belt and braces alongside the append-only trigger in
-- financial_model_integrity.)
revoke update, delete on public.vies_verifications from authenticated;

-- ===========================================================================
-- merchant_stripe_accounts  (Track 1 connected-account linkage)
-- ===========================================================================
-- The Stripe account id ties a merchant to a money-movement account, so both
-- reading and writing are restricted to owner/admin, mirroring
-- provider_credentials.
create policy merchant_stripe_accounts_select on public.merchant_stripe_accounts
  for select to authenticated
  using (
    private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[])
    or private.is_platform_admin()
  );

create policy merchant_stripe_accounts_write on public.merchant_stripe_accounts
  for all to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]));

-- ===========================================================================
-- merchant_reserves  (read-only ledger to tenant members)
-- ===========================================================================
create policy merchant_reserves_select on public.merchant_reserves
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

-- No INSERT/UPDATE/DELETE policy: the ledger is written by the payout engine
-- through the service role.

-- ===========================================================================
-- vies_verifications  (append-only compliance log)
-- ===========================================================================
create policy vies_verifications_select on public.vies_verifications
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

create policy vies_verifications_insert on public.vies_verifications
  for insert to authenticated
  with check (merchant_id in (select private.fn_current_merchant_ids()));
