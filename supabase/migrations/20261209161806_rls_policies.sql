-- Migration: rls_policies
-- Purpose:  Enable Row Level Security on every table and define the access model.
--
-- Model
--   * Tenant tables are scoped with `merchant_id in (select private.fn_current_merchant_ids())`.
--     That helper resolves the caller's merchants from merchant_memberships and only
--     counts memberships with status = 'active'. It never reads a merchant id claim.
--   * Sensitive writes are additionally role-gated with private.fn_has_merchant_role(...).
--   * Platform administrators get access only through private.is_platform_admin(),
--     which reads an explicit allow-list table - never user_metadata.
--   * Read/write privileges are granted explicitly (and revoked from anon) so the
--     behaviour does not depend on Supabase's auto-expose default.

-- ---------------------------------------------------------------------------
-- Enable RLS everywhere
-- ---------------------------------------------------------------------------
alter table public.users                    enable row level security;
alter table public.merchants                enable row level security;
alter table public.roles                    enable row level security;
alter table public.permissions              enable row level security;
alter table public.role_permissions         enable row level security;
alter table public.platform_admins          enable row level security;
alter table public.merchant_memberships     enable row level security;
alter table public.invitations              enable row level security;
alter table public.audit_logs               enable row level security;
alter table public.payment_providers        enable row level security;
alter table public.payment_links            enable row level security;
alter table public.transactions             enable row level security;
alter table public.transaction_attempts     enable row level security;
alter table public.transaction_events       enable row level security;
alter table public.merchant_provider_configs enable row level security;
alter table public.provider_credentials     enable row level security;
alter table public.webhook_events           enable row level security;
alter table public.refunds                  enable row level security;
alter table public.payment_reconciliations  enable row level security;
alter table public.payment_link_access      enable row level security;
alter table public.notifications            enable row level security;
alter table public.notification_preferences enable row level security;
alter table public.background_jobs          enable row level security;
alter table public.system_settings          enable row level security;

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------
grant usage on schema public to authenticated, service_role;

grant select, insert, update, delete on all tables in schema public to authenticated;
grant all on all tables in schema public to service_role;

-- The Data API's anonymous role must never reach tenant data.
revoke all on all tables in schema public from anon;

-- Append-only tables: authenticated may read and append, never mutate or delete.
-- (Belt and braces alongside the append-only trigger in integrity_triggers.)
revoke update, delete on public.transaction_events from authenticated;
revoke update, delete on public.audit_logs         from authenticated;

-- ===========================================================================
-- users
-- ===========================================================================
create policy users_select on public.users
  for select to authenticated
  using (
    id = (select auth.uid())
    or private.is_platform_admin()
    or exists (
      select 1
      from public.merchant_memberships m
      where m.user_id = public.users.id
        and m.status = 'active'
        and m.merchant_id in (select private.fn_current_merchant_ids())
    )
  );

create policy users_insert_self on public.users
  for insert to authenticated
  with check (id = (select auth.uid()));

create policy users_update_self on public.users
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- ===========================================================================
-- merchants
-- ===========================================================================
create policy merchants_select on public.merchants
  for select to authenticated
  using (
    id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

-- Phase 1 onboarding is administrator-created.
create policy merchants_insert_platform on public.merchants
  for insert to authenticated
  with check (private.is_platform_admin());

create policy merchants_update_admin on public.merchants
  for update to authenticated
  using (private.fn_has_merchant_role(id, array['owner','admin']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(id, array['owner','admin']::public.merchant_role[]));

-- ===========================================================================
-- roles / permissions / role_permissions  (system catalog: read-only to users)
-- ===========================================================================
create policy roles_select on public.roles
  for select to authenticated using (true);

create policy permissions_select on public.permissions
  for select to authenticated using (true);

create policy role_permissions_select on public.role_permissions
  for select to authenticated using (true);

-- ===========================================================================
-- platform_admins
-- ===========================================================================
create policy platform_admins_select on public.platform_admins
  for select to authenticated
  using (user_id = (select auth.uid()) or private.is_platform_admin());

create policy platform_admins_write on public.platform_admins
  for all to authenticated
  using (private.is_platform_admin())
  with check (private.is_platform_admin());

-- ===========================================================================
-- merchant_memberships
-- ===========================================================================
create policy merchant_memberships_select on public.merchant_memberships
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

create policy merchant_memberships_insert on public.merchant_memberships
  for insert to authenticated
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]));

create policy merchant_memberships_update on public.merchant_memberships
  for update to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]));

