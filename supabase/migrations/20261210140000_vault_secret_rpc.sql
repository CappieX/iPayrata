-- Migration: vault_secret_rpc
-- Purpose:  Give the application a narrow, auditable way to reach Supabase Vault.
--
-- Why a wrapper is required
-- -------------------------
-- The `vault` schema is deliberately NOT exposed through the Data API (PostgREST
-- only serves `public` and `graphql_public`; a request for `vault.decrypted_secrets`
-- returns HTTP 406 PGRST106). supabase-js therefore cannot call
-- vault.create_secret() or read vault.decrypted_secrets directly. The functions
-- below live in `public`, so they ARE reachable through PostgREST, while the vault
-- schema itself stays private.
--
-- Access model
-- ------------
-- Every wrapper is SECURITY DEFINER (so it can act inside the vault schema) and
-- re-checks authorization itself: SECURITY DEFINER bypasses RLS, so the check
-- cannot be left to a policy. The check is derived from the secret NAME, which is
-- constrained by the naming convention enforced in packages/security/src/vault.ts:
--
--     payrata/{merchant_id}/{provider}/{environment}/{uuid}
--
-- Only an active owner/admin of `{merchant_id}` (or a platform admin) may
-- create / read / delete a secret whose name lives under that merchant. A caller
-- therefore cannot reach another tenant's credential even though vault.secrets
-- has no RLS of its own. Reusing private.fn_has_merchant_role() keeps this
-- consistent with every RLS policy: membership is re-read from
-- merchant_memberships at call time, never taken from a claim.
--
-- Plaintext handling
-- ------------------
-- The only function that returns plaintext is public.vault_read_secret(), which
-- is called exclusively from server-side code (the credential service and the
-- connection-test Route Handler) and whose result is never serialized into a
-- response. Nothing here logs a value.

-- ---------------------------------------------------------------------------
-- Vault extension
-- ---------------------------------------------------------------------------
-- Pre-installed on Supabase hosted projects; `if not exists` keeps the migration
-- reproducible on a fresh database.
create extension if not exists supabase_vault;

-- ---------------------------------------------------------------------------
-- private.fn_vault_assert_provider_owner(name)
-- Rewrites the naming convention into an authorization decision.
-- ---------------------------------------------------------------------------
create or replace function private.fn_vault_assert_provider_owner(p_name text)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_merchant uuid;
begin
  -- Expected shape: payrata/{uuid}/... — reject anything else outright rather
  -- than trying to interpret it.
  if p_name is null or p_name !~ '^payrata/[0-9a-fA-F-]{36}/' then
    raise exception 'unrecognised vault secret name'
      using errcode = '42501';
  end if;

  begin
    v_merchant := split_part(p_name, '/', 2)::uuid;
  exception
    when others then
      raise exception 'unrecognised vault secret name'
        using errcode = '42501';
  end;

  if not (
    private.fn_has_merchant_role(v_merchant, array['owner', 'admin']::public.merchant_role[])
    or private.is_platform_admin()
  ) then
    raise exception 'caller is not authorised to manage credentials for this merchant'
      using errcode = '42501';
  end if;
end;
$$;

-- Only ever invoked from the SECURITY DEFINER wrappers below; no role needs
-- direct EXECUTE.
revoke execute on function private.fn_vault_assert_provider_owner(text)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- public.vault_create_secret(name, plaintext) -> uuid
-- ---------------------------------------------------------------------------
create or replace function public.vault_create_secret(p_name text, p_plaintext text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_plaintext is null or length(p_plaintext) = 0 then
    raise exception 'secret value is required'
      using errcode = '22023';
  end if;

  perform private.fn_vault_assert_provider_owner(p_name);

  return vault.create_secret(p_plaintext, p_name, 'Payrata provider credential');
end;
$$;

-- ---------------------------------------------------------------------------
-- public.vault_read_secret(secret_id) -> plaintext (NULL when absent)
-- ---------------------------------------------------------------------------
create or replace function public.vault_read_secret(p_secret_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_name  text;
  v_plain text;
begin
  if not exists (select 1 from vault.secrets as s where s.id = p_secret_id) then
    -- Missing (already deleted, or never created): report absence, do not raise.
    return null;
  end if;

  select s.name into v_name
  from vault.secrets as s
  where s.id = p_secret_id;

  perform private.fn_vault_assert_provider_owner(v_name);

  select d.decrypted_secret into v_plain
  from vault.decrypted_secrets as d
  where d.id = p_secret_id;

  return v_plain;
end;
$$;

-- ---------------------------------------------------------------------------
-- public.vault_secret_name(secret_id) -> name (NULL when absent)
-- Used by the wrapper's rotation to derive the name stem of the secret it is
-- replacing. Returns only the name, never the value.
-- ---------------------------------------------------------------------------
create or replace function public.vault_secret_name(p_secret_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_name text;
begin
  if not exists (select 1 from vault.secrets as s where s.id = p_secret_id) then
    return null;
  end if;

  select s.name into v_name
  from vault.secrets as s
  where s.id = p_secret_id;

  perform private.fn_vault_assert_provider_owner(v_name);

  return v_name;
end;
$$;

-- ---------------------------------------------------------------------------
-- public.vault_delete_secret(secret_id) -> boolean (true when a row was removed)
-- Idempotent: deleting an unknown id is a no-op that returns false.
-- ---------------------------------------------------------------------------
create or replace function public.vault_delete_secret(p_secret_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_name text;
begin
  if not exists (select 1 from vault.secrets as s where s.id = p_secret_id) then
    return false;
  end if;

  select s.name into v_name
  from vault.secrets as s
  where s.id = p_secret_id;

  perform private.fn_vault_assert_provider_owner(v_name);

  delete from vault.secrets where id = p_secret_id;

  return true;
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
-- Callable by signed-in users only; the wrappers themselves decide whether the
-- caller may touch the merchant named in the secret.
grant execute on function
  public.vault_create_secret(text, text),
  public.vault_read_secret(uuid),
  public.vault_secret_name(uuid),
  public.vault_delete_secret(uuid)
to authenticated;

revoke execute on function
  public.vault_create_secret(text, text),
  public.vault_read_secret(uuid),
  public.vault_secret_name(uuid),
  public.vault_delete_secret(uuid)
from public, anon;
