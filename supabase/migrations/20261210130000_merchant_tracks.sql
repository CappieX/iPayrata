-- Migration: merchant_tracks
-- Purpose:  Introduce the two native merchant models Payrata must support from
--           day one (confirmed by Marco), at the database layer:
--
--           Track 1 - direct_orchestrator
--             The merchant is the merchant of record for its own sales. Payrata
--             orchestrates the payment and uses Stripe Connect Direct Charges, so
--             funds settle to the merchant's own connected account and Payrata
--             only tracks its application fee. BNPL methods (Klarna, Scalapay,
--             ...) are enabled per connected account through Stripe
--             PaymentMethodConfiguration child configs.
--
--           Track 2 - merchant_of_record
--             Payrata's EU entity is the merchant of record. Payrata therefore
--             owns the VAT position (VIES validation at checkout, reverse charge
--             for validated B2B intra-EU), computes the merchant's net payout,
--             and holds a rolling reserve.
--
-- Scope of this migration: schema + constraints only. The Stripe Connect
-- onboarding flow, the VIES API client, the payout engine and the CSV export are
-- explicitly NOT implemented here (M6/M7).

-- ---------------------------------------------------------------------------
-- Enumerated types
-- ---------------------------------------------------------------------------

-- packages/shared/src/enums.ts -> MERCHANT_TRACKS
create type public.merchant_track as enum (
  'direct_orchestrator',   -- Track 1: merchant is MoR, Stripe Connect Direct Charges
  'merchant_of_record'     -- Track 2: Payrata EU entity is MoR
);

-- VAT treatment applied to a merchant_of_record sale.
--   not_applicable      - no VAT logic applies (Track 1, or non-EU out of scope)
--   b2b_reverse_charge  - validated B2B intra-EU: buyer self-accounts, VAT = 0
--   b2c_standard        - B2C, VAT due at the applicable domestic rate
--   b2c_oss             - B2C cross-border, declared through the One Stop Shop
--   out_of_scope        - counterparty or supply outside the scope of EU VAT
create type public.vat_treatment as enum (
  'not_applicable',
  'b2b_reverse_charge',
  'b2c_standard',
  'b2c_oss',
  'out_of_scope'
);

-- Stripe Connect account onboarding lifecycle (mirrors the Stripe account
-- object; the values are used verbatim by the M6 onboarding flow).
create type public.stripe_onboarding_status as enum (
  'not_started',
  'in_progress',
  'complete',
  'restricted'
);

create type public.stripe_account_type as enum ('standard', 'express', 'custom');

-- merchant_reserves.status: a reserve is held, then released. Terminal.
create type public.reserve_status as enum ('held', 'released');

-- ---------------------------------------------------------------------------
-- merchants.track
-- ---------------------------------------------------------------------------
-- Default is the safe value. Becoming the merchant of record makes Payrata
-- liable for the VAT position of the sale, so it must be an explicit platform
-- decision rather than something a merchant inherits by omission.
alter table public.merchants
  add column track public.merchant_track not null default 'direct_orchestrator';

comment on column public.merchants.track is
  'Commercial model. direct_orchestrator = Track 1 (merchant is MoR, Stripe Connect Direct Charges). merchant_of_record = Track 2 (Payrata EU entity is MoR). Only a platform administrator may change it (see financial_model_integrity migration).';

create index merchants_track_idx on public.merchants (track);

-- ---------------------------------------------------------------------------
-- merchant_stripe_accounts  (Track 1 only)
-- ---------------------------------------------------------------------------
-- One connected account per merchant per environment. Capabilities are stored
-- as the raw Stripe capability map (e.g. {"card_payments":"active"}) because
-- Stripe adds capabilities over time and a rigid column set would need a
-- migration for each new payment method.
create table public.merchant_stripe_accounts (
  id                uuid primary key default gen_random_uuid(),
  merchant_id       uuid not null references public.merchants (id) on delete cascade,
  environment       public.environment not null,
  stripe_account_id text not null,
  account_type      public.stripe_account_type not null default 'express',
  onboarding_status public.stripe_onboarding_status not null default 'not_started',
  capabilities      jsonb not null default '{}'::jsonb,
  charges_enabled   boolean not null default false,
  payouts_enabled   boolean not null default false,
  details_submitted boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint merchant_stripe_accounts_unique_account
    unique (merchant_id, environment),
  -- A Stripe account id must not be attached to two merchants (or two
  -- environments) inside one Payrata project.
  constraint merchant_stripe_accounts_unique_external
    unique (environment, stripe_account_id),
  constraint merchant_stripe_accounts_capabilities_object
    check (jsonb_typeof(capabilities) = 'object')
);

create index merchant_stripe_accounts_merchant_idx
  on public.merchant_stripe_accounts (merchant_id);

-- ---------------------------------------------------------------------------
-- transactions: merchant-of-record money breakdown
-- ---------------------------------------------------------------------------
-- The brief names seven columns; `reserve_amount_minor` is added because the
-- brief's own payout formula (net - fee - reserve) needs a row-local value to be
-- checkable as an integrity rule. Deriving it from merchant_reserves instead
-- would make the transaction's payout depend on a mutable ledger.
--
-- All columns are nullable: NULL means "not applicable to this transaction",
-- which is the correct state for Track 1, where Stripe owns the money
-- breakdown. Only reserve_amount_minor defaults to 0, so the payout equation is
-- an ordinary expression for Track 2 rows.
alter table public.transactions
  add column buyer_vat_id         text,
  add column buyer_country        text,
  add column vat_treatment        public.vat_treatment,
  add column net_amount_minor     bigint,
  add column vat_amount_minor     bigint,
  add column payrata_fee_minor    bigint,
  add column reserve_amount_minor bigint not null default 0,
  -- NULL for Track 1 (Stripe settles to the connected account); the exact value
  -- for Track 2 is enforced by trigger against the merchant's track.
  add column merchant_payout_minor bigint;

