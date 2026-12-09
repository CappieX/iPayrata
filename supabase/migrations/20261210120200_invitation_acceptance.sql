-- Migration: invitation_acceptance
-- Purpose:  Server-authoritative invitation acceptance plus a safe audit writer.
--
-- Two problems this migration solves:
--
--  1. An invitee is, by definition, not yet a member of the merchant, so RLS
--     blocks them from reading the invitation row they are supposed to accept.
--     Acceptance therefore has to be a SECURITY DEFINER routine that runs with
--     the owner's authority but is hard-coded to only ever grant a membership
--     that the invitation already describes. The invitee can neither choose the
--     merchant nor the role.
--
--  2. public.audit_logs is append-only and, by design, has no INSERT policy for
--     `authenticated`. Auth/tenancy events (login, merchant switch, role change,
--     invitation lifecycle) still need to be recorded, so we expose a narrow
--     writer that stamps the actor from auth.uid() and refuses to write for a
--     merchant the caller is not an active member of.
--
-- Invitation tokens are stored HASHED (SHA-256 hex), not in clear text: the
-- `invitations.token` column holds the digest, so a database read does not leak
-- a usable token. Single-use is enforced by the invitation_status transition
-- ('pending' -> 'accepted') taken under a row lock.

-- ===========================================================================
-- Audit writer
-- ===========================================================================
create or replace function public.log_audit_event(
  p_merchant_id uuid,
  p_action      text,
  p_entity_type text  default null,
  p_entity_id   uuid  default null,
  p_metadata    jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_id    uuid;
begin
  if v_actor is null then
    raise exception 'log_audit_event requires an authenticated user'
      using errcode = '42501';
  end if;

  if p_action is null or length(btrim(p_action)) = 0 then
    raise exception 'log_audit_event requires a non-empty action'
      using errcode = '22023';
  end if;

  -- A caller may only write audit entries for a merchant they are an active
  -- member of. Platform-level events (p_merchant_id is null) are allowed but are
  -- always attributed to the caller as a plain user.
  if p_merchant_id is not null then
    if not exists (
      select 1
      from public.merchant_memberships as m
      where m.user_id = v_actor
        and m.merchant_id = p_merchant_id
        and m.status = 'active'
    ) then
      raise exception 'not an active member of merchant %', p_merchant_id
        using errcode = '42501';
    end if;
  end if;

  insert into public.audit_logs (
    merchant_id, actor_user_id, actor_type, action, entity_type, entity_id, metadata
  )
  values (
    p_merchant_id, v_actor, 'user', p_action, p_entity_type, p_entity_id,
    coalesce(p_metadata, '{}'::jsonb)
  )
  returning id into v_id;

  return v_id;
end;
$$;

grant execute on function public.log_audit_event(uuid, text, text, uuid, jsonb) to authenticated;
revoke execute on function public.log_audit_event(uuid, text, text, uuid, jsonb)
  from public, anon;

-- ===========================================================================
-- Self role-escalation guard: allow an explicit, transaction-scoped override
-- ===========================================================================
-- M3's guard stops a user from changing their OWN membership role. Accepting an
-- invitation is the one legitimate case where the caller's own role is written:
-- the role was chosen by an owner/admin when the invitation was created, not by
-- the caller. accept_invitation() therefore flips a transaction-local flag
-- around the single membership write. The flag cannot be set through the Data
-- API (there is no RPC that exposes it), so an ordinary member still cannot
-- escalate themselves.
create or replace function public.prevent_self_role_escalation()
returns trigger
language plpgsql
as $$
declare
  v_uid        uuid := auth.uid();
  v_authorized boolean :=
    coalesce(current_setting('payrata.authorized_membership_role_change', true), '') = 'on';
begin
  if v_uid is not null
     and not v_authorized
     and new.user_id = v_uid
     and new.role is distinct from old.role then
    raise exception 'a user cannot change their own membership role'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke execute on function public.prevent_self_role_escalation()
  from public, anon, authenticated;

-- ===========================================================================
-- Invitation acceptance
-- ===========================================================================
create or replace function public.accept_invitation(p_token text)
returns public.merchant_memberships
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid        uuid := auth.uid();
  v_email      text;
  v_token_hash text;
  v_inv        public.invitations;
  v_membership public.merchant_memberships;
begin
  if v_uid is null then
    raise exception 'authentication required to accept an invitation'
      using errcode = '42501';
  end if;

  if p_token is null or length(p_token) = 0 then
    raise exception 'invitation token is required'
      using errcode = '22023';
  end if;

  -- The caller's email is re-read from the profile table, never from the JWT, so
  -- a stale/forged email claim cannot be used to hijack someone else's invite.
  select u.email into v_email
  from public.users as u
  where u.id = v_uid;

  if v_email is null then
    raise exception 'no profile found for the authenticated user'
      using errcode = '42501';
  end if;

  v_token_hash := encode(extensions.digest(p_token, 'sha256'), 'hex');

  -- Lock the invitation so two concurrent accepts cannot both succeed.
  select * into v_inv
  from public.invitations as i
  where i.token = v_token_hash
  for update;

  if not found then
    raise exception 'invitation not found'
      using errcode = 'P0002';
  end if;

  if v_inv.status <> 'pending' then
    raise exception 'invitation is not pending (status = %)', v_inv.status
      using errcode = '22023';
  end if;

  if v_inv.expires_at <= now() then
    raise exception 'invitation has expired'
      using errcode = '22023';
  end if;

  -- Email binding: the invitation is only ever usable by the invited address.
  if lower(v_inv.email) <> lower(v_email) then
    raise exception 'invitation was issued to a different email address'
      using errcode = '42501';
  end if;

  -- Single-use: consume the invitation atomically under the row lock.
  update public.invitations
     set status       = 'accepted',
         accepted_at  = now(),
         accepted_by  = v_uid
   where id = v_inv.id;

  -- Grant exactly the merchant/role the invitation describes. The override flag
  -- is scoped to this transaction (is_local = true) and is reset immediately.
  perform set_config('payrata.authorized_membership_role_change', 'on', true);

  insert into public.merchant_memberships (
    merchant_id, user_id, role, status, invited_by, joined_at
  )
  values (
    v_inv.merchant_id, v_uid, v_inv.role, 'active', v_inv.invited_by, now()
  )
  on conflict (merchant_id, user_id) do update
     set role       = excluded.role,
         status     = 'active',
         revoked_at = null,
         invited_by = coalesce(excluded.invited_by, public.merchant_memberships.invited_by),
         joined_at  = coalesce(public.merchant_memberships.joined_at, now())
  returning * into v_membership;

  perform set_config('payrata.authorized_membership_role_change', 'off', true);

  insert into public.audit_logs (
    merchant_id, actor_user_id, actor_type, action, entity_type, entity_id, metadata
  )
  values (
    v_inv.merchant_id, v_uid, 'user', 'membership.accepted', 'merchant_membership',
    v_membership.id, jsonb_build_object('invitation_id', v_inv.id, 'role', v_inv.role)
  );

  return v_membership;
end;
$$;

grant execute on function public.accept_invitation(text) to authenticated;
revoke execute on function public.accept_invitation(text) from public, anon;
