-- Test: 02_integrity
-- Proves the integrity rules that the migrations push into the DATABASE layer
-- (not just application code):
--
--   * UNIQUE (merchant_id, idempotency_key)          on transactions
--   * UNIQUE (provider, provider_event_id)           on webhook_events
--   * UNIQUE (transaction_id, attempt_number)        on transaction_attempts
--   * CHECK  (amount_minor > 0)                      on every monetary column
--   * refund-sum <= captured amount                  (trigger)
--   * transaction_events / audit_logs are append-only (trigger + revoked grants)
--   * the transaction status-transition graph is enforced (no re-capture)
--   * a child row cannot be attached to another merchant's transaction
--
-- These tests run as the table owner (RLS bypassed on purpose) so they exercise
-- the constraints and triggers themselves. All statements are rolled back.

begin;

create extension if not exists pgtap with schema extensions;
set local search_path to public, extensions;

create function pg_temp.expect_sqlstate(stmt text)
returns text
language plpgsql
as $$
begin
  execute stmt;
  return '00000';
exception when others then
  return sqlstate;
end;
$$;

select plan(21);

-- ===========================================================================
-- Fixtures: merchant C (rows under test) and merchant D (the "other" tenant)
-- ===========================================================================
insert into public.merchants (id, legal_name, country, contact_email, settlement_currency, approval_status) values
  ('cccccccc-0000-0000-0000-00000000000c','Integrity Merchant','IT','i@test.local','EUR','approved'),
  ('dddddddd-0000-0000-0000-00000000000d','Other Merchant','IT','o@test.local','EUR','approved')
on conflict (id) do nothing;

-- A working transaction used by the uniqueness / transition / append-only tests.
insert into public.transactions (id, merchant_id, idempotency_key, reference, amount_minor, currency, status)
values ('c1000000-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-00000000000c','dup-key','R-1',1000,'EUR','initiated');

-- ===========================================================================
-- 1. UNIQUE (merchant_id, idempotency_key) on transactions
-- ===========================================================================
select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency) values ('cccccccc-0000-0000-0000-00000000000c','dup-key','R-2',1000,'EUR') $$),
  '23505',
  'transactions idempotency_key is unique per merchant'
);

-- ===========================================================================
-- 2. CHECK (amount_minor > 0)
-- ===========================================================================
select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency) values ('cccccccc-0000-0000-0000-00000000000c','zero-amount','R-3',0,'EUR') $$),
  '23514',
  'transactions.amount_minor must be greater than zero'
);

-- ===========================================================================
-- 3. UNIQUE (transaction_id, attempt_number) + MAX_ATTEMPTS_PER_TRANSACTION
-- ===========================================================================
insert into public.transaction_attempts (id, transaction_id, merchant_id, attempt_number, provider, idempotency_key, amount_minor, currency)
values ('c2000000-0000-0000-0000-000000000001','c1000000-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-00000000000c',1,'klarna','att-key-1',1000,'EUR');

select is(
  pg_temp.expect_sqlstate($$ insert into public.transaction_attempts (transaction_id, merchant_id, attempt_number, provider, idempotency_key, amount_minor, currency) values ('c1000000-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-00000000000c',1,'klarna','att-key-2',1000,'EUR') $$),
  '23505',
  'transaction_attempts attempt_number is unique per transaction'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.transaction_attempts (transaction_id, merchant_id, attempt_number, provider, idempotency_key, amount_minor, currency) values ('c1000000-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-00000000000c',4,'klarna','att-key-4',1000,'EUR') $$),
  '23514',
  'transaction_attempts attempt_number is capped at MAX_ATTEMPTS_PER_TRANSACTION (3)'
);

-- ===========================================================================
-- 4. UNIQUE (provider, provider_event_id) on webhook_events
-- ===========================================================================
insert into public.webhook_events (provider, provider_event_id, event_type, payload)
values ('klarna','evt-1','payment.captured','{}'::jsonb);

select is(
  pg_temp.expect_sqlstate($$ insert into public.webhook_events (provider, provider_event_id, event_type, payload) values ('klarna','evt-1','payment.captured','{}'::jsonb) $$),
  '23505',
  'webhook_events (provider, provider_event_id) is unique (duplicate delivery rejected)'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.webhook_events (provider, provider_event_id, event_type, payload) values ('scalapay','evt-1','payment.captured','{}'::jsonb) $$),
  '00000',
  'the same provider_event_id under a different provider is allowed'
);

-- ===========================================================================
-- 5. refund sum <= captured amount (trigger) + refunded_amount sync
-- ===========================================================================
insert into public.transactions (id, merchant_id, idempotency_key, reference, amount_minor, captured_amount_minor, currency, status)
values ('c3000000-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-00000000000c','cap-key','R-4',10000,10000,'EUR','captured');

