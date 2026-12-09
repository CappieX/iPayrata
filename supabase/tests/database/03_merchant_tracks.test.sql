-- Test: 03_merchant_tracks
-- Proves the two-native-merchant-model integrity rules added by the
-- merchant_tracks / financial_model_integrity migrations:
--
--   * Track 1 (direct_orchestrator): merchant_payout_minor MUST be NULL
--     (Stripe Connect settles the payout; Payrata only tracks its fee).
--   * Track 2 (merchant_of_record): merchant_payout_minor MUST equal
--     net_amount_minor - payrata_fee_minor - reserve_amount_minor, i.e. it is
--     never computed on the gross amount, so VAT is never paid out.
--   * b2b_reverse_charge => vat_amount_minor = 0, and net + vat = gross.
--   * merchants.track may only be changed by a platform administrator.
--   * the rolling reserve hold/release lifecycle (immutable hold, terminal
--     release, database-stamped release timestamp).
--   * the VIES consultation log is append-only.
--
-- Runs as the table owner (RLS bypassed on purpose) so it exercises the
-- constraints and triggers themselves. Everything is rolled back.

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

-- Impersonate a user the same way PostgREST does, for the auth.uid()-sensitive
-- track-authority trigger.
create function pg_temp.authenticate(uid uuid)
returns void
language plpgsql
as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', uid::text, true);
end;
$$;

select plan(27);

-- ===========================================================================
-- Fixtures
--   T1 = a1...  direct_orchestrator  (Track 1)
--   T2 = a2...  merchant_of_record   (Track 2)
--   e   = eeee  direct_orchestrator  (track-authority tests)
-- ===========================================================================
insert into public.merchants (id, legal_name, country, contact_email, settlement_currency, approval_status, track) values
  ('a1a1a1a1-0000-0000-0000-0000000000a1','Track 1 Merchant','IT','t1@test.local','EUR','approved','direct_orchestrator'),
  ('a2a2a2a2-0000-0000-0000-0000000000a2','Track 2 Merchant','IT','t2@test.local','EUR','approved','merchant_of_record'),
  ('e0e0e0e0-0000-0000-0000-0000000000e0','Track Authority Merchant','IT','e@test.local','EUR','approved','direct_orchestrator')
on conflict (id) do nothing;

-- Platform administrator identity (auth.users -> public.users -> platform_admins)
insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values (
  '99999999-0000-0000-0000-000000000099','00000000-0000-0000-0000-000000000000','authenticated','authenticated',
  'pa@test.local', extensions.crypt('x', extensions.gen_salt('bf')), now(), '{}'::jsonb, '{}'::jsonb, now(), now()
) on conflict (id) do nothing;

insert into public.users (id, email, full_name)
values ('99999999-0000-0000-0000-000000000099','pa@test.local','Platform Admin')
on conflict (id) do nothing;

insert into public.platform_admins (user_id, notes)
values ('99999999-0000-0000-0000-000000000099','test platform administrator')
on conflict (user_id) do nothing;

-- A working Track 2 transaction used as the parent of the reserve/VIES rows.
insert into public.transactions (id, merchant_id, idempotency_key, reference, amount_minor, currency, status)
values ('a2000000-0000-0000-0000-000000000001','a2a2a2a2-0000-0000-0000-0000000000a2','t2-base','T2-1',10000,'EUR','initiated');

-- A second Track 2 transaction, owned by T2, used for the cross-merchant test.
insert into public.transactions (id, merchant_id, idempotency_key, reference, amount_minor, currency, status)
values ('a2000000-0000-0000-0000-000000000002','a2a2a2a2-0000-0000-0000-0000000000a2','t2-other','T2-2',10000,'EUR','initiated');

-- ===========================================================================
-- 1. Track 1 payout semantics
-- ===========================================================================
select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency, merchant_payout_minor) values ('a1a1a1a1-0000-0000-0000-0000000000a1','t1-bad','T1-A',1000,'EUR',100) $$),
  '23514',
  'Track 1 (direct_orchestrator): merchant_payout_minor must be NULL on insert'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (id, merchant_id, idempotency_key, reference, amount_minor, currency) values ('a1000000-0000-0000-0000-000000000001','a1a1a1a1-0000-0000-0000-0000000000a1','t1-ok','T1-B',1000,'EUR') $$),
  '00000',
  'Track 1: a transaction with a NULL merchant_payout_minor is accepted'
);

