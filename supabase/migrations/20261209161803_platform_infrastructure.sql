-- Migration: platform_infrastructure
-- Purpose:  Cross-cutting platform tables from the spec's "Platform infrastructure"
--           group: notifications, notification_preferences, background_jobs and
--           system_settings.
--
-- These are NOT tenant-owned in the ordinary sense:
--   * notifications / notification_preferences are user-scoped (user_id = auth.uid()).
--   * background_jobs / system_settings are platform-owned and reachable only by the
--     service role and platform administrators.

-- ---------------------------------------------------------------------------
-- notifications
-- ---------------------------------------------------------------------------
create table public.notifications (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.users (id) on delete cascade,
  merchant_id uuid references public.merchants (id) on delete cascade,
  type        text not null,
  title       text not null,
  body        text,
  data        jsonb not null default '{}'::jsonb,
  channel     text not null default 'in_app',
  read_at     timestamptz,
  created_at  timestamptz not null default now(),
  constraint notifications_channel_check check (channel in ('in_app', 'email'))
);

create index notifications_user_idx on public.notifications (user_id, created_at desc);
create index notifications_unread_idx
  on public.notifications (user_id)
  where read_at is null;

-- ---------------------------------------------------------------------------
-- notification_preferences
-- ---------------------------------------------------------------------------
create table public.notification_preferences (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.users (id) on delete cascade,
  type       text not null,
  channel    text not null,
  enabled    boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint notification_preferences_unique unique (user_id, type, channel),
  constraint notification_preferences_channel_check check (channel in ('in_app', 'email'))
);

-- ---------------------------------------------------------------------------
-- background_jobs
-- ---------------------------------------------------------------------------
-- Lightweight durable queue for work not handled by a managed queue
-- (e.g. reconciliation sweeps, webhook retries).
create table public.background_jobs (
  id           uuid primary key default gen_random_uuid(),
  type         text not null,
  merchant_id  uuid references public.merchants (id) on delete cascade,
  payload      jsonb not null default '{}'::jsonb,
  status       public.job_status not null default 'pending',
  attempts     int not null default 0,
  max_attempts int not null default 5,
  run_at       timestamptz not null default now(),
  locked_at    timestamptz,
  locked_by    text,
  last_error   text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint background_jobs_attempts_non_negative check (attempts >= 0),
  constraint background_jobs_max_attempts_positive check (max_attempts > 0)
);

create index background_jobs_claim_idx
  on public.background_jobs (run_at)
  where status = 'pending';

-- ---------------------------------------------------------------------------
-- system_settings
-- ---------------------------------------------------------------------------
create table public.system_settings (
  key         text primary key,
  value       jsonb not null,
  description text,
  updated_by  uuid references public.users (id) on delete set null,
  updated_at  timestamptz not null default now()
);
