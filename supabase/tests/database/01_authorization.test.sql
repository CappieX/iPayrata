-- Test: 01_authorization
-- Proves the multi-tenant authorization model at the database layer (AC-02, AC-13):
--
--   1. tenant scope is resolved from merchant_memberships at query time;
--   2. Merchant A cannot READ Merchant B rows;
--   3. Merchant A cannot WRITE (update/insert/delete) Merchant B rows;
--   4. provider credentials are isolated per merchant and role-gated (owner/admin);
--   5. revoking a membership removes access immediately for the same session;
--   6. a user can never change their own membership role (no self-escalation);
--   7. platform authority requires an explicit public.platform_admins row.
--
-- Fixtures are created as the table owner (RLS bypassed), then every assertion is
-- executed with `set local role authenticated` + request JWT claims, i.e. exactly
-- the way the Data API would reach the database. Everything is rolled back.

begin;

create extension if not exists pgtap with schema extensions;
set local search_path to public, extensions;

-- Run a statement and return its SQLSTATE ('00000' on success). More robust than
-- matching exception text, which embeds dynamic values.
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

-- Impersonate a user the same way PostgREST does: the JWT `sub` claim is the only
-- thing the database is trusted with; everything else is re-derived from tables.
create function pg_temp.authenticate(uid uuid)
returns void
language plpgsql
as $$
begin
  perform set_config('request.jwt.claims', json_build_object('sub', uid, 'role', 'authenticated')::text, true);
  perform set_config('request.jwt.claim.sub', uid::text, true);
end;
$$;

select plan(22);