comment on column public.transactions.merchant_payout_minor is
  'merchant_of_record only: net_amount_minor - payrata_fee_minor - reserve_amount_minor. Must be NULL for direct_orchestrator transactions (Stripe settles the payout).';

comment on column public.transactions.reserve_amount_minor is
  'merchant_of_record only: amount withheld into the rolling reserve (merchant_reserves) for this transaction.';

alter table public.transactions
  add constraint transactions_buyer_country_len
    check (buyer_country is null or char_length(buyer_country) = 2),
  add constraint transactions_net_amount_non_negative
    check (net_amount_minor is null or net_amount_minor >= 0),
  add constraint transactions_vat_amount_non_negative
    check (vat_amount_minor is null or vat_amount_minor >= 0),
  add constraint transactions_payrata_fee_non_negative
    check (payrata_fee_minor is null or payrata_fee_minor >= 0),
  add constraint transactions_reserve_amount_non_negative
    check (reserve_amount_minor >= 0),
  -- Accounting identity: what the buyer pays is the net amount plus VAT. Holds
  -- vacuously until both columns are populated, so Track 1 rows are unaffected.
  add constraint transactions_net_plus_vat_equals_gross
    check (
      net_amount_minor is null
      or vat_amount_minor is null
      or net_amount_minor + vat_amount_minor = amount_minor
    ),
  -- A validated B2B intra-EU reverse-charge sale must never carry VAT: the buyer
  -- self-accounts. NULL is rejected too, so the treatment cannot be set without
  -- an explicit VAT figure.
  add constraint transactions_reverse_charge_zero_vat
    check (
      vat_treatment is distinct from 'b2b_reverse_charge'
      or vat_amount_minor = 0
    );

create index transactions_buyer_vat_id_idx
  on public.transactions (buyer_vat_id)
  where buyer_vat_id is not null;

-- ---------------------------------------------------------------------------
-- merchant_reserves  (Track 2 rolling reserve ledger)
-- ---------------------------------------------------------------------------
-- One hold per reserved transaction (partial unique index below). The ledger is
-- maintained by the payout engine; users may only read it.
create table public.merchant_reserves (
  id                   uuid primary key default gen_random_uuid(),
  merchant_id          uuid not null references public.merchants (id) on delete cascade,
  transaction_id       uuid references public.transactions (id) on delete cascade,
  currency             public.currency_code not null,
  -- Share of the net amount withheld, e.g. 5.00 == 5%.
  percentage           numeric(5,2) not null,
  amount_minor         bigint not null,
  status               public.reserve_status not null default 'held',
  held_at              timestamptz not null default now(),
  release_scheduled_at timestamptz not null,
  -- When the hold ended. NULL while status = 'held'.
  released_at          timestamptz,
  released_by          uuid references public.users (id) on delete set null,
  notes                text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint merchant_reserves_percentage_range
    check (percentage > 0 and percentage <= 100),
  constraint merchant_reserves_amount_non_negative
    check (amount_minor >= 0),
  -- A reserve must actually be held before it is scheduled to come back.
  constraint merchant_reserves_release_after_hold
    check (release_scheduled_at > held_at),
  -- status and released_at must agree: held has no release timestamp, released
  -- has exactly one.
  constraint merchant_reserves_release_shape
    check (
      (status = 'held'     and released_at is null)
      or (status = 'released' and released_at is not null)
    ),
  constraint merchant_reserves_released_after_hold
    check (released_at is null or released_at >= held_at)
);

-- A transaction's reserve is held once. Prevents double-withholding.
create unique index merchant_reserves_transaction_uidx
  on public.merchant_reserves (transaction_id)
  where transaction_id is not null;

create index merchant_reserves_merchant_status_idx
  on public.merchant_reserves (merchant_id, status);

-- Supports the release job's "what is due?" query.
create index merchant_reserves_release_due_idx
  on public.merchant_reserves (release_scheduled_at)
  where status = 'held';

-- ---------------------------------------------------------------------------
-- vies_verifications  (Track 2 VAT compliance log, append-only)
-- ---------------------------------------------------------------------------
-- Every VIES consultation is recorded so the reverse-charge decision can be
-- justified to a tax authority after the fact. merchant_id is denormalised from
-- the transaction so RLS can scope rows without a join.
--
-- NOT unique on transaction_id: a transaction may legitimately be re-checked
-- (the buyer corrects their VAT id, the service was unavailable and the check
-- was retried). consultation_number is what must not repeat.
create table public.vies_verifications (
  id                  uuid primary key default gen_random_uuid(),
  merchant_id         uuid not null references public.merchants (id) on delete cascade,
  transaction_id      uuid not null references public.transactions (id) on delete cascade,
  vat_id              text not null,
  country             text not null,
  is_valid            boolean not null,
  consultation_number text,
  checked_at          timestamptz not null default now(),
  created_at          timestamptz not null default now(),
  constraint vies_verifications_country_len
    check (char_length(country) = 2),
  constraint vies_verifications_vat_id_not_blank
    check (btrim(vat_id) <> '')
);

create index vies_verifications_transaction_idx
  on public.vies_verifications (transaction_id, checked_at desc);
create index vies_verifications_merchant_idx
  on public.vies_verifications (merchant_id, checked_at desc);

-- A VIES consultation number is issued once per consultation; replaying the
-- same one would mean two log rows describe one consultation.
create unique index vies_verifications_consultation_uidx
  on public.vies_verifications (consultation_number)
  where consultation_number is not null;