select is(
  pg_temp.expect_sqlstate($$ update public.transactions set merchant_payout_minor = 50 where id = 'a1000000-0000-0000-0000-000000000001' $$),
  '23514',
  'Track 1: merchant_payout_minor cannot be set by a later update'
);

-- ===========================================================================
-- 2. Track 2 payout is net - fee - reserve, never on gross VAT
-- ===========================================================================
-- gross 10000 = net 8000 + VAT 2000; correct payout = 8000 - 500 - 0 = 7500.
select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency, vat_treatment, net_amount_minor, vat_amount_minor, payrata_fee_minor, reserve_amount_minor, merchant_payout_minor) values ('a2a2a2a2-0000-0000-0000-0000000000a2','t2-ok','T2-C',10000,'EUR','b2c_standard',8000,2000,500,0,7500) $$),
  '00000',
  'Track 2: payout = net - fee - reserve is accepted'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency, vat_treatment, net_amount_minor, vat_amount_minor, payrata_fee_minor, reserve_amount_minor, merchant_payout_minor) values ('a2a2a2a2-0000-0000-0000-0000000000a2','t2-off','T2-D',10000,'EUR','b2c_standard',8000,2000,500,0,7499) $$),
  '23514',
  'Track 2: a payout that is not exactly net - fee - reserve is rejected'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency, vat_treatment, net_amount_minor, vat_amount_minor, payrata_fee_minor, reserve_amount_minor, merchant_payout_minor) values ('a2a2a2a2-0000-0000-0000-0000000000a2','t2-gross','T2-E',10000,'EUR','b2c_standard',8000,2000,500,0,9500) $$),
  '23514',
  'Track 2: payout computed on the GROSS amount (VAT included) is rejected'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency, vat_treatment, net_amount_minor, vat_amount_minor, payrata_fee_minor, reserve_amount_minor, merchant_payout_minor) values ('a2a2a2a2-0000-0000-0000-0000000000a2','t2-nonet','T2-F',10000,'EUR','b2c_standard',8000,2000,500,0,null) $$),
  '23514',
  'Track 2: a money breakdown with no payout is rejected (the breakdown is atomic)'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency, merchant_payout_minor) values ('a2a2a2a2-0000-0000-0000-0000000000a2','t2-nopayout','T2-G',10000,'EUR',1000) $$),
  '23514',
  'Track 2: a payout without a net amount / fee is rejected'
);

-- ===========================================================================
-- 3. VAT treatment rules
-- ===========================================================================
select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency, vat_treatment, net_amount_minor, vat_amount_minor, payrata_fee_minor, reserve_amount_minor, merchant_payout_minor) values ('a2a2a2a2-0000-0000-0000-0000000000a2','t2-rc-bad','T2-H',10000,'EUR','b2b_reverse_charge',9500,500,300,0,9200) $$),
  '23514',
  'b2b_reverse_charge with a non-zero VAT amount is rejected'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency, vat_treatment, net_amount_minor, vat_amount_minor, payrata_fee_minor, reserve_amount_minor, merchant_payout_minor) values ('a2a2a2a2-0000-0000-0000-0000000000a2','t2-rc-ok','T2-I',10000,'EUR','b2b_reverse_charge',10000,0,300,0,9700) $$),
  '00000',
  'b2b_reverse_charge with zero VAT is accepted and the payout excludes VAT'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency, vat_treatment, net_amount_minor, vat_amount_minor, payrata_fee_minor, reserve_amount_minor, merchant_payout_minor) values ('a2a2a2a2-0000-0000-0000-0000000000a2','t2-split','T2-J',10000,'EUR','b2c_standard',8000,3000,500,0,7500) $$),
  '23514',
  'net_amount_minor + vat_amount_minor must equal the gross amount'
);

-- ===========================================================================
-- 4. merchants.track is a platform-admin-only decision
-- ===========================================================================
select pg_temp.authenticate('11111111-1111-1111-1111-111111111111');

select is(
  pg_temp.expect_sqlstate($$ update public.merchants set track = 'merchant_of_record' where id = 'e0e0e0e0-0000-0000-0000-0000000000e0' $$),
  '42501',
  'a non-platform-admin cannot change merchants.track'
);

select pg_temp.authenticate('99999999-0000-0000-0000-000000000099');

select is(
  pg_temp.expect_sqlstate($$ update public.merchants set track = 'merchant_of_record' where id = 'e0e0e0e0-0000-0000-0000-0000000000e0' $$),
  '00000',
  'a platform administrator can change merchants.track'
);

