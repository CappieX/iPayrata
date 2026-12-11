-- Migration: vault_read_for_checkout
-- Purpose:  Let the BNPL checkout path read a merchant's provider credential
--           without a service-role client.
--
-- Why a dedicated routine
-- -----------------------
-- The BNPL waterfall (POST /api/checkout/bnpl) has to build a Klarna or Scalapay
-- adapter, which needs the merchant's API credential in plaintext. Two existing
-- options do not fit:
--
--   * public.vault_read_secret(secret_id) authorises through the secret NAME
--     (private.fn_vault_assert_provider_owner), which requires owner/admin. The
--     actor driving a checkout holds transaction:create — owner/admin *or*
--     operator — so an operator could not read the credential.
--   * a service-role client would bypass RLS altogether. The whole point of M5 is
--     that credential access is an RLS-reachable, membership-checked operation,
--     so the engine deliberately never uses one for tenant data.
--
-- This function is the narrow middle path: SECURITY DEFINER (to reach the vault
-- schema, which is not exposed through PostgREST), but it re-derives the caller's
-- authorization from merchant_memberships at call time — exactly like every RLS
-- policy — and only then reads the credential row for the merchant/provider/
-- environment the checkout names. It is the one credential read that is not
-- restricted to owner/admin, and it exists solely for the checkout path.
--
-- It returns plaintext to the *caller* (server-side Route Handler code), never
-- serialized into a response; nothing here logs a value. The plaintext is used to
-- construct the provider adapter and is discarded.

-- ---------------------------------------------------------------------------
-- public.vault_read_provider_credential(merchant, provider, environment) -> text
-- NULL when the merchant has no credential for that provider/environment.
-- ---------------------------------------------------------------------------
create or replace function public.vault_read_provider_credential(
  p_merchant_id uuid,
  p_provider    public.payment_provider,
  p_environment public.environment
)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_secret_id uuid;
  v_name      text;
  v_plain     text;
begin
  -- Re-check membership from the table (not a claim). The roles are the ones
  -- that hold transaction:create: owner, admin and operator.
  if not (
    private.fn_has_merchant_role(
      p_merchant_id,
      array['owner', 'admin', 'operator']::public.merchant_role[]
    )
    or private.is_platform_admin()
  ) then
    raise exception 'caller is not authorised to read credentials for this merchant'
      using errcode = '42501';
  end if;

  select pc.vault_secret_id
    into v_secret_id
  from public.provider_credentials as pc
  where pc.merchant_id = p_merchant_id
    and pc.provider    = p_provider
    and pc.environment = p_environment;

  if v_secret_id is null then
    -- No credential configured: the caller treats this as "provider not
    -- available", not as an error.
    return null;
  end if;

  -- Defence in depth: the secret must still live under this merchant's prefix,
  -- so a corrupted provider_credentials row cannot point at another tenant.
  select s.name into v_name
  from vault.secrets as s
  where s.id = v_secret_id;

  if v_name is null or v_name !~ ('^payrata/' || p_merchant_id::text || '/') then
    raise exception 'credential secret does not belong to this merchant'
      using errcode = '42501';
  end if;

  select d.decrypted_secret into v_plain
  from vault.decrypted_secrets as d
  where d.id = v_secret_id;

  return v_plain;
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
-- Signed-in users only. The function itself decides whether the caller may read
-- the named merchant's credential. Deliberately NOT granted to service_role: the
-- checkout path uses the caller's own client, not a service-role client.
grant execute on function public.vault_read_provider_credential(
  uuid, public.payment_provider, public.environment
) to authenticated;

revoke execute on function public.vault_read_provider_credential(
  uuid, public.payment_provider, public.environment
) from public, anon;
