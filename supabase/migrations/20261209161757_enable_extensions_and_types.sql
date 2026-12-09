-- Migration: enable_extensions_and_types
-- Purpose:  Install the extensions Payrata relies on and declare the enumerated
--           domain vocabulary used across the schema.
--
-- The enum / currency values below intentionally mirror
-- packages/shared/src/enums.ts and packages/shared/src/constants.ts one-for-one.
-- If those TypeScript constants change, this migration (or a follow-up) must change
-- with them, otherwise the DB and the domain core disagree.

-- ---------------------------------------------------------------------------
-- Extensions
-- ---------------------------------------------------------------------------
-- pgcrypto: crypt()/gen_salt() for password hashing helpers used in tests, and
--           digest() for HMAC verification if raw SQL ever needs it.
--   (gen_random_uuid() is part of core Postgres since 13 and does not need pgcrypto.)
create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Enumerated types (mirror of TRANSACTION_STATUSES / ATTEMPT_STATUSES / ... )
-- ---------------------------------------------------------------------------

-- packages/shared/src/enums.ts -> TRANSACTION_STATUSES
create type public.transaction_status as enum (
  'initiated',
  'routing',
  'provider_processing',
  'authorized',
  'captured',
  'failed',
  'pending_reconciliation',
  'cancelled'
);

-- packages/shared/src/enums.ts -> ATTEMPT_STATUSES
create type public.attempt_status as enum (
  'created',
  'processing',
  'authorized',
  'captured',
  'failed',
  'timed_out',
  'pending_reconciliation',
  'cancelled'
);

-- packages/shared/src/enums.ts -> PAYMENT_PROVIDERS (Phase 1 only)
create type public.payment_provider as enum ('klarna', 'scalapay');

-- packages/shared/src/enums.ts -> MERCHANT_ROLES
create type public.merchant_role as enum ('owner', 'admin', 'finance', 'operator', 'viewer');

-- packages/shared/src/enums.ts -> ENVIRONMENTS
create type public.environment as enum ('sandbox', 'production');

-- packages/shared/src/enums.ts -> ERROR_CATEGORIES
create type public.error_category as enum (
  'provider_outage',
  'provider_unavailable',
  'retryable_technical',
  'fraud_rejection',
  'invalid_payment_information',
  'customer_cancelled',
  'unsupported_payment_method',
  'authentication_failed',
  'provider_rejected',
  'unknown'
);

-- packages/shared/src/enums.ts -> REFUND_STATUSES
create type public.refund_status as enum ('pending', 'succeeded', 'failed');

-- packages/shared/src/constants.ts -> SUPPORTED_CURRENCIES (ISO 4217, exponent 2)
create type public.currency_code as enum (
  'EUR',
  'USD',
  'GBP',
  'CHF',
  'SEK',
  'NOK',
  'DKK',
  'PLN'
);

-- ---------------------------------------------------------------------------
-- Supporting status enums (Payrata-specific, not present in the shared package)
-- ---------------------------------------------------------------------------

-- Merchant onboarding lifecycle. Default is the safe value: an unverified
-- merchant must never be represented as approved (spec section 5).
create type public.merchant_approval_status as enum ('pending', 'approved', 'suspended', 'rejected');

-- merchant_memberships.status. Only 'active' memberships grant tenant access.
create type public.membership_status as enum ('invited', 'active', 'suspended', 'revoked');

-- invitations.status
create type public.invitation_status as enum ('pending', 'accepted', 'expired', 'revoked');

-- payment_links.status
create type public.payment_link_status as enum ('active', 'paid', 'expired', 'cancelled');

-- webhook_events.status
create type public.webhook_event_status as enum ('received', 'processed', 'failed', 'duplicate');

-- payment_reconciliations.status
create type public.reconciliation_status as enum (
  'pending',
  'in_progress',
  'resolved_paid',
  'resolved_unpaid',
  'unresolved'
);

-- background_jobs.status (platform infrastructure)
create type public.job_status as enum ('pending', 'running', 'succeeded', 'failed');
