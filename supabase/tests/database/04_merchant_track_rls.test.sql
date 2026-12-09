-- Test: 04_merchant_track_rls
-- Proves the tenant-isolation model for the tables introduced by the
-- merchant_tracks migration, exactly as the Data API would reach them
-- (`set local role authenticated` + request JWT claims):
--
--   * the new tables have RLS enabled;
--   * Merchant A cannot read Merchant B rows of any of them;
--   * the rolling-reserve ledger is read-only to tenant members;
--   * the VIES log is append-only (no UPDATE, and INSERT is tenant-scoped);
--   * the connected-account linkage is role-gated to owner/admin.
--
-- Fixtures are created as the table owner (RLS bypassed); every assertion runs
-- as `authenticated`. Everything is rolled back.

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

create function pg_temp.authenticate(uid uuid)
returns void
language plpgsql
as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', uid::text, true);
end;
$$;

select plan(15);

-- ===========================================================================
-- Fixtures
--   A = aa...  owner  of Merchant A
--   V = cc...  viewer of Merchant A
--   B = bb...  owner  of Merchant B
-- ===========================================================================
insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
) values
  ('aa111111-0000-0000-0000-0000000000aa','00000000-0000-0000-0000-000000000000','authenticated','authenticated','a@lrls.test', extensions.crypt('x', extensions.gen_salt('bf')), now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('bb111111-0000-0000-0000-0000000000bb','00000000-0000-0000-0000-000000000000','authenticated','authenticated','b@lrls.test', extensions.crypt('x', extensions.gen_salt('bf')), now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('cc111111-0000-0000-0000-0000000000cc','00000000-0000-0000-0000-000000000000','authenticated','authenticated','v@lrls.test', extensions.crypt('x', extensions.gen_salt('bf')), now(), '{}'::jsonb, '{}'::jsonb, now(), now())
on conflict (id) do nothing;

insert into public.users (id, email, full_name) values
  ('aa111111-0000-0000-0000-0000000000aa','a@lrls.test','Owner A'),
  ('bb111111-0000-0000-0000-0000000000bb','b@lrls.test','Owner B'),
  ('cc111111-0000-0000-0000-0000000000cc','v@lrls.test','Viewer A')
on conflict (id) do nothing;

insert into public.merchants (id, legal_name, country, contact_email, settlement_currency, approval_status, track) values
  ('a1a1a1a1-1111-0000-0000-0000000000a1','Merchant A','IT','a@lrls.test','EUR','approved','direct_orchestrator'),
  ('b1b1b1b1-1111-0000-0000-0000000000b1','Merchant B','IT','b@lrls.test','EUR','approved','merchant_of_record')
on conflict (id) do nothing;

insert into public.merchant_memberships (merchant_id, user_id, role, status, joined_at) values
  ('a1a1a1a1-1111-0000-0000-0000000000a1','aa111111-0000-0000-0000-0000000000aa','owner','active', now()),
  ('a1a1a1a1-1111-0000-0000-0000000000a1','cc111111-0000-0000-0000-0000000000cc','viewer','active', now()),
  ('b1b1b1b1-1111-0000-0000-0000000000b1','bb111111-0000-0000-0000-0000000000bb','owner','active', now())
on conflict (merchant_id, user_id) do nothing;

insert into public.transactions (id, merchant_id, idempotency_key, reference, amount_minor, currency, status) values
  ('aaaa0000-0000-0000-0000-0000000000a1','a1a1a1a1-1111-0000-0000-0000000000a1','lrls-a','A-1',1000,'EUR','initiated'),
  ('bbbb0000-0000-0000-0000-0000000000b1','b1b1b1b1-1111-0000-0000-0000000000b1','lrls-b','B-1',2000,'EUR','initiated')
on conflict (id) do nothing;

insert into public.merchant_reserves (id, merchant_id, transaction_id, currency, percentage, amount_minor, release_scheduled_at) values
  ('a3000000-1111-0000-0000-0000000000a1','a1a1a1a1-1111-0000-0000-0000000000a1','aaaa0000-0000-0000-0000-0000000000a1','EUR',5.00,50, now() + interval '30 days'),
  ('b3000000-1111-0000-0000-0000000000b1','b1b1b1b1-1111-0000-0000-0000000000b1','bbbb0000-0000-0000-0000-0000000000b1','EUR',5.00,100, now() + interval '30 days')
on conflict (id) do nothing;

insert into public.vies_verifications (id, merchant_id, transaction_id, vat_id, country, is_valid, consultation_number) values
  ('a4000000-1111-0000-0000-0000000000a1','a1a1a1a1-1111-0000-0000-0000000000a1','aaaa0000-0000-0000-0000-0000000000a1','IT11111111111','IT', true, 'LR-1'),
  ('b4000000-1111-0000-0000-0000000000b1','b1b1b1b1-1111-0000-0000-0000000000b1','bbbb0000-0000-0000-0000-0000000000b1','IT22222222222','IT', true, 'LR-2')
on conflict (id) do nothing;

insert into public.merchant_stripe_accounts (id, merchant_id, environment, stripe_account_id, account_type) values
  ('a5000000-1111-0000-0000-0000000000a1','a1a1a1a1-1111-0000-0000-0000000000a1','sandbox','acct_lrls_a','express'),
  ('b5000000-1111-0000-0000-0000000000b1','b1b1b1b1-1111-0000-0000-0000000000b1','sandbox','acct_lrls_b','express')
on conflict (id) do nothing;

-- ===========================================================================
-- One authenticated session, identity switched via pg_temp.authenticate()
-- ===========================================================================
set local role authenticated;
select pg_temp.authenticate('aa111111-0000-0000-0000-0000000000aa');

-- ---------------------------------------------------------------------------
-- 1. cross-merchant READ denial on the new tables
-- ---------------------------------------------------------------------------
select is(
  (select count(*) from public.merchant_reserves where merchant_id = 'a1a1a1a1-1111-0000-0000-0000000000a1'),
  1::bigint,
  'Merchant A member can read Merchant A reserves'
);

select is_empty(
  $$ select id from public.merchant_reserves where merchant_id = 'b1b1b1b1-1111-0000-0000-0000000000b1' $$,
  'Merchant A cannot read Merchant B reserves'
);

select is(
  (select count(*) from public.vies_verifications where merchant_id = 'a1a1a1a1-1111-0000-0000-0000000000a1'),
  1::bigint,
  'Merchant A member can read Merchant A VIES consultations'
);

select is_empty(
  $$ select id from public.vies_verifications where merchant_id = 'b1b1b1b1-1111-0000-0000-0000000000b1' $$,
  'Merchant A cannot read Merchant B VIES consultations'
);

select is(
  (select count(*) from public.merchant_stripe_accounts where merchant_id = 'a1a1a1a1-1111-0000-0000-0000000000a1'),
  1::bigint,
  'a merchant owner can read their own connected Stripe account'
);

select is_empty(
  $$ select id from public.merchant_stripe_accounts where merchant_id = 'b1b1b1b1-1111-0000-0000-0000000000b1' $$,
  'Merchant A cannot read Merchant B connected Stripe account'
);

-- ---------------------------------------------------------------------------
-- 2. the reserve ledger is read-only to tenant members
-- ---------------------------------------------------------------------------
select is(
  pg_temp.expect_sqlstate($$ insert into public.merchant_reserves (merchant_id, currency, percentage, amount_minor, release_scheduled_at) values ('a1a1a1a1-1111-0000-0000-0000000000a1','EUR',5.00,10, now() + interval '30 days') $$),
  '42501',
  'a tenant member has no INSERT privilege on the reserve ledger'
);

select is(
  pg_temp.expect_sqlstate($$ update public.merchant_reserves set notes = 'tampered' where id = 'a3000000-1111-0000-0000-0000000000a1' $$),
  '42501',
  'a tenant member has no UPDATE privilege on the reserve ledger'
);

-- ---------------------------------------------------------------------------
-- 3. the VIES log is append-only and tenant-scoped on insert
-- ---------------------------------------------------------------------------
select is(
  pg_temp.expect_sqlstate($$ insert into public.vies_verifications (merchant_id, transaction_id, vat_id, country, is_valid, consultation_number) values ('a1a1a1a1-1111-0000-0000-0000000000a1','aaaa0000-0000-0000-0000-0000000000a1','IT33333333333','IT', true, 'LR-3') $$),
  '00000',
  'a member can append a VIES consultation for their own transaction'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.vies_verifications (merchant_id, transaction_id, vat_id, country, is_valid, consultation_number) values ('b1b1b1b1-1111-0000-0000-0000000000b1','bbbb0000-0000-0000-0000-0000000000b1','IT44444444444','IT', true, 'LR-4') $$),
  '42501',
  'a member cannot append a VIES consultation for another merchant (RLS WITH CHECK)'
);

select is(
  pg_temp.expect_sqlstate($$ update public.vies_verifications set is_valid = false where id = 'a4000000-1111-0000-0000-0000000000a1' $$),
  '42501',
  'a tenant member has no UPDATE privilege on the VIES log'
);

-- ---------------------------------------------------------------------------
-- 4. the connected-account linkage is role-gated (viewer denied)
-- ---------------------------------------------------------------------------
select pg_temp.authenticate('cc111111-0000-0000-0000-0000000000cc');
select is_empty(
  $$ select id from public.merchant_stripe_accounts where merchant_id = 'a1a1a1a1-1111-0000-0000-0000000000a1' $$,
  'a viewer cannot read the merchant''s connected Stripe account'
);

-- ---------------------------------------------------------------------------
-- 5. RLS is enabled on the new tables
-- ---------------------------------------------------------------------------
select ok(
  (select relrowsecurity from pg_catalog.pg_class c
     join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'merchant_stripe_accounts'),
  'row level security is enabled on merchant_stripe_accounts'
);

select ok(
  (select relrowsecurity from pg_catalog.pg_class c
     join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'merchant_reserves'),
  'row level security is enabled on merchant_reserves'
);

select ok(
  (select relrowsecurity from pg_catalog.pg_class c
     join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relname = 'vies_verifications'),
  'row level security is enabled on vies_verifications'
);

select * from finish();
rollback;
