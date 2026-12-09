-- Migration: integrity_triggers
-- Purpose:  Enforce the financial and lifecycle invariants that a plain CHECK
--           constraint cannot express, at the database layer:
--
--   1. append-only transaction_events and audit_logs (no UPDATE/DELETE, ever);
--   2. refund total (pending + succeeded) can never exceed the captured amount,
--      and transactions.refunded_amount_minor tracks succeeded refunds;
--   3. explicit transaction status-transition graph, so arbitrary status updates
--      are rejected and a captured transaction can never be captured again;
--   4. a user can never change their own membership role (no self-escalation);
--   5. a child row's merchant_id must match the owning transaction's merchant_id
--      (stops a member of merchant A from attaching rows to merchant B);
--   6. updated_at maintenance.

-- ===========================================================================
-- 6. updated_at maintenance
-- ===========================================================================
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

do $$
declare
  t text;
  tables text[] := array[
    'users', 'merchants', 'merchant_memberships', 'invitations',
    'payment_providers', 'payment_links', 'transactions', 'transaction_attempts',
    'merchant_provider_configs', 'provider_credentials', 'refunds',
    'payment_reconciliations', 'notification_preferences', 'background_jobs',
    'system_settings'
  ];
begin
  foreach t in array tables loop
    execute format(
      'create trigger %I_set_updated_at before update on public.%I
         for each row execute function public.set_updated_at()',
      t, t
    );
  end loop;
end;
$$;

-- ===========================================================================
-- 1. append-only tables
-- ===========================================================================
create or replace function public.prevent_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'relation % is append-only: % is not permitted', tg_table_name, tg_op
    using errcode = '42501';
end;
$$;

create trigger transaction_events_append_only
  before update or delete on public.transaction_events
  for each row execute function public.prevent_mutation();

create trigger audit_logs_append_only
  before update or delete on public.audit_logs
  for each row execute function public.prevent_mutation();

-- ===========================================================================
-- 5. child rows must belong to the transaction's merchant
-- ===========================================================================
create or replace function public.enforce_child_merchant_matches_transaction()
returns trigger
language plpgsql
as $$
declare
  v_merchant uuid;
begin
  if new.transaction_id is null then
    return new;
  end if;

  select merchant_id into v_merchant
  from public.transactions
  where id = new.transaction_id;

  if v_merchant is not null and new.merchant_id is distinct from v_merchant then
    raise exception
      'merchant_id % does not match owning transaction % (merchant %)',
      new.merchant_id, new.transaction_id, v_merchant
      using errcode = '23514';
  end if;

  return new;
end;
$$;

create trigger transaction_attempts_same_merchant
  before insert or update on public.transaction_attempts
  for each row execute function public.enforce_child_merchant_matches_transaction();

create trigger transaction_events_same_merchant
  before insert or update on public.transaction_events
  for each row execute function public.enforce_child_merchant_matches_transaction();

create trigger refunds_same_merchant
  before insert or update on public.refunds
  for each row execute function public.enforce_child_merchant_matches_transaction();

create trigger payment_reconciliations_same_merchant
  before insert or update on public.payment_reconciliations
  for each row execute function public.enforce_child_merchant_matches_transaction();

-- ===========================================================================
-- 2. refund total <= captured amount  (+ refunded_amount_minor sync)
-- ===========================================================================
create or replace function public.enforce_refund_sum_le_captured()
returns trigger
language plpgsql
as $$
declare
  v_captured  bigint;
  v_merchant  uuid;
  v_currency  public.currency_code;
  v_reserved  bigint;
begin
  -- Lock the transaction row so concurrent refunds on the same transaction are
  -- serialised and cannot both read the same captured amount.
  select captured_amount_minor, merchant_id, currency
    into v_captured, v_merchant, v_currency
  from public.transactions
  where id = new.transaction_id
  for update;

  if not found then
    raise exception 'transaction % does not exist', new.transaction_id
      using errcode = '23503';
  end if;

  if new.merchant_id is distinct from v_merchant then
    raise exception 'refund merchant does not match transaction merchant'
      using errcode = '23514';
  end if;

  if new.currency is distinct from v_currency then
    raise exception 'refund currency % does not match transaction currency %',
      new.currency, v_currency
      using errcode = '23514';
  end if;

  -- Only a 'failed' refund releases its reserved amount.
  if new.status <> 'failed' then
    select coalesce(sum(amount_minor), 0)
      into v_reserved
    from public.refunds
    where transaction_id = new.transaction_id
      and status <> 'failed'
      and id <> new.id;

    v_reserved := v_reserved + new.amount_minor;

    if v_reserved > v_captured then
      raise exception
        'refund total % exceeds captured amount % for transaction %',
        v_reserved, v_captured, new.transaction_id
        using errcode = '23514';
    end if;
  end if;

  return new;
