-- Migration: custom_access_token_hook
-- Purpose:  Injects an `merchant_id` (plus `merchant_role` and `merchant_ids`)
--           claim into the JWT at token-issue time.
--
-- ============================ SECURITY NOTICE ===============================
-- THIS CLAIM IS A PERFORMANCE OPTIMISATION, NOT AN AUTHORISATION SOURCE.
--
-- It exists so that the common "which tenant is this request about?" lookup can
-- read a cheap claim instead of a join, and so logs/dashboards can group by
-- merchant without an extra query. It MUST never be the thing that decides
-- whether access is allowed:
--
--   * A JWT is a snapshot. It is issued, then it lives — potentially for an hour
--     (see auth.jwt_expiry). If a membership is revoked a second after the token
--     was minted, the claim is stale and still says "member".
--   * Therefore every authorization decision re-derives the tenant set from
--     public.merchant_memberships at query time — see
--     private.fn_current_merchant_ids() used by every RLS policy, and the
--     application-side re-validation in apps/web (lib/auth/context.ts).
--   * The claim is not signed by the client, but it is also not re-validated on
--     use, so treating it as authoritative would reintroduce exactly the
--     "trust the claim" bug M3's RLS design exists to prevent.
-- ============================================================================
--
-- The active merchant is the caller's oldest ACTIVE membership (stable across
-- refreshes). A multi-merchant user can switch the *active* merchant in the app
-- (a cookie), but the switch is always re-validated against the membership table;
-- the claim simply tells the app which merchant to default to.

create or replace function public.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_user_id      uuid := (event ->> 'user_id')::uuid;
  v_claims       jsonb := coalesce(event -> 'claims', '{}'::jsonb);
  v_merchant_id  uuid;
  v_role         public.merchant_role;
  v_merchant_ids jsonb;
begin
  -- Oldest active membership: deterministic, and matches what the app defaults to.
  select m.merchant_id, m.role
    into v_merchant_id, v_role
  from public.merchant_memberships as m
  where m.user_id = v_user_id
    and m.status = 'active'
  order by m.joined_at nulls last, m.created_at, m.merchant_id
  limit 1;

  select coalesce(jsonb_agg(m.merchant_id order by m.merchant_id), '[]'::jsonb)
    into v_merchant_ids
  from public.merchant_memberships as m
  where m.user_id = v_user_id
    and m.status = 'active';

  -- Only add merchant claims when the user actually has an active membership.
  if v_merchant_id is not null then
    v_claims := jsonb_set(v_claims, '{merchant_id}', to_jsonb(v_merchant_id), true);
    v_claims := jsonb_set(v_claims, '{merchant_role}', to_jsonb(v_role), true);
  end if;

  v_claims := jsonb_set(v_claims, '{merchant_ids}', v_merchant_ids, true);

  return jsonb_set(event, '{claims}', v_claims);
end;
$$;

-- The Auth server calls this hook as `supabase_auth_admin`. Nobody else may
-- execute it, and it must never be reachable through the Data API.
grant execute on function public.custom_access_token_hook(jsonb) to supabase_auth_admin;
revoke execute on function public.custom_access_token_hook(jsonb)
  from public, anon, authenticated;
