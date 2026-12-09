-- Migration: auth_user_sync
-- Purpose:  Keep public.users in lock-step with auth.users.
--
-- auth.users remains the single credential store (owned by Supabase Auth).
-- public.users is Payrata's profile table and the FK target for every
-- "who did this" column. Before this migration the two tables were populated
-- independently (seed.sql inserted both by hand) — exactly the drift M3
-- deferred. This migration makes public.users a derived projection of
-- auth.users, so a credential can never exist without a profile row.
--
-- Delete behaviour (documented decision)
-- --------------------------------------
-- Profile deletion is a HARD DELETE driven by the existing FK
--     public.users.id -> auth.users(id) ON DELETE CASCADE
-- We deliberately do NOT soft-delete the profile instead. Rationale:
--   * auth.users is the source of truth. A profile row whose credential has been
--     removed is dead weight and makes "who did this" joins misleading.
--   * Soft delete would leave the credential row live: the account could still
--     obtain tokens. Soft-deleting the profile while leaving auth.users intact is
--     a security gap, not a control.
--   * "Deactivate, don't delete" is a separate, reversible action expressed by
--     public.users.is_active = false (application-level), not by deleting rows.
--   * Attribution survives deletion: audit_logs.actor_user_id is
--     ON DELETE SET NULL and the BEFORE DELETE trigger below records a
--     'user.deleted' audit event, so the fact of deletion is preserved even
--     though the profile row is gone.
--
-- Cascading consequences of deleting an auth user (all pre-existing FKs):
--   * public.users row            -> CASCADE (deleted)
--   * merchant_memberships rows   -> CASCADE (deleted)  [memberships.user_id]
--   * platform_admins row         -> CASCADE (deleted)  [platform_admins.user_id]
--   * audit_logs.actor_user_id    -> SET NULL
--   * merchants.approved_by       -> SET NULL
--   * merchant_memberships.invited_by -> SET NULL
--   * invitations.accepted_by     -> SET NULL

-- ---------------------------------------------------------------------------
-- INSERT: a new auth user materialises a public.users row
-- ---------------------------------------------------------------------------
create or replace function private.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.users (id, email, full_name, avatar_url, phone)
  values (
    new.id,
    new.email,
    nullif(coalesce(new.raw_user_meta_data ->> 'full_name',
                    new.raw_user_meta_data ->> 'name'), ''),
    nullif(new.raw_user_meta_data ->> 'avatar_url', ''),
    nullif(coalesce(new.raw_user_meta_data ->> 'phone', new.phone), '')
  )
  on conflict (id) do update
    set email      = excluded.email,
        updated_at = now();
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function private.handle_new_user();

-- ---------------------------------------------------------------------------
-- UPDATE: email / profile metadata changes stay in sync
-- ---------------------------------------------------------------------------
-- Only ever overwrite a profile column when the incoming value is non-empty, so
-- an update that does not carry metadata cannot blank an existing profile.
create or replace function private.handle_user_updated()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.users
     set email      = new.email,
         full_name  = coalesce(nullif(coalesce(new.raw_user_meta_data ->> 'full_name',
                                               new.raw_user_meta_data ->> 'name'), ''),
                               full_name),
         avatar_url = coalesce(nullif(new.raw_user_meta_data ->> 'avatar_url', ''), avatar_url),
         phone      = coalesce(nullif(coalesce(new.raw_user_meta_data ->> 'phone', new.phone), ''),
                               phone)
   where id = new.id;

  if not found then
    -- Defensive: if the profile row was removed out-of-band, recreate it so the
    -- invariant "every auth user has a profile" always holds.
    insert into public.users (id, email, full_name, avatar_url, phone)
    values (
      new.id,
      new.email,
      nullif(coalesce(new.raw_user_meta_data ->> 'full_name',
                      new.raw_user_meta_data ->> 'name'), ''),
      nullif(new.raw_user_meta_data ->> 'avatar_url', ''),
      nullif(coalesce(new.raw_user_meta_data ->> 'phone', new.phone), '')
    )
    on conflict (id) do nothing;
  end if;

  return new;
end;
$$;

drop trigger if exists on_auth_user_updated on auth.users;
create trigger on_auth_user_updated
  after update on auth.users
  for each row execute function private.handle_user_updated();

-- ---------------------------------------------------------------------------
-- DELETE: record the fact of deletion before the cascade removes the profile
-- ---------------------------------------------------------------------------
create or replace function private.handle_user_deleted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.audit_logs (merchant_id, actor_user_id, actor_type, action, entity_type, entity_id, metadata)
  values (
    null,
    null,
    'system',
    'user.deleted',
    'user',
    old.id,
    jsonb_build_object('email', old.email, 'source', 'auth.users')
  );
  return old;
end;
$$;

drop trigger if exists on_auth_user_deleting on auth.users;
create trigger on_auth_user_deleting
  before delete on auth.users
  for each row execute function private.handle_user_deleted();

-- ---------------------------------------------------------------------------
-- Backfill: make existing auth users conform (idempotent).
-- ---------------------------------------------------------------------------
insert into public.users (id, email, full_name, avatar_url, phone)
select
  u.id,
  u.email,
  nullif(coalesce(u.raw_user_meta_data ->> 'full_name', u.raw_user_meta_data ->> 'name'), ''),
  nullif(u.raw_user_meta_data ->> 'avatar_url', ''),
  nullif(coalesce(u.raw_user_meta_data ->> 'phone', u.phone), '')
from auth.users as u
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- Trigger functions are internal: never callable as RPC endpoints.
-- ---------------------------------------------------------------------------
revoke execute on function
  private.handle_new_user(),
  private.handle_user_updated(),
  private.handle_user_deleted()
from public, anon, authenticated;
