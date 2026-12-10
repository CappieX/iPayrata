-- Migration: record_transition_rpc
-- Purpose:  One atomic primitive for a transaction state change.
--
-- The transaction engine (packages/payments/src/engine.ts) is persistence
-- agnostic: it calls TransactionStore.recordTransition once per status change and
-- documents the contract that the status change and the append-only
-- transaction_events row are written *together*, so a transition can never be
-- observed without its event.
--
-- PostgREST cannot express two statements in one transaction, so honouring that
-- contract needs a single routine. This function is it: it moves the transaction
-- (status + provider + current attempt pointer) and appends the event in one
-- transaction, under a row lock so concurrent transitions on the same
-- transaction serialise instead of interleaving.
--
-- It is SECURITY INVOKER on purpose: the caller's own client does the work, so
-- RLS decides whether the caller may touch this merchant's rows — the same
-- transactions_update / transaction_events_insert policies that guard a direct
-- write. The M3 status-transition trigger still fires on the UPDATE, so an
-- illegal transition is refused by the database even if the application asks for
-- one.
--
-- captured_amount_minor is set to amount_minor when the new status is 'captured'
-- (the trigger already forbids a second capture). Capture via a provider webhook
-- is M10; this keeps a captured transaction internally consistent until then.

create or replace function public.record_transaction_transition(
  p_transaction_id     uuid,
  p_previous_status    public.transaction_status,
  p_new_status         public.transaction_status,
  p_provider           public.payment_provider,
  p_attempt_id         uuid,
  p_current_attempt_id uuid,
  p_actor_type         text,
  p_actor_user_id      uuid,
  p_reason             text,
  p_metadata           jsonb
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_merchant uuid;
begin
  -- Lock the row so two transitions on the same transaction cannot race.
  select merchant_id
    into v_merchant
  from public.transactions
  where id = p_transaction_id
  for update;

  if not found then
    raise exception 'transaction % does not exist', p_transaction_id
      using errcode = '23503';
  end if;

  update public.transactions
    set status = p_new_status,
        provider = coalesce(p_provider, provider),
        current_attempt_id = coalesce(p_current_attempt_id, current_attempt_id),
        captured_amount_minor = case
          when p_new_status = 'captured' then amount_minor
          else captured_amount_minor
        end
  where id = p_transaction_id;

  -- p_previous_status is what the engine observed; the creation event passes
  -- NULL (the row was inserted already in 'initiated'). The trigger above
  -- validates the *actual* row transition regardless.
  insert into public.transaction_events (
    transaction_id, merchant_id, attempt_id, previous_status, new_status,
    actor_type, actor_user_id, provider, reason, metadata
  )
  values (
    p_transaction_id, v_merchant, p_attempt_id, p_previous_status, p_new_status,
    p_actor_type, p_actor_user_id, p_provider, p_reason,
    coalesce(p_metadata, '{}'::jsonb)
  );
end;
$$;

grant execute on function public.record_transaction_transition(
  uuid, public.transaction_status, public.transaction_status, public.payment_provider,
  uuid, uuid, text, uuid, text, jsonb
) to authenticated;

revoke execute on function public.record_transaction_transition(
  uuid, public.transaction_status, public.transaction_status, public.payment_provider,
  uuid, uuid, text, uuid, text, jsonb
) from public, anon;