end;
$$;

create trigger refunds_enforce_sum_le_captured
  before insert or update on public.refunds
  for each row execute function public.enforce_refund_sum_le_captured();

-- Keep transactions.refunded_amount_minor equal to the sum of SUCCEEDED refunds.
create or replace function public.sync_transaction_refunded_amount()
returns trigger
language plpgsql
as $$
declare
  v_txn uuid := coalesce(new.transaction_id, old.transaction_id);
  v_sum bigint;
begin
  select coalesce(sum(amount_minor), 0)
    into v_sum
  from public.refunds
  where transaction_id = v_txn
    and status = 'succeeded';

  update public.transactions
    set refunded_amount_minor = v_sum
  where id = v_txn;

  return null;
end;
$$;

create trigger refunds_sync_transaction_total
  after insert or update or delete on public.refunds
  for each row execute function public.sync_transaction_refunded_amount();

-- ===========================================================================
-- 3. explicit transaction status-transition graph
-- ===========================================================================
create or replace function public.enforce_transaction_status_transition()
returns trigger
language plpgsql
as $$
declare
  v_allowed boolean;
begin
  -- A captured transaction can never be captured again: its captured amount may
  -- not increase once it is in the 'captured' state.
  if old.status = 'captured'
     and new.captured_amount_minor > old.captured_amount_minor then
    raise exception
      'transaction % is already captured; captured amount cannot increase (no re-capture)',
      old.id
      using errcode = '23514';
  end if;

  -- Same-status updates are allowed (e.g. updating metadata, refund sync).
  if new.status = old.status then
    return new;
  end if;

  v_allowed := case old.status
    when 'initiated'             then new.status in ('routing', 'failed', 'cancelled', 'pending_reconciliation')
    when 'routing'               then new.status in ('provider_processing', 'failed', 'cancelled', 'pending_reconciliation')
    when 'provider_processing'   then new.status in ('authorized', 'failed', 'cancelled', 'pending_reconciliation')
    when 'authorized'            then new.status in ('captured', 'failed', 'cancelled', 'pending_reconciliation')
    when 'captured'              then new.status in ('pending_reconciliation')
    when 'failed'                then new.status in ('pending_reconciliation')
    -- A pending (uncertain) outcome may be resolved to a confirmed result, but it
    -- must never be declared a confirmed failure without reconciliation evidence.
    when 'pending_reconciliation' then new.status in ('authorized', 'captured', 'cancelled')
    when 'cancelled'             then false
    else false
  end;

  if not v_allowed then
    raise exception 'illegal transaction status transition: % -> %', old.status, new.status
      using errcode = '23514';
  end if;

  return new;
end;
$$;

create trigger transactions_enforce_status_transition
  before update on public.transactions
  for each row execute function public.enforce_transaction_status_transition();

-- ===========================================================================
-- 4. no self role-escalation
-- ===========================================================================
-- Only applies to requests carrying an authenticated user (auth.uid() is not null).
-- Server-side / service-role operations (no JWT) are unaffected.
create or replace function public.prevent_self_role_escalation()
returns trigger
language plpgsql
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is not null and new.user_id = v_uid and new.role is distinct from old.role then
    raise exception 'a user cannot change their own membership role'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger merchant_memberships_no_self_escalation
  before update on public.merchant_memberships
  for each row execute function public.prevent_self_role_escalation();

-- ===========================================================================
-- Trigger functions are internal: never callable as RPC endpoints.
-- ===========================================================================
revoke execute on function
  public.set_updated_at(),
  public.prevent_mutation(),
  public.enforce_child_merchant_matches_transaction(),
  public.enforce_refund_sum_le_captured(),
  public.sync_transaction_refunded_amount(),
  public.enforce_transaction_status_transition(),
  public.prevent_self_role_escalation()
from public, anon, authenticated;
