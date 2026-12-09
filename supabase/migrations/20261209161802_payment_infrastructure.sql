-- Migration: payment_infrastructure
-- Purpose:  Payment domain tables: transactions, attempts, the append-only event
--           log, payment links, provider catalog + per-merchant config and
--           credentials, webhook events, refunds and reconciliations.
--
-- Integrity rules that live in the DDL here (not only in application code):
--   * transactions            unique (merchant_id, idempotency_key)
--   * webhook_events          unique (provider, provider_event_id)
--   * transaction_attempts    unique (transaction_id, attempt_number)
--   * every monetary column   check (amount_minor > 0) and integer minor units
--   * captured <= amount  and  refunded <= captured (checks here; refund-sum
--     guard against captured amount is a trigger - see integrity_triggers)
--   * transaction_events      append-only (enforced by trigger + revoked grants)

-- ---------------------------------------------------------------------------
-- payment_providers  (global catalog, system-owned)
-- ---------------------------------------------------------------------------
create table public.payment_providers (
  key                     public.payment_provider primary key,
  display_name            text not null,
  is_enabled              boolean not null default true,
  supports_partial_refund boolean not null default true,
  supports_partial_capture boolean not null default false,
  supported_currencies    public.currency_code[] not null default '{}',
  supported_countries     text[] not null default '{}',
  metadata                jsonb not null default '{}'::jsonb,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

-- Phase 1 provider catalog. Capability flags are placeholders to be confirmed
-- against each provider's sandbox during M5 (adapter) work.
insert into public.payment_providers (key, display_name, supports_partial_refund, supports_partial_capture)
values
  ('klarna',   'Klarna',   true, false),
  ('scalapay', 'Scalapay', true, false)
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- payment_links
-- ---------------------------------------------------------------------------
create table public.payment_links (
  id           uuid primary key default gen_random_uuid(),
  merchant_id  uuid not null references public.merchants (id) on delete cascade,
  token        text not null unique,
  reference    text,
  description  text,
  -- nullable == "open amount" link where the customer chooses the amount
  amount_minor bigint,
  currency     public.currency_code not null,
  status       public.payment_link_status not null default 'active',
  expires_at   timestamptz,
  max_uses     int,
  use_count    int not null default 0,
  created_by   uuid references public.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint payment_links_amount_positive check (amount_minor is null or amount_minor > 0),
  constraint payment_links_max_uses_positive check (max_uses is null or max_uses > 0),
  constraint payment_links_use_count_non_negative check (use_count >= 0)
);

create index payment_links_merchant_idx on public.payment_links (merchant_id);
create index payment_links_status_idx   on public.payment_links (merchant_id, status);

-- ---------------------------------------------------------------------------
-- transactions
-- ---------------------------------------------------------------------------
create table public.transactions (
  id                    uuid primary key default gen_random_uuid(),
  merchant_id           uuid not null references public.merchants (id) on delete restrict,
  payment_link_id       uuid references public.payment_links (id) on delete set null,
  -- Server-generated idempotency key. Unique per merchant so a retried create
  -- cannot produce a second financial operation.
  idempotency_key       text not null,
  reference             text not null,
  description           text,
  amount_minor          bigint not null,
  currency              public.currency_code not null,
  captured_amount_minor bigint not null default 0,
  refunded_amount_minor bigint not null default 0,
  status                public.transaction_status not null default 'initiated',
  provider              public.payment_provider,
  current_attempt_id    uuid,
  return_url            text,
  customer_email        text,
  metadata              jsonb not null default '{}'::jsonb,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint transactions_idempotency_unique unique (merchant_id, idempotency_key),
  constraint transactions_amount_positive check (amount_minor > 0),
  constraint transactions_captured_non_negative check (captured_amount_minor >= 0),
  constraint transactions_refunded_non_negative check (refunded_amount_minor >= 0),
  constraint transactions_captured_le_amount check (captured_amount_minor <= amount_minor),
  constraint transactions_refunded_le_captured check (refunded_amount_minor <= captured_amount_minor)
);

create index transactions_merchant_created_idx on public.transactions (merchant_id, created_at desc);
create index transactions_status_idx           on public.transactions (merchant_id, status);
create index transactions_reference_idx        on public.transactions (merchant_id, reference);
create index transactions_provider_idx         on public.transactions (provider);

-- ---------------------------------------------------------------------------
-- transaction_attempts
-- ---------------------------------------------------------------------------
-- merchant_id is denormalised from the parent transaction so RLS can scope rows
-- with a simple column predicate instead of a join on the hot path.
create table public.transaction_attempts (
  id                 uuid primary key default gen_random_uuid(),
  transaction_id     uuid not null references public.transactions (id) on delete cascade,
  merchant_id        uuid not null references public.merchants (id) on delete cascade,
  attempt_number     int  not null,
  provider           public.payment_provider not null,
  status             public.attempt_status not null default 'created',
  idempotency_key    text not null,
  provider_reference text,
  amount_minor       bigint not null,
  currency           public.currency_code not null,
  error_category     public.error_category,
  error_message      text,
  request_payload    jsonb,
  response_payload   jsonb,
  started_at         timestamptz,
  completed_at       timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint transaction_attempts_unique_number  unique (transaction_id, attempt_number),
  constraint transaction_attempts_number_positive check (attempt_number > 0),
  -- MAX_ATTEMPTS_PER_TRANSACTION === 3 (packages/shared/src/constants.ts)
  constraint transaction_attempts_number_max     check (attempt_number <= 3),
  constraint transaction_attempts_amount_positive check (amount_minor > 0)
);

create index transaction_attempts_transaction_idx on public.transaction_attempts (transaction_id);
create index transaction_attempts_merchant_idx    on public.transaction_attempts (merchant_id);
-- A provider reference must map to at most one attempt (NULLs are allowed and
-- simply excluded from the index).
create unique index transaction_attempts_provider_ref_uidx
  on public.transaction_attempts (provider, provider_reference)
  where provider_reference is not null;

-- Now that attempts exist, wire the "current attempt" pointer on transactions.
alter table public.transactions
  add constraint transactions_current_attempt_fk
  foreign key (current_attempt_id) references public.transaction_attempts (id)
  on delete set null;

-- ---------------------------------------------------------------------------
-- transaction_events  (append-only audit log of state transitions)
-- ---------------------------------------------------------------------------
create table public.transaction_events (
  id              uuid primary key default gen_random_uuid(),
  transaction_id  uuid not null references public.transactions (id) on delete cascade,
  merchant_id     uuid not null references public.merchants (id) on delete cascade,
  attempt_id      uuid references public.transaction_attempts (id) on delete set null,
  previous_status public.transaction_status,
  new_status      public.transaction_status not null,
  actor_type      text not null default 'system',
  actor_user_id   uuid references public.users (id) on delete set null,
  provider        public.payment_provider,
  reason          text,
  metadata        jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now(),
  constraint transaction_events_actor_type_check
    check (actor_type in ('user', 'system', 'webhook', 'platform_admin'))
);

create index transaction_events_transaction_idx on public.transaction_events (transaction_id, created_at);
create index transaction_events_merchant_idx    on public.transaction_events (merchant_id);

-- ---------------------------------------------------------------------------
-- merchant_provider_configs
-- ---------------------------------------------------------------------------
create table public.merchant_provider_configs (
  id          uuid primary key default gen_random_uuid(),
  merchant_id uuid not null references public.merchants (id) on delete cascade,
  provider    public.payment_provider not null references public.payment_providers (key),
  environment public.environment not null,
  is_enabled  boolean not null default false,
  -- lower priority == tried first in the waterfall
  priority    int not null default 100,
  settings    jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint merchant_provider_configs_unique unique (merchant_id, provider, environment),
  constraint merchant_provider_configs_priority_positive check (priority > 0)
);

create index merchant_provider_configs_merchant_idx
  on public.merchant_provider_configs (merchant_id, environment, priority);

-- ---------------------------------------------------------------------------
-- provider_credentials
-- ---------------------------------------------------------------------------
-- The secret material itself lives in Supabase Vault. This table only stores a
-- reference (vault.secrets.id) plus non-sensitive metadata, so the ciphertext
-- never sits next to tenant rows.
create table public.provider_credentials (
  id              uuid primary key default gen_random_uuid(),
  merchant_id     uuid not null references public.merchants (id) on delete cascade,
  provider        public.payment_provider not null,
  environment     public.environment not null,
  vault_secret_id uuid not null,
  key_hint        text,
  created_by      uuid references public.users (id) on delete set null,
  last_rotated_at timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint provider_credentials_unique unique (merchant_id, provider, environment)
);

create index provider_credentials_merchant_idx on public.provider_credentials (merchant_id);

-- ---------------------------------------------------------------------------
-- webhook_events
-- ---------------------------------------------------------------------------
-- Raw provider deliveries. merchant_id / transaction_id start NULL and are
-- resolved by the processor; the (provider, provider_event_id) unique constraint
-- is what makes duplicate deliveries idempotent (AC-07).
create table public.webhook_events (
  id                  uuid primary key default gen_random_uuid(),
  provider            public.payment_provider not null,
  provider_event_id   text not null,
  event_type          text not null,
  merchant_id         uuid references public.merchants (id) on delete set null,
  transaction_id      uuid references public.transactions (id) on delete set null,
  attempt_id          uuid references public.transaction_attempts (id) on delete set null,
  status              public.webhook_event_status not null default 'received',
  signature_verified  boolean not null default false,
  payload             jsonb not null,
  headers             jsonb not null default '{}'::jsonb,
  received_at         timestamptz not null default now(),
  processed_at        timestamptz,
  processing_attempts int not null default 0,
  last_error          text,
  created_at          timestamptz not null default now(),
  constraint webhook_events_unique_event unique (provider, provider_event_id),
  constraint webhook_events_attempts_non_negative check (processing_attempts >= 0)
);

create index webhook_events_merchant_idx     on public.webhook_events (merchant_id);
create index webhook_events_transaction_idx  on public.webhook_events (transaction_id);
create index webhook_events_status_idx       on public.webhook_events (status);

-- ---------------------------------------------------------------------------
-- refunds
-- ---------------------------------------------------------------------------
create table public.refunds (
  id                      uuid primary key default gen_random_uuid(),
  transaction_id          uuid not null references public.transactions (id) on delete restrict,
  merchant_id             uuid not null references public.merchants (id) on delete restrict,
  attempt_id              uuid references public.transaction_attempts (id) on delete set null,
  provider                public.payment_provider not null,
  provider_refund_reference text,
  amount_minor            bigint not null,
  currency                public.currency_code not null,
  status                  public.refund_status not null default 'pending',
  reason                  text,
  idempotency_key         text not null,
  created_by              uuid references public.users (id) on delete set null,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  constraint refunds_amount_positive check (amount_minor > 0),
  constraint refunds_idempotency_unique unique (merchant_id, idempotency_key)
);

create index refunds_transaction_idx on public.refunds (transaction_id);
create index refunds_merchant_idx    on public.refunds (merchant_id, status);

-- ---------------------------------------------------------------------------
-- payment_reconciliations
-- ---------------------------------------------------------------------------
create table public.payment_reconciliations (
  id             uuid primary key default gen_random_uuid(),
  merchant_id    uuid not null references public.merchants (id) on delete cascade,
  transaction_id uuid not null references public.transactions (id) on delete cascade,
  attempt_id     uuid references public.transaction_attempts (id) on delete set null,
  provider       public.payment_provider,
  reason         text not null,
  status         public.reconciliation_status not null default 'pending',
  resolution     text,
  resolved_by    uuid references public.users (id) on delete set null,
  resolved_at    timestamptz,
  metadata       jsonb not null default '{}'::jsonb,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index payment_reconciliations_merchant_idx on public.payment_reconciliations (merchant_id, status);
create index payment_reconciliations_txn_idx      on public.payment_reconciliations (transaction_id);

-- ---------------------------------------------------------------------------
-- payment_link_access
-- ---------------------------------------------------------------------------
-- Customer-facing access log for a payment link. Written by the server (service
-- role); merchant members may read it. merchant_id is denormalised for RLS.
create table public.payment_link_access (
  id              uuid primary key default gen_random_uuid(),
  payment_link_id uuid not null references public.payment_links (id) on delete cascade,
  merchant_id     uuid not null references public.merchants (id) on delete cascade,
  accessed_at     timestamptz not null default now(),
  ip_address      inet,
  user_agent      text,
  country         text,
  metadata        jsonb not null default '{}'::jsonb
);

create index payment_link_access_link_idx     on public.payment_link_access (payment_link_id);
create index payment_link_access_merchant_idx on public.payment_link_access (merchant_id, accessed_at desc);
