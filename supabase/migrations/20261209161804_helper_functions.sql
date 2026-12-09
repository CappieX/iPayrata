-- Migration: helper_functions
-- Purpose:  Authorization helpers used by every RLS policy.
--
-- All helpers live in the non-exposed `private` schema, are SECURITY DEFINER
-- (so they can read membership tables without recursing through RLS) and pin
-- search_path = '' so they cannot be hijacked by a caller-controlled schema.
--
-- CRITICAL: tenant access is resolved from merchant_memberships at query time,
-- using the authenticated user id from the JWT *only as an identifier*. The set
-- of merchants a user may touch is never taken from a claim such as
-- "active_merchant_id" - it is always re-derived from the membership table and
-- only for memberships whose status is 'active'. Revoking a membership therefore
-- removes access immediately, even for a still-valid token (AC-02, AC-13).

create schema if not exists private;

-- The private schema is never exposed through the Data API. Only the roles that
-- need to evaluate policies may use it.
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- private.fn_current_user_id()
-- Thin wrapper over auth.uid() so policy intent is explicit.
-- ---------------------------------------------------------------------------
create or replace function private.fn_current_user_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid();
$$;

-- ---------------------------------------------------------------------------
-- private.fn_current_merchant_ids()
-- The set of merchant ids the current user is an ACTIVE member of.
-- This is the single source of truth for tenant scoping.
-- ---------------------------------------------------------------------------
create or replace function private.fn_current_merchant_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.merchant_id
  from public.merchant_memberships as m
  where m.user_id = auth.uid()
    and m.status = 'active';
$$;

-- ---------------------------------------------------------------------------
-- private.fn_has_merchant_role(merchant, roles[])
-- True when the current user is an active member of `p_merchant_id` holding one
-- of `p_roles`. Used to gate sensitive writes (members, credentials, configs).
-- ---------------------------------------------------------------------------
create or replace function private.fn_has_merchant_role(
  p_merchant_id uuid,
  p_roles       public.merchant_role[]
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.merchant_memberships as m
    where m.user_id = auth.uid()
      and m.merchant_id = p_merchant_id
      and m.status = 'active'
      and m.role = any (p_roles)
  );
$$;

-- ---------------------------------------------------------------------------
-- private.fn_current_role(merchant)
-- The current user's active role in a merchant, or NULL.
-- ---------------------------------------------------------------------------
create or replace function private.fn_current_role(p_merchant_id uuid)
returns public.merchant_role
language sql
stable
security definer
set search_path = ''
as $$
  select m.role
  from public.merchant_memberships as m
  where m.user_id = auth.uid()
    and m.merchant_id = p_merchant_id
    and m.status = 'active'
  limit 1;
$$;

-- ---------------------------------------------------------------------------
-- private.is_platform_admin()
-- Platform authority is an explicit allow-list row in public.platform_admins.
-- It is NEVER read from a JWT claim or user_metadata, so a user cannot grant
-- themselves platform access by editing their own profile.
-- ---------------------------------------------------------------------------
create or replace function private.is_platform_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.platform_admins as pa
    where pa.user_id = auth.uid()
  );
$$;

-- ---------------------------------------------------------------------------
-- Grants: the roles that evaluate RLS must be able to execute these functions.
-- ---------------------------------------------------------------------------
grant execute on function
  private.fn_current_user_id(),
  private.fn_current_merchant_ids(),
  private.fn_has_merchant_role(uuid, public.merchant_role[]),
  private.fn_current_role(uuid),
  private.is_platform_admin()
to authenticated, service_role;
