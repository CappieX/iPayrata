-- seed.sql
-- Local development seed data. Executed by `supabase db reset` / `supabase db seed`.
-- It is NOT applied to production (seeding is a local/`db reset` step).
--
-- Creates two demo merchants with an owner each, an explicit platform
-- administrator, provider configuration, a payment link and a few transactions
-- (one captured with a partial refund, one initiated) so the RLS behaviour can be
-- explored by hand. All demo users share the password `password123`.

-- ---------------------------------------------------------------------------
-- Demo auth users
-- ---------------------------------------------------------------------------
insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  raw_app_meta_data, raw_user_meta_data, created_at, updated_at
)
values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'owner@acme.test',
   extensions.crypt('password123', extensions.gen_salt('bf')), now(),
   '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'owner@globex.test',
   extensions.crypt('password123', extensions.gen_salt('bf')), now(),
   '{}'::jsonb, '{}'::jsonb, now(), now()),
  ('99999999-9999-9999-9999-999999999999', '00000000-0000-0000-0000-000000000000',
   'authenticated', 'authenticated', 'platform@payrata.test',
   extensions.crypt('password123', extensions.gen_salt('bf')), now(),
   '{}'::jsonb, '{}'::jsonb, now(), now())
on conflict (id) do nothing;

insert into public.users (id, email, full_name)
values
  ('11111111-1111-1111-1111-111111111111', 'owner@acme.test', 'Acme Owner'),
  ('44444444-4444-4444-4444-444444444444', 'owner@globex.test', 'Globex Owner'),
  ('99999999-9999-9999-9999-999999999999', 'platform@payrata.test', 'Platform Admin')
on conflict (id) do nothing;

insert into public.platform_admins (user_id, notes)
values ('99999999-9999-9999-9999-999999999999', 'Seeded platform administrator')
on conflict (user_id) do nothing;

-- ---------------------------------------------------------------------------
-- Merchants and memberships
-- ---------------------------------------------------------------------------
insert into public.merchants (id, legal_name, trading_name, country, contact_email, settlement_currency, approval_status)
values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Acme Retail S.r.l.',   'Acme',   'IT', 'owner@acme.test',   'EUR', 'approved'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Globex Europe S.p.A.', 'Globex', 'IT', 'owner@globex.test', 'EUR', 'approved')
on conflict (id) do nothing;

insert into public.merchant_memberships (merchant_id, user_id, role, status, joined_at)
values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'owner', 'active', now()),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '44444444-4444-4444-4444-444444444444', 'owner', 'active', now())
on conflict (merchant_id, user_id) do nothing;

-- ---------------------------------------------------------------------------
-- Provider configuration
-- ---------------------------------------------------------------------------
insert into public.merchant_provider_configs (merchant_id, provider, environment, is_enabled, priority)
values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'klarna',   'sandbox', true, 10),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'scalapay', 'sandbox', true, 20),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'klarna',   'sandbox', true, 10)
on conflict (merchant_id, provider, environment) do nothing;

-- ---------------------------------------------------------------------------
-- Payment link + example transactions
-- ---------------------------------------------------------------------------
insert into public.payment_links (id, merchant_id, token, reference, amount_minor, currency, status, created_by)
values
  ('a0000000-0000-0000-0000-0000000000aa', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   'demo-acme-link', 'ACME-DEMO', 10500, 'EUR', 'active', '11111111-1111-1111-1111-111111111111')
on conflict (id) do nothing;

insert into public.transactions (
  id, merchant_id, payment_link_id, idempotency_key, reference, description,
  amount_minor, currency, captured_amount_minor, status, provider
)
values
  ('a1111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   'a0000000-0000-0000-0000-0000000000aa', 'seed-acme-captured', 'ACME-0001',
   'Seeded captured payment', 10500, 'EUR', 10500, 'captured', 'klarna'),
  ('a1111111-1111-1111-1111-111111111112', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   'a0000000-0000-0000-0000-0000000000aa', 'seed-acme-initiated', 'ACME-0002',
   'Seeded initiated payment', 4200, 'EUR', 0, 'initiated', null)
on conflict (id) do nothing;

insert into public.transaction_events (
  transaction_id, merchant_id, previous_status, new_status, actor_type, provider, reason
)
values
  ('a1111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', null,        'initiated', 'system', null,     'seed'),
  ('a1111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'initiated', 'captured',  'system', 'klarna', 'seed');

-- Partial refund; the sync trigger sets transactions.refunded_amount_minor = 2500.
insert into public.refunds (
  transaction_id, merchant_id, provider, amount_minor, currency, status, idempotency_key, created_by
)
values
  ('a1111111-1111-1111-1111-111111111111', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
   'klarna', 2500, 'EUR', 'succeeded', 'seed-acme-refund-1', '11111111-1111-1111-1111-111111111111')
on conflict (merchant_id, idempotency_key) do nothing;