create policy merchant_memberships_delete on public.merchant_memberships
  for delete to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner']::public.merchant_role[]));

-- ===========================================================================
-- invitations
-- ===========================================================================
create policy invitations_select on public.invitations
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

create policy invitations_manage on public.invitations
  for all to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]));

-- ===========================================================================
-- audit_logs  (read-only to users; append-only overall)
-- ===========================================================================
create policy audit_logs_select on public.audit_logs
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

-- ===========================================================================
-- payment_providers  (global catalog)
-- ===========================================================================
create policy payment_providers_select on public.payment_providers
  for select to authenticated using (true);

create policy payment_providers_write on public.payment_providers
  for all to authenticated
  using (private.is_platform_admin())
  with check (private.is_platform_admin());

-- ===========================================================================
-- payment_links
-- ===========================================================================
create policy payment_links_select on public.payment_links
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

create policy payment_links_insert on public.payment_links
  for insert to authenticated
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin','operator']::public.merchant_role[]));

create policy payment_links_update on public.payment_links
  for update to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin','operator']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin','operator']::public.merchant_role[]));

create policy payment_links_delete on public.payment_links
  for delete to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]));

-- ===========================================================================
-- transactions
-- ===========================================================================
create policy transactions_select on public.transactions
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

create policy transactions_insert on public.transactions
  for insert to authenticated
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin','operator']::public.merchant_role[]));

create policy transactions_update on public.transactions
  for update to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin','operator']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin','operator']::public.merchant_role[]));

-- No DELETE policy: financial records are never deleted by users.

-- ===========================================================================
-- transaction_attempts
-- ===========================================================================
create policy transaction_attempts_select on public.transaction_attempts
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

create policy transaction_attempts_insert on public.transaction_attempts
  for insert to authenticated
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin','operator']::public.merchant_role[]));

create policy transaction_attempts_update on public.transaction_attempts
  for update to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin','operator']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin','operator']::public.merchant_role[]));

-- ===========================================================================
-- transaction_events  (append-only: SELECT + INSERT only)
-- ===========================================================================
create policy transaction_events_select on public.transaction_events
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

create policy transaction_events_insert on public.transaction_events
  for insert to authenticated
  with check (merchant_id in (select private.fn_current_merchant_ids()));

-- ===========================================================================
-- merchant_provider_configs
-- ===========================================================================
create policy merchant_provider_configs_select on public.merchant_provider_configs
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

create policy merchant_provider_configs_write on public.merchant_provider_configs
  for all to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]));

-- ===========================================================================
-- provider_credentials  (owner/admin only)
-- ===========================================================================
create policy provider_credentials_select on public.provider_credentials
  for select to authenticated
  using (
    private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[])
    or private.is_platform_admin()
  );

create policy provider_credentials_write on public.provider_credentials
  for all to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]));

-- ===========================================================================
-- webhook_events  (read-only to tenant members; written by the service role)
-- ===========================================================================
create policy webhook_events_select on public.webhook_events
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

-- ===========================================================================
-- refunds
-- ===========================================================================
create policy refunds_select on public.refunds
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

create policy refunds_insert on public.refunds
  for insert to authenticated
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin','finance']::public.merchant_role[]));

create policy refunds_update on public.refunds
  for update to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin','finance']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin','finance']::public.merchant_role[]));

-- ===========================================================================
-- payment_reconciliations
-- ===========================================================================
create policy payment_reconciliations_select on public.payment_reconciliations
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

create policy payment_reconciliations_write on public.payment_reconciliations
  for all to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin','finance']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin','finance']::public.merchant_role[]));

-- ===========================================================================
-- payment_link_access  (read-only to tenant members; written by the service role)
-- ===========================================================================
create policy payment_link_access_select on public.payment_link_access
  for select to authenticated
  using (
    merchant_id in (select private.fn_current_merchant_ids())
    or private.is_platform_admin()
  );

-- ===========================================================================
-- notifications / notification_preferences  (user-scoped)
-- ===========================================================================
create policy notifications_select on public.notifications
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy notifications_update on public.notifications
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

create policy notification_preferences_all on public.notification_preferences
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- ===========================================================================
-- background_jobs / system_settings  (platform-owned)
-- ===========================================================================
create policy background_jobs_select on public.background_jobs
  for select to authenticated
  using (private.is_platform_admin());

create policy system_settings_select on public.system_settings
  for select to authenticated
  using (private.is_platform_admin());

create policy system_settings_write on public.system_settings
  for all to authenticated
  using (private.is_platform_admin())
  with check (private.is_platform_admin());
