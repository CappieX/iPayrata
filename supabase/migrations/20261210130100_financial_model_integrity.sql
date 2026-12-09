-- Migration: financial_model_integrity
-- Purpose:  Enforce the track-dependent financial rules introduced by the
--           merchant_tracks migration at the database layer, where a plain CHECK
--           constraint cannot reach:
--
--   1. the payout rule that depends on the MERCHANT's track (a different row):
--        - direct_orchestrator : merchant_payout_minor MUST be NULL, because
--          Stripe Connect settles the payout to the merchant's own account and
--          Payrata only tracks its application fee;
--        - merchant_of_record  : merchant_payout_minor MUST equal
--          net_amount_minor - payrata_fee_minor - reserve_amount_minor. It is
--          computed from the NET amount, never from the gross amount, so VAT is
--          never paid out to the merchant.
--   2. merchants.track may only be changed by a platform administrator: becoming
--      the merchant of record makes Payrata liable for the VAT position of the
--      sale, so a merchant (owner/admin) must not be able to grant themselves
--      that model.
--   3. the rolling-reserve hold/release lifecycle: the hold is immutable and a
--      released reserve is terminal.
--   4. the VIES consultation log is append-only (re-uses public.prevent_mutation).
--   5. updated_at maintenance for the new tables.
--   6. a reserve / VIES row cannot be attached to another merchant's transaction.

-- ===========================================================================
-- 5. updated_at maintenance for the new tables
-- ===========================================================================
-- integrity_triggers installed set_updated_at from a hard-coded table array, so
-- tables created afterwards must be added here.
create trigger merchant_stripe_accounts_set_updated_at
  before update on public.merchant_stripe_accounts
  for each row execute function public.set_updated_at();

create trigger merchant_reserves_set_updated_at
  before update on public.merchant_reserves
  for each row execute function public.set_updated_at();

-- ===========================================================================
-- 1. track-dependent payout rule
-- ===========================================================================
-- This is a trigger and not a CHECK because the answer depends on
-- public.merchants.track, i.e. on another row. SECURITY DEFINER so the lookup is
-- not filtered by the caller's RLS view of the merchant.
--
-- The breakdown columns are populated when the money is known (at capture for
-- Track 2), not at transaction creation, so the rule is written to hold at every
-- state the row can legitimately be in:
--   * direct_orchestrator : payout must always be NULL;
--   * merchant_of_record  : a payout may only exist together with the net amount
--                           and the fee, and must equal net - fee - reserve;
--                           once the net amount is known the payout must be
--                           written in the same statement (the breakdown is
--                           atomic), so a Track 2 sale can never be left without
--                           a computed payout.
create or replace function public.enforce_transaction_track_payout()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_track public.merchant_track;
begin
  select m.track
    into v_track
  from public.merchants as m
  where m.id = new.merchant_id;

  -- No track (merchant not visible / being torn down): nothing to enforce.
  if v_track is null then
    return new;
  end if;

  -- ---------------------------------------------------------------------
  -- Track 1: direct_orchestrator - Stripe owns the payout.
  -- ---------------------------------------------------------------------
  if v_track = 'direct_orchestrator' then
    if new.merchant_payout_minor is not null then
      raise exception
        'transactions.merchant_payout_minor must be NULL for a direct_orchestrator transaction (Stripe settles the payout); got %',
        new.merchant_payout_minor
        using errcode = '23514';
    end if;
    return new;
  end if;

  -- ---------------------------------------------------------------------
  -- Track 2: merchant_of_record - Payrata computes net payout, never on VAT.
  -- ---------------------------------------------------------------------
  if new.merchant_payout_minor is null then
    if new.net_amount_minor is not null then
      raise exception
        'a merchant_of_record transaction with a money breakdown (net_amount_minor = %) must carry merchant_payout_minor',
        new.net_amount_minor
        using errcode = '23514';
    end if;
    return new;
  end if;

  if new.net_amount_minor is null or new.payrata_fee_minor is null then
    raise exception
      'merchant_payout_minor requires net_amount_minor and payrata_fee_minor to be set'
      using errcode = '23514';
  end if;

  if new.merchant_payout_minor
     <> new.net_amount_minor - new.payrata_fee_minor - new.reserve_amount_minor then
    raise exception
      'merchant_payout_minor (%) must equal net_amount_minor (%) - payrata_fee_minor (%) - reserve_amount_minor (%) for a merchant_of_record transaction',
      new.merchant_payout_minor,
      new.net_amount_minor,
      new.payrata_fee_minor,
      new.reserve_amount_minor
      using errcode = '23514';
  end if;

  return new;