-- ===========================================================================
-- Fixtures
-- ===========================================================================
-- users:
--   1111...  User A - owner of Merchant A
--   2222...  User B - owner of Merchant B
--   3333...  User C - viewer of Merchant A (used for viewer + revocation tests)
--   9999...  Platform administrator (no merchant membership at all)
insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('11111111-0000-0000-0000-000000000001','00000000-0000-0000-0000-000000000000','authenticated','authenticated','a@test.local', extensions.crypt('x', extensions.gen_salt('bf')), now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('22222222-0000-0000-0000-000000000002','00000000-0000-0000-0000-000000000000','authenticated','authenticated','b@test.local', extensions.crypt('x', extensions.gen_salt('bf')), now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('33333333-0000-0000-0000-000000000003','00000000-0000-0000-0000-000000000000','authenticated','authenticated','c@test.local', extensions.crypt('x', extensions.gen_salt('bf')), now(), '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('99999999-0000-0000-0000-000000000009','00000000-0000-0000-0000-000000000000','authenticated','authenticated','p@test.local', extensions.crypt('x', extensions.gen_salt('bf')), now(), '{}'::jsonb, '{}'::jsonb, now(), now())
on conflict (id) do nothing;

insert into public.users (id, email, full_name) values
  ('11111111-0000-0000-0000-000000000001','a@test.local','User A'),
  ('22222222-0000-0000-0000-000000000002','b@test.local','User B'),
  ('33333333-0000-0000-0000-000000000003','c@test.local','User C'),
  ('99999999-0000-0000-0000-000000000009','p@test.local','Platform Admin')
on conflict (id) do nothing;

insert into public.merchants (id, legal_name, country, contact_email, settlement_currency, approval_status) values
  ('aaaaaaaa-0000-0000-0000-00000000000a','Merchant A','IT','a@test.local','EUR','approved'),
  ('bbbbbbbb-0000-0000-0000-00000000000b','Merchant B','IT','b@test.local','EUR','approved')
on conflict (id) do nothing;

insert into public.merchant_memberships (merchant_id, user_id, role, status, joined_at) values
  ('aaaaaaaa-0000-0000-0000-00000000000a','11111111-0000-0000-0000-000000000001','owner','active', now()),
  ('bbbbbbbb-0000-0000-0000-00000000000b','22222222-0000-0000-0000-000000000002','owner','active', now()),
  ('aaaaaaaa-0000-0000-0000-00000000000a','33333333-0000-0000-0000-000000000003','viewer','active', now())
on conflict (merchant_id, user_id) do nothing;

insert into public.platform_admins (user_id, notes)
values ('99999999-0000-0000-0000-000000000009','test platform administrator')
on conflict (user_id) do nothing;

insert into public.transactions (id, merchant_id, idempotency_key, reference, amount_minor, currency, status) values
  ('a1000000-0000-0000-0000-00000000000a','aaaaaaaa-0000-0000-0000-00000000000a','txn-key-a','A-1',1000,'EUR','initiated'),
  ('b1000000-0000-0000-0000-00000000000b','bbbbbbbb-0000-0000-0000-00000000000b','txn-key-b','B-1',2000,'EUR','initiated')
on conflict (id) do nothing;

insert into public.provider_credentials (id, merchant_id, provider, environment, vault_secret_id, key_hint) values
  ('a2000000-0000-0000-0000-0000000000aa','aaaaaaaa-0000-0000-0000-00000000000a','klarna','sandbox','c0000000-0000-0000-0000-0000000000aa','sk_test_...A'),
  ('b2000000-0000-0000-0000-0000000000bb','bbbbbbbb-0000-0000-0000-00000000000b','klarna','sandbox','c0000000-0000-0000-0000-0000000000bb','sk_test_...B')
on conflict (id) do nothing;

-- ===========================================================================
-- One authenticated session, identity switched via pg_temp.authenticate()
-- ===========================================================================
set local role authenticated;

-- ---------------------------------------------------------------------------
-- 1. tenant scope resolves from merchant_memberships (never a bare claim)
-- ---------------------------------------------------------------------------
select pg_temp.authenticate('11111111-0000-0000-0000-000000000001');

select is(
  array(select m from private.fn_current_merchant_ids() as m),
  array['aaaaaaaa-0000-0000-0000-00000000000a']::uuid[],
  'fn_current_merchant_ids() returns exactly the merchants where the user has an active membership'
);

select is(
  private.fn_has_merchant_role('aaaaaaaa-0000-0000-0000-00000000000a', array['owner']::public.merchant_role[]),
  true,
  'fn_has_merchant_role() is true for an active owner'
);

select is(
  private.is_platform_admin(),
  false,
  'is_platform_admin() is false for a regular merchant owner'
);

-- ---------------------------------------------------------------------------
-- 2. cross-merchant READ denial
-- ---------------------------------------------------------------------------
select is(
  (select count(*) from public.transactions where merchant_id = 'aaaaaaaa-0000-0000-0000-00000000000a'),
  1::bigint,
  'Merchant A member can read Merchant A transactions'
);

select is_empty(
  $$ select id from public.transactions where merchant_id = 'bbbbbbbb-0000-0000-0000-00000000000b' $$,
  'Merchant A cannot read Merchant B transactions'
);

select is_empty(
  $$ select id from public.transactions where id = 'b1000000-0000-0000-0000-00000000000b' $$,
  'Merchant A cannot read a specific Merchant B transaction by id'
);

-- ---------------------------------------------------------------------------
-- 3. cross-merchant WRITE denial
-- ---------------------------------------------------------------------------
select is_empty(
  $$ update public.transactions set description = 'tampered' where merchant_id = 'bbbbbbbb-0000-0000-0000-00000000000b' returning id $$,
  'Merchant A cannot update Merchant B transactions'
);

select is(
  pg_temp.expect_sqlstate($$ insert into public.transactions (merchant_id, idempotency_key, reference, amount_minor, currency) values ('bbbbbbbb-0000-0000-0000-00000000000b','cross-tenant-key','X',100,'EUR') $$),
  '42501',
  'Merchant A cannot insert a transaction owned by Merchant B (RLS WITH CHECK)'
);

select is_empty(
  $$ delete from public.transactions where merchant_id = 'bbbbbbbb-0000-0000-0000-00000000000b' returning id $$,
  'Merchant A cannot delete Merchant B transactions'
);

-- ---------------------------------------------------------------------------
-- 4. provider-credential isolation (per merchant AND per role)
-- ---------------------------------------------------------------------------
select is(
  (select count(*) from public.provider_credentials where merchant_id = 'aaaaaaaa-0000-0000-0000-00000000000a'),
  1::bigint,
  'a merchant owner can read their own provider credentials'
);

select is_empty(
  $$ select id from public.provider_credentials where merchant_id = 'bbbbbbbb-0000-0000-0000-00000000000b' $$,
  'Merchant A cannot read Merchant B provider credentials'
);

select pg_temp.authenticate('33333333-0000-0000-0000-000000000003');
select is_empty(
  $$ select id from public.provider_credentials where merchant_id = 'aaaaaaaa-0000-0000-0000-00000000000a' $$,
  'a viewer cannot read provider credentials even inside their own merchant'
);

select pg_temp.authenticate('22222222-0000-0000-0000-000000000002');
select is(
  (select count(*) from public.provider_credentials where merchant_id = 'bbbbbbbb-0000-0000-0000-00000000000b'),
  1::bigint,
  'Merchant B owner can read their own provider credentials'
);

-- ---------------------------------------------------------------------------
-- 5. a revoked membership loses access immediately
-- ---------------------------------------------------------------------------
select pg_temp.authenticate('33333333-0000-0000-0000-000000000003');
select is(
  (select count(*) from public.transactions where merchant_id = 'aaaaaaaa-0000-0000-0000-00000000000a'),
  1::bigint,
  'a member can read Merchant A transactions while the membership is active'
);

reset role;
update public.merchant_memberships
   set status = 'revoked', revoked_at = now()
 where merchant_id = 'aaaaaaaa-0000-0000-0000-00000000000a'
   and user_id     = '33333333-0000-0000-0000-000000000003';

set local role authenticated;
select pg_temp.authenticate('33333333-0000-0000-0000-000000000003');
select is_empty(
  $$ select id from public.transactions where merchant_id = 'aaaaaaaa-0000-0000-0000-00000000000a' $$,
  'access is lost immediately after the membership is revoked, in the same session'
);

-- ---------------------------------------------------------------------------
-- 6. no self role-escalation
-- ---------------------------------------------------------------------------
-- User A is owner of Merchant A, so RLS permits the update. The only thing that
-- can block a self role-change is the merchant_memberships trigger.
select pg_temp.authenticate('11111111-0000-0000-0000-000000000001');
select is(
  pg_temp.expect_sqlstate($$ update public.merchant_memberships set role = 'admin' where merchant_id = 'aaaaaaaa-0000-0000-0000-00000000000a' and user_id = '11111111-0000-0000-0000-000000000001' $$),
  '42501',
  'a user cannot change their own membership role'
);

select is(
  pg_temp.expect_sqlstate($$ update public.merchant_memberships set role = 'operator' where merchant_id = 'aaaaaaaa-0000-0000-0000-00000000000a' and user_id = '33333333-0000-0000-0000-000000000003' $$),
  '00000',
  'an owner can still change another member''s role'
);

-- ---------------------------------------------------------------------------
-- 7. platform authority requires an explicit allow-list row
-- ---------------------------------------------------------------------------
select is(
  (select count(*) from public.merchants),
  1::bigint,
  'a regular merchant owner sees only their own merchant'
);

select is(
  (select count(*) from public.platform_admins),
  0::bigint,
  'a non-platform-admin cannot see the platform_admins allow-list'
);

select pg_temp.authenticate('99999999-0000-0000-0000-000000000009');
select is(
  private.is_platform_admin(),
  true,
  'is_platform_admin() is true for an explicit platform administrator'
);

select is(
  (select count(*) from public.merchants),
  2::bigint,
  'a platform administrator can see every merchant'
);

select is(
  (select count(*) from public.transactions where merchant_id = 'bbbbbbbb-0000-0000-0000-00000000000b'),
  1::bigint,
  'a platform administrator can read another merchant''s transactions'
);

select * from finish();
rollback;