insert into public.refunds (transaction_id, merchant_id, provider, amount_minor, currency, status, idempotency_key)
values ('c3000000-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-00000000000c','klarna',6000,'EUR','succeeded','refund-1');

select is(
  (select refunded_amount_minor from public.transactions where id = 'c3000000-0000-0000-0000-000000000001'),
  6000::bigint,
  'a succeeded refund is reflected in transactions.refunded_amount_minor'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.refunds (transaction_id, merchant_id, provider, amount_minor, currency, status, idempotency_key) values ('c3000000-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-00000000000c','klarna',6000,'EUR','succeeded','refund-2') $$),
  '23514',
  'the sum of refunds can never exceed the captured amount'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.refunds (transaction_id, merchant_id, provider, amount_minor, currency, status, idempotency_key) values ('c3000000-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-00000000000c','klarna',6000,'EUR','failed','refund-3') $$),
  '00000',
  'a failed refund does not count against the captured amount'
);

-- ===========================================================================
-- 6. no re-capture (captured amount may not increase on a captured transaction)
-- ===========================================================================
insert into public.transactions (id, merchant_id, idempotency_key, reference, amount_minor, captured_amount_minor, currency, status)
values ('c4000000-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-00000000000c','recapture-key','R-5',10000,8000,'EUR','captured');

select is(
  pg_temp.expect_sqlstate($$ update public.transactions set captured_amount_minor = 9000 where id = 'c4000000-0000-0000-0000-000000000001' $$),
  '23514',
  'a captured transaction cannot increase its captured amount (no re-capture)'
);

-- ===========================================================================
-- 7. transaction status-transition graph
-- ===========================================================================
select is(
  pg_temp.expect_sqlstate($$ update public.transactions set status = 'captured' where id = 'c1000000-0000-0000-0000-000000000001' $$),
  '23514',
  'an illegal transaction status transition (initiated -> captured) is rejected'
);

select is(
  pg_temp.expect_sqlstate($$ update public.transactions set status = 'routing' where id = 'c1000000-0000-0000-0000-000000000001' $$),
  '00000',
  'a legal transition (initiated -> routing) is allowed'
);

-- ===========================================================================
-- 8. append-only transaction_events and audit_logs
-- ===========================================================================
insert into public.transaction_events (id, transaction_id, merchant_id, new_status, actor_type)
values ('c5000000-0000-0000-0000-000000000001','c1000000-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-00000000000c','initiated','system');

select is(
  pg_temp.expect_sqlstate($$ update public.transaction_events set reason = 'tampered' where id = 'c5000000-0000-0000-0000-000000000001' $$),
  '42501',
  'transaction_events is append-only: UPDATE is rejected'
);

select is(
  pg_temp.expect_sqlstate($$ delete from public.transaction_events where id = 'c5000000-0000-0000-0000-000000000001' $$),
  '42501',
  'transaction_events is append-only: DELETE is rejected'
);

insert into public.audit_logs (merchant_id, action)
values ('cccccccc-0000-0000-0000-00000000000c','test.action');

select is(
  pg_temp.expect_sqlstate($$ delete from public.audit_logs where action = 'test.action' $$),
  '42501',
  'audit_logs is append-only: DELETE is rejected'
);

-- ===========================================================================
-- 9. a child row cannot be attached to another merchant's transaction
-- ===========================================================================
select is(
  pg_temp.expect_sqlstate($$ insert into public.transaction_attempts (transaction_id, merchant_id, attempt_number, provider, idempotency_key, amount_minor, currency) values ('c1000000-0000-0000-0000-000000000001','dddddddd-0000-0000-0000-00000000000d',2,'klarna','att-cross',1000,'EUR') $$),
  '23514',
  'a child row cannot be attached to a transaction owned by another merchant'
);

-- ===========================================================================
-- 10. privilege-level defenses (belt & braces alongside the triggers/RLS)
-- ===========================================================================
select ok(
  not has_table_privilege('authenticated', 'public.transaction_events', 'UPDATE'),
  'authenticated has no UPDATE privilege on transaction_events'
);

select ok(
  not has_table_privilege('authenticated', 'public.transaction_events', 'DELETE'),
  'authenticated has no DELETE privilege on transaction_events'
);

select ok(
  not has_table_privilege('authenticated', 'public.audit_logs', 'UPDATE'),
  'authenticated has no UPDATE privilege on audit_logs'
);

select ok(
  not has_table_privilege('anon', 'public.transactions', 'SELECT'),
  'the anonymous role has no SELECT privilege on transactions'
);

-- ===========================================================================
-- 11. RLS is actually enabled on every table in the exposed schema
-- ===========================================================================
select ok(
  (select bool_and(c.relrowsecurity)
     from pg_catalog.pg_class c
     join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'),
  'row level security is enabled on every table in the public schema'
);

select * from finish();
rollback;