-- Reset the impersonation so the remaining (owner-context) tests are clean.
select set_config('request.jwt.claims', '', true);
select set_config('request.jwt.claim.sub', '', true);

-- ===========================================================================
-- 5. rolling-reserve hold/release lifecycle
-- ===========================================================================
select is(
  pg_temp.expect_sqlstate($$ insert into public.merchant_reserves (id, merchant_id, transaction_id, currency, percentage, amount_minor, release_scheduled_at) values ('a3000000-0000-0000-0000-000000000001','a2a2a2a2-0000-0000-0000-0000000000a2','a2000000-0000-0000-0000-000000000001','EUR',5.00,400, now() + interval '30 days') $$),
  '00000',
  'a reserve can be held against a transaction'
);

select is(
  pg_temp.expect_sqlstate($$ update public.merchant_reserves set status = 'released' where id = 'a3000000-0000-0000-0000-000000000001' $$),
  '00000',
  'a held reserve can be released'
);

select isnt(
  (select released_at from public.merchant_reserves where id = 'a3000000-0000-0000-0000-000000000001'),
  null,
  'releasing a reserve stamps released_at in the database'
);

select is(
  pg_temp.expect_sqlstate($$ update public.merchant_reserves set released_at = now() + interval '1 day' where id = 'a3000000-0000-0000-0000-000000000001' $$),
  '23514',
  'released_at is immutable once a reserve is released'
);

select is(
  pg_temp.expect_sqlstate($$ update public.merchant_reserves set status = 'held' where id = 'a3000000-0000-0000-0000-000000000001' $$),
  '23514',
  'a released reserve is terminal (cannot return to held)'
);

select is(
  pg_temp.expect_sqlstate($$ update public.merchant_reserves set amount_minor = 999 where id = 'a3000000-0000-0000-0000-000000000001' $$),
  '23514',
  'a reserve hold is immutable (amount cannot change)'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.merchant_reserves (merchant_id, currency, percentage, amount_minor, release_scheduled_at) values ('a2a2a2a2-0000-0000-0000-0000000000a2','EUR',5.00,400, now() - interval '1 day') $$),
  '23514',
  'a reserve release cannot be scheduled before it is held'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.merchant_reserves (merchant_id, transaction_id, currency, percentage, amount_minor, release_scheduled_at) values ('a1a1a1a1-0000-0000-0000-0000000000a1','a2000000-0000-0000-0000-000000000002','EUR',5.00,400, now() + interval '30 days') $$),
  '23514',
  'a reserve cannot be attached to another merchant''s transaction'
);

-- ===========================================================================
-- 6. VIES consultation log is append-only
-- ===========================================================================
select is(
  pg_temp.expect_sqlstate($$ insert into public.vies_verifications (id, merchant_id, transaction_id, vat_id, country, is_valid, consultation_number) values ('a4000000-0000-0000-0000-000000000001','a2a2a2a2-0000-0000-0000-0000000000a2','a2000000-0000-0000-0000-000000000001','IT12345678901','IT', true, 'VIES-1') $$),
  '00000',
  'a VIES consultation can be recorded'
);

select is(
  pg_temp.expect_sqlstate($$ update public.vies_verifications set is_valid = false where id = 'a4000000-0000-0000-0000-000000000001' $$),
  '42501',
  'vies_verifications is append-only: UPDATE is rejected'
);

select is(
  pg_temp.expect_sqlstate($$ delete from public.vies_verifications where id = 'a4000000-0000-0000-0000-000000000001' $$),
  '42501',
  'vies_verifications is append-only: DELETE is rejected'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.vies_verifications (merchant_id, transaction_id, vat_id, country, is_valid, consultation_number) values ('a2a2a2a2-0000-0000-0000-0000000000a2','a2000000-0000-0000-0000-000000000001','IT12345678901','IT', true, 'VIES-1') $$),
  '23505',
  'a VIES consultation_number cannot be recorded twice'
);

-- ===========================================================================
-- 7. privilege-level defenses for the new tables
-- ===========================================================================
select ok(
  not has_table_privilege('authenticated', 'public.vies_verifications', 'UPDATE'),
  'authenticated has no UPDATE privilege on vies_verifications'
);

select ok(
  not has_table_privilege('authenticated', 'public.merchant_reserves', 'INSERT'),
  'authenticated has no INSERT privilege on merchant_reserves (ledger is engine-written)'
);

select * from finish();
rollback;
