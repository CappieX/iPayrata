-- Migration: identity_and_tenancy
-- Purpose:  Identity (public.users, platform_admins) and tenancy
--           (merchants, merchant_memberships, roles/permissions, invitations,
--           audit_logs).
--
-- Tenant isolation is anchored on merchant_memberships: private.fn_current_merchant_ids()
-- (see helper_functions migration) resolves the caller's merchants from this table and
-- never from a raw JWT claim. A membership only grants access while status = 'active',
-- so revoking a membership immediately removes access even for an unexpired token.

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------
-- Mirror of auth.users. auth.users remains the credential store; this table holds
-- Payrata profile data and is the FK target for "who did this" columns.
create table public.users (
  id           uuid primary key references auth.users (id) on delete cascade,
  email        text not null,
  full_name    text,
  avatar_url   text,
  phone        text,
  is_active    boolean not null default true,
  last_seen_at timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index users_email_idx on public.users (email);

-- ---------------------------------------------------------------------------
-- merchants
-- ---------------------------------------------------------------------------
create table public.merchants (
  id                           uuid primary key default gen_random_uuid(),
  legal_name                   text not null,
  trading_name                 text,
  business_registration_number text,
  country                      text not null,
  address_line1                text,
  address_line2                text,
  city                         text,
  postal_code                  text,
  region                       text,
  contact_email                text not null,
  contact_phone                text,
  settlement_currency          public.currency_code not null default 'EUR',
  supported_payment_methods    text[] not null default '{}',
  -- Safe default: a newly created merchant is never implicitly approved.
  approval_status              public.merchant_approval_status not null default 'pending',
  approved_at                  timestamptz,
  approved_by                  uuid references public.users (id) on delete set null,
  created_at                   timestamptz not null default now(),
  updated_at                   timestamptz not null default now(),
  constraint merchants_country_len check (char_length(country) = 2)
);

create index merchants_approval_status_idx on public.merchants (approval_status);

-- ---------------------------------------------------------------------------
-- roles / permissions / role_permissions  (RBAC catalog, system-owned)
-- ---------------------------------------------------------------------------
create table public.roles (
  key         public.merchant_role primary key,
  name        text not null,
  description text,
  -- Higher rank == more authority. Used to reason about hierarchy in the app layer.
  rank        int  not null,
  constraint roles_rank_positive check (rank > 0)
);

create table public.permissions (
  key         text primary key,
  description text not null
);

create table public.role_permissions (
  role       public.merchant_role not null references public.roles (key) on delete cascade,
  permission text not null references public.permissions (key) on delete cascade,
  primary key (role, permission)
);

-- ---------------------------------------------------------------------------
-- platform_admins
-- ---------------------------------------------------------------------------
-- Explicit platform-administrator allow-list. Platform authority is NEVER derived
-- from a JWT claim or user_metadata; it must be an explicit row here. This is what
-- private.is_platform_admin() checks.
create table public.platform_admins (
  user_id    uuid primary key references public.users (id) on delete cascade,
  granted_at timestamptz not null default now(),
  granted_by uuid references public.users (id) on delete set null,
  notes      text
);

-- ---------------------------------------------------------------------------
-- merchant_memberships
-- ---------------------------------------------------------------------------
create table public.merchant_memberships (
  id         uuid primary key default gen_random_uuid(),
  merchant_id uuid not null references public.merchants (id) on delete cascade,
  user_id    uuid not null references public.users (id) on delete cascade,
  role       public.merchant_role   not null default 'viewer',
  status     public.membership_status not null default 'invited',
  invited_by uuid references public.users (id) on delete set null,
  joined_at  timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint merchant_memberships_unique_member unique (merchant_id, user_id)
);

create index merchant_memberships_user_id_idx  on public.merchant_memberships (user_id);
create index merchant_memberships_merchant_idx on public.merchant_memberships (merchant_id);
create index merchant_memberships_active_idx
  on public.merchant_memberships (user_id, merchant_id)
  where status = 'active';

-- ---------------------------------------------------------------------------
-- invitations
-- ---------------------------------------------------------------------------
create table public.invitations (
  id          uuid primary key default gen_random_uuid(),
  merchant_id uuid not null references public.merchants (id) on delete cascade,
  email       text not null,
  role        public.merchant_role  not null default 'viewer',
  token       text not null unique,
  status      public.invitation_status not null default 'pending',
  invited_by  uuid references public.users (id) on delete set null,
  expires_at  timestamptz not null default (now() + interval '7 days'),
  accepted_at timestamptz,
  accepted_by uuid references public.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index invitations_merchant_idx on public.invitations (merchant_id);
create index invitations_email_idx    on public.invitations (lower(email));

-- ---------------------------------------------------------------------------
-- audit_logs
-- ---------------------------------------------------------------------------
-- Append-only audit trail. merchant_id is null for platform-level events.
create table public.audit_logs (
  id            uuid primary key default gen_random_uuid(),
  merchant_id   uuid references public.merchants (id) on delete set null,
  actor_user_id uuid references public.users (id) on delete set null,
  actor_type    text not null default 'user',
  action        text not null,
  entity_type   text,
  entity_id     uuid,
  metadata      jsonb not null default '{}'::jsonb,
  ip_address    inet,
  user_agent    text,
  created_at    timestamptz not null default now(),
  constraint audit_logs_actor_type_check
    check (actor_type in ('user', 'system', 'webhook', 'platform_admin'))
);

create index audit_logs_merchant_created_idx on public.audit_logs (merchant_id, created_at desc);
create index audit_logs_entity_idx          on public.audit_logs (entity_type, entity_id);

-- ---------------------------------------------------------------------------
-- RBAC catalog seed (system data: lives in the migration, not seed.sql)
-- ---------------------------------------------------------------------------
insert into public.roles (key, name, description, rank) values
  ('owner',    'Owner',    'Full control of the merchant, including membership and billing.', 50),
  ('admin',    'Admin',    'Manages settings, providers, members and payments.',              40),
  ('finance',  'Finance',  'Views financial data and processes refunds and reconciliations.', 30),
  ('operator', 'Operator', 'Creates and manages payments and payment links.',                 20),
  ('viewer',   'Viewer',   'Read-only access to the merchant data.',                          10)
on conflict (key) do nothing;

insert into public.permissions (key, description) values
  ('merchant:read',        'View merchant profile and settings.'),
  ('merchant:update',      'Update merchant profile and settings.'),
  ('membership:read',      'View merchant memberships and invitations.'),
  ('membership:manage',    'Invite, update and revoke merchant memberships.'),
  ('credentials:read',     'View (metadata of) provider credentials.'),
  ('credentials:manage',   'Create, rotate and delete provider credentials.'),
  ('provider_config:manage','Enable/disable and order payment providers.'),
  ('transaction:read',     'View transactions and their history.'),
  ('transaction:create',   'Create transactions and payment links.'),
  ('transaction:update',   'Advance transaction state (capture/cancel).'),
  ('refund:read',          'View refunds.'),
  ('refund:create',        'Create refunds.'),
  ('reconciliation:manage','Work the reconciliation queue.'),
  ('audit:read',           'View the merchant audit log.')
on conflict (key) do nothing;

insert into public.role_permissions (role, permission) values
  -- owner: everything
  ('owner', 'merchant:read'), ('owner', 'merchant:update'),
  ('owner', 'membership:read'), ('owner', 'membership:manage'),
  ('owner', 'credentials:read'), ('owner', 'credentials:manage'),
  ('owner', 'provider_config:manage'),
  ('owner', 'transaction:read'), ('owner', 'transaction:create'), ('owner', 'transaction:update'),
  ('owner', 'refund:read'), ('owner', 'refund:create'),
  ('owner', 'reconciliation:manage'), ('owner', 'audit:read'),
  -- admin: everything except nothing owner-only in Phase 1
  ('admin', 'merchant:read'), ('admin', 'merchant:update'),
  ('admin', 'membership:read'), ('admin', 'membership:manage'),
  ('admin', 'credentials:read'), ('admin', 'credentials:manage'),
  ('admin', 'provider_config:manage'),
  ('admin', 'transaction:read'), ('admin', 'transaction:create'), ('admin', 'transaction:update'),
  ('admin', 'refund:read'), ('admin', 'refund:create'),
  ('admin', 'reconciliation:manage'), ('admin', 'audit:read'),
  -- finance: financial visibility + refunds + reconciliation
  ('finance', 'merchant:read'),
  ('finance', 'membership:read'),
  ('finance', 'transaction:read'),
  ('finance', 'refund:read'), ('finance', 'refund:create'),
  ('finance', 'reconciliation:manage'), ('finance', 'audit:read'),
  -- operator: create/manage payments
  ('operator', 'merchant:read'),
  ('operator', 'transaction:read'), ('operator', 'transaction:create'), ('operator', 'transaction:update'),
  ('operator', 'refund:read'),
  -- viewer: read-only
  ('viewer', 'merchant:read'),
  ('viewer', 'transaction:read'),
  ('viewer', 'refund:read')
on conflict do nothing;