end;
$$;

create trigger transactions_enforce_track_payout
  before insert or update on public.transactions
  for each row execute function public.enforce_transaction_track_payout();

-- ===========================================================================
-- 2. merchants.track is a platform-admin decision
-- ===========================================================================
-- RLS already lets an owner/admin update their own merchant row (contact
-- details, etc.), so the track needs its own guard. Only the transition is
-- guarded; creating a merchant with a track is governed by the (platform-admin
-- only) merchants_insert_platform policy. A JWT-less service-role operation is
-- allowed, exactly like public.prevent_self_role_escalation.
create or replace function public.enforce_merchant_track_authority()
returns trigger
language plpgsql
as $$
begin
  if new.track is distinct from old.track
     and auth.uid() is not null
     and not private.is_platform_admin() then
    raise exception 'only a platform administrator may change merchants.track'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger merchants_enforce_track_authority
  before update on public.merchants
  for each row execute function public.enforce_merchant_track_authority();

-- ===========================================================================
-- 3. rolling-reserve hold/release lifecycle
-- ===========================================================================
-- A reserve is a hold. Once placed it is immutable (same merchant, transaction,
-- currency, percentage, amount and held_at), and once released it is terminal.
-- The release timestamp is stamped by the database when the status flips, so the
-- ledger time is authoritative and not caller-supplied.
create or replace function public.enforce_reserve_lifecycle()
returns trigger
language plpgsql
as $$
begin
  if new.merchant_id is distinct from old.merchant_id
     or new.transaction_id is distinct from old.transaction_id
     or new.currency is distinct from old.currency
     or new.percentage is distinct from old.percentage
     or new.amount_minor is distinct from old.amount_minor
     or new.held_at is distinct from old.held_at then
    raise exception
      'a reserve hold is immutable: merchant, transaction, currency, percentage, amount and held_at cannot change'
      using errcode = '23514';
  end if;

  -- A released reserve is terminal: it can never return to held, nor be released
  -- a second time under a different value.
  if old.status = 'released' and new.status <> 'released' then
    raise exception 'a released reserve is terminal (cannot move from released to %)', new.status
      using errcode = '23514';
  end if;

  if new.status = 'released' then
    if old.status <> 'released' then
      -- Stamp the release time if the caller did not supply one.
      if new.released_at is null then
        new.released_at := now();
      end if;
    elsif new.released_at is distinct from old.released_at then
      raise exception 'released_at is immutable once a reserve is released'
        using errcode = '23514';
    end if;
  end if;

  return new;
end;
$$;

create trigger merchant_reserves_enforce_lifecycle
  before update on public.merchant_reserves
  for each row execute function public.enforce_reserve_lifecycle();

-- ===========================================================================
-- 4. the VIES consultation log is append-only
-- ===========================================================================
-- Re-uses the shared public.prevent_mutation() guard (raises 42501). Together
-- with the revoked privileges in the RLS migration, a consultation record can
-- never be edited or erased after the fact - which is the whole point of a
-- compliance log.
create trigger vies_verifications_append_only
  before update or delete on public.vies_verifications
  for each row execute function public.prevent_mutation();

-- ===========================================================================
-- 6. a reserve / VIES row cannot be attached to another merchant's transaction
-- ===========================================================================
create trigger merchant_reserves_same_merchant
  before insert or update on public.merchant_reserves
  for each row execute function public.enforce_child_merchant_matches_transaction();

create trigger vies_verifications_same_merchant
  before insert or update on public.vies_verifications
  for each row execute function public.enforce_child_merchant_matches_transaction();

-- ===========================================================================
-- Trigger functions are internal: never callable as RPC endpoints.
-- ===========================================================================
revoke execute on function
  public.enforce_transaction_track_payout(),
  public.enforce_merchant_track_authority(),
  public.enforce_reserve_lifecycle()
from public, anon, authenticated;
