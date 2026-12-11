-- Migration: merchant_pricing
-- Purpose:  Per-merchant, per-provider pricing so a checkout fee is derived from
--           data instead of being trusted from the request body.
--
-- Track 1 (direct_orchestrator) settles each sale on the merchant's own Stripe
-- Connect account through a Direct Charge, and the platform's cut is the
-- application fee. Until now the caller had to send application_fee_minor; that
-- put the platform's revenue in the client's hands. This table makes the fee a
-- server-side lookup, keyed by (merchant_id, provider), with the request body
-- only able to *override* it for testing.
--
-- fee_bps is basis points (1 bps = 0.01%), so 150 = 1.5%. The fee for an amount
-- is: round(amount_minor * fee_bps / 10000) + fee_fixed_minor.
--
-- Access model mirrors the rest of the schema:
--   * read    -> any active member of the merchant
--   * write   -> owner/admin only
-- Membership is re-derived from merchant_memberships at query time (never from a
-- JWT claim) via the same private.* helpers used everywhere else.

-- ---------------------------------------------------------------------------
-- Table
-- ---------------------------------------------------------------------------
create table public.merchant_pricing (
  id uuid primary key default gen_random_uuid(),
  merchant_id uuid not null references public.merchants(id) on delete cascade,
  provider public.payment_provider not null,
  fee_bps integer not null check (fee_bps >= 0 and fee_bps <= 10000),
  fee_fixed_minor bigint not null default 0 check (fee_fixed_minor >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (merchant_id, provider)
);

create index merchant_pricing_merchant_idx on public.merchant_pricing (merchant_id);

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------
-- The set_updated_at() maintenance loop in integrity_triggers predates this
-- table, so it needs its own trigger.
create trigger merchant_pricing_set_updated_at
  before update on public.merchant_pricing
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
alter table public.merchant_pricing enable row level security;

create policy "merchant members read own pricing" on public.merchant_pricing
  for select to authenticated
  using (merchant_id in (select private.fn_current_merchant_ids()));

create policy "owner admin write pricing" on public.merchant_pricing
  for all to authenticated
  using (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]))
  with check (private.fn_has_merchant_role(merchant_id, array['owner','admin']::public.merchant_role[]));

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------
grant select, insert, update, delete on public.merchant_pricing to authenticated;
grant all on public.merchant_pricing to service_role;
revoke all on public.merchant_pricing from anon;

-- ---------------------------------------------------------------------------
-- Default pricing
-- ---------------------------------------------------------------------------
-- Every merchant gets a default row for each provider the platform can route to:
-- the two BNPL adapters (klarna, scalapay) and the Track 1 Stripe Connect rail.
-- 150 bps = 1.5%, no fixed fee — a placeholder the owner/admin can change.
create or replace function private.seed_merchant_pricing()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.merchant_pricing (merchant_id, provider, fee_bps, fee_fixed_minor)
  select new.id, p.provider, 150, 0
  from (
    values
      ('klarna'::public.payment_provider),
      ('scalapay'::public.payment_provider),
      ('stripe'::public.payment_provider)
  ) as p(provider)
  on conflict (merchant_id, provider) do nothing;
  return new;
end;
$$;

revoke execute on function private.seed_merchant_pricing() from public, anon, authenticated;

-- Backfill every merchant that already exists.
insert into public.merchant_pricing (merchant_id, provider, fee_bps, fee_fixed_minor)
select m.id, p.provider, 150, 0
from public.merchants as m
cross join (
  values
    ('klarna'::public.payment_provider),
    ('scalapay'::public.payment_provider),
    ('stripe'::public.payment_provider)
) as p(provider)
on conflict (merchant_id, provider) do nothing;

-- Keep new merchants seeded too.
create trigger merchants_seed_pricing
  after insert on public.merchants
  for each row execute function private.seed_merchant_pricing();
