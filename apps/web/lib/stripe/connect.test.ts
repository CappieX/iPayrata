import { describe, expect, it, vi } from 'vitest';

import type { MerchantRole } from '@payrata/security';
import type { SupabaseClient } from '@supabase/supabase-js';
import type Stripe from 'stripe';

import type { ActorContext, MerchantMembership } from '../auth/context';
import { AppError } from '../auth/errors';
import {
  createAccountLink,
  createConnectedAccount,
  getAccountStatus,
  loadStripeAccount,
  type StripeAccountDeps,
} from './connect';

/**
 * Stripe Connect wrapper — unit tests against a mocked SDK.
 *
 * No network and no database: a tiny chainable fake stands in for the PostgREST
 * query builder, and `vi.fn` stands in for the Stripe resources. What is proven
 * here is the wrapper's own contract — the Stripe call shape (Express account,
 * Direct Charge account context), the row it persists, the status it derives,
 * and that RBAC is applied before any of that.
 */

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '44444444-4444-4444-8444-444444444444';

type Row = Record<string, unknown>;

/** Minimal stand-in for a Supabase query builder over one table. */
class FakeTable {
  readonly rows: Row[] = [];
  private sequence = 0;

  insert(payload: Row): Row {
    this.sequence += 1;
    const row: Row = {
      id: `stripe_account_${this.sequence}`,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      ...payload,
    };
    this.rows.push(row);
    return row;
  }
}

class FakeQuery {
  private readonly filters: Array<[string, unknown]> = [];
  private mode: 'select' | 'insert' | 'update' = 'select';
  private payload: Row = {};

  constructor(private readonly table: FakeTable) {}

  select(): this {
    return this;
  }

  insert(payload: Row): this {
    this.mode = 'insert';
    this.payload = payload;
    return this;
  }

  update(payload: Row): this {
    this.mode = 'update';
    this.payload = payload;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push([column, value]);
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every(([column, value]) => row[column] === value);
  }

  async maybeSingle(): Promise<{ data: Row | null; error: null }> {
    if (this.mode === 'insert') {
      return { data: this.table.insert(this.payload), error: null };
    }
    if (this.mode === 'update') {
      const row = this.table.rows.find((candidate) => this.matches(candidate));
      if (!row) {
        return { data: null, error: null };
      }
      Object.assign(row, this.payload);
      return { data: row, error: null };
    }
    return {
      data: this.table.rows.find((candidate) => this.matches(candidate)) ?? null,
      error: null,
    };
  }

  async single(): Promise<{ data: Row | null; error: null }> {
    return this.maybeSingle();
  }
}

function fakeClient(): { client: SupabaseClient; rows: Row[] } {
  const table = new FakeTable();
  const client = {
    from(name: string) {
      if (name !== 'merchant_stripe_accounts') {
        throw new Error(`Unexpected table "${name}"`);
      }
      return new FakeQuery(table);
    },
  } as unknown as SupabaseClient;
  return { client, rows: table.rows };
}

function account(overrides: Partial<Stripe.Account> = {}): Stripe.Account {
  return {
    id: 'acct_test_1',
    object: 'account',
    charges_enabled: false,
    payouts_enabled: false,
    details_submitted: false,
    capabilities: {},
    ...overrides,
  } as unknown as Stripe.Account;
}

interface FakeStripe {
  stripe: Stripe;
  accounts: {
    create: ReturnType<typeof vi.fn>;
    retrieve: ReturnType<typeof vi.fn>;
  };
  accountLinks: { create: ReturnType<typeof vi.fn> };
}

function fakeStripe(create: Stripe.Account = account()): FakeStripe {
  const accounts = {
    create: vi.fn(async () => create),
    retrieve: vi.fn(async () => create),
  };
  const accountLinks = {
    create: vi.fn(async () => ({
      object: 'account_link',
      url: 'https://connect.stripe.test/onboard',
      expires_at: 1_800_000_000,
    })),
  };
  return { stripe: { accounts, accountLinks } as unknown as Stripe, accounts, accountLinks };
}

function deps(client: SupabaseClient, stripe: Stripe): StripeAccountDeps {
  return { client, stripe };
}

function membership(role: MerchantRole): MerchantMembership {
  return {
    merchantId: MERCHANT_ID,
    role,
    track: 'direct_orchestrator',
    legalName: 'Test Merchant Srl',
    tradingName: null,
    joinedAt: '2026-01-01T00:00:00.000Z',
  };
}

function contextFor(role: MerchantRole): ActorContext {
  return {
    userId: USER_ID,
    email: 'member@example.com',
    profile: {
      id: USER_ID,
      email: 'member@example.com',
      fullName: 'Test Member',
      isActive: true,
    },
    isPlatformAdmin: false,
    memberships: [membership(role)],
    activeMerchant: membership(role),
  };
}

const OWNER = contextFor('owner');
const OPERATOR = contextFor('operator');

describe('createConnectedAccount', () => {
  it('creates an Express account and records the linkage', async () => {
    const { client } = fakeClient();
    const fake = fakeStripe();

    const result = await createConnectedAccount(deps(client, fake.stripe), OWNER, {
      merchantId: MERCHANT_ID,
      environment: 'sandbox',
      email: 'merchant@example.com',
      country: 'IT',
    });

    expect(fake.accounts.create).toHaveBeenCalledTimes(1);
    const [params] = fake.accounts.create.mock.calls[0] as [Stripe.AccountCreateParams];
    expect(params.type).toBe('express');
    expect(params.country).toBe('IT');
    expect(params.email).toBe('merchant@example.com');
    expect(params.capabilities).toEqual({
      card_payments: { requested: true },
      transfers: { requested: true },
    });
    expect(params.metadata).toEqual({
      payrata_merchant_id: MERCHANT_ID,
      payrata_environment: 'sandbox',
    });

    expect(result).toMatchObject({
      merchantId: MERCHANT_ID,
      environment: 'sandbox',
      stripeAccountId: 'acct_test_1',
      accountType: 'express',
      onboardingStatus: 'not_started',
      chargesEnabled: false,
    });
  });

  it('refuses a role without credentials:manage', async () => {
    const { client } = fakeClient();
    const fake = fakeStripe();

    await expect(
      createConnectedAccount(deps(client, fake.stripe), OPERATOR, {
        merchantId: MERCHANT_ID,
        environment: 'sandbox',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    // The guard runs before the provider is ever contacted.
    expect(fake.accounts.create).not.toHaveBeenCalled();
  });

  it('conflicts when an account already exists for the environment', async () => {
    const { client } = fakeClient();
    const fake = fakeStripe();

    await createConnectedAccount(deps(client, fake.stripe), OWNER, {
      merchantId: MERCHANT_ID,
      environment: 'sandbox',
    });

    await expect(
      createConnectedAccount(deps(client, fake.stripe), OWNER, {
        merchantId: MERCHANT_ID,
        environment: 'sandbox',
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(fake.accounts.create).toHaveBeenCalledTimes(1);
  });
});

describe('createAccountLink', () => {
  it('returns an onboarding URL for the stored account', async () => {
    const { client } = fakeClient();
    const fake = fakeStripe();
    await createConnectedAccount(deps(client, fake.stripe), OWNER, {
      merchantId: MERCHANT_ID,
      environment: 'sandbox',
    });

    const link = await createAccountLink(deps(client, fake.stripe), OWNER, {
      merchantId: MERCHANT_ID,
      environment: 'sandbox',
      refreshUrl: 'https://app.test/onboarding/refresh',
      returnUrl: 'https://app.test/onboarding/return',
    });

    expect(link).toEqual({ url: 'https://connect.stripe.test/onboard', expiresAt: 1_800_000_000 });
    expect(fake.accountLinks.create).toHaveBeenCalledWith({
      account: 'acct_test_1',
      type: 'account_onboarding',
      refresh_url: 'https://app.test/onboarding/refresh',
      return_url: 'https://app.test/onboarding/return',
    });
  });

  it('404s when no account is connected yet', async () => {
    const { client } = fakeClient();
    const fake = fakeStripe();

    await expect(
      createAccountLink(deps(client, fake.stripe), OWNER, {
        merchantId: MERCHANT_ID,
        environment: 'sandbox',
        refreshUrl: 'https://app.test/refresh',
        returnUrl: 'https://app.test/return',
      }),
    ).rejects.toBeInstanceOf(AppError);
  });
});

describe('getAccountStatus', () => {
  it('syncs capabilities from Stripe and derives "complete"', async () => {
    const { client } = fakeClient();
    const fake = fakeStripe(
      account({ charges_enabled: true, payouts_enabled: true, details_submitted: true }),
    );
    await createConnectedAccount(deps(client, fake.stripe), OWNER, {
      merchantId: MERCHANT_ID,
      environment: 'sandbox',
    });
    fake.accounts.retrieve.mockResolvedValueOnce(
      account({
        charges_enabled: true,
        payouts_enabled: true,
        details_submitted: true,
        capabilities: { card_payments: 'active', transfers: 'active' },
      }),
    );

    const status = await getAccountStatus(deps(client, fake.stripe), OWNER, {
      merchantId: MERCHANT_ID,
      environment: 'sandbox',
    });

    expect(fake.accounts.retrieve).toHaveBeenCalledWith('acct_test_1');
    expect(status.onboardingStatus).toBe('complete');
    expect(status.chargesEnabled).toBe(true);
    expect(status.capabilities).toEqual({ card_payments: 'active', transfers: 'active' });
  });

  it('derives "restricted" when Stripe reports a disabled reason', async () => {
    const { client } = fakeClient();
    const fake = fakeStripe();
    await createConnectedAccount(deps(client, fake.stripe), OWNER, {
      merchantId: MERCHANT_ID,
      environment: 'sandbox',
    });
    fake.accounts.retrieve.mockResolvedValueOnce(
      account({
        requirements: { disabled_reason: 'requirements.past_due' } as Stripe.Account.Requirements,
      }),
    );

    const status = await getAccountStatus(deps(client, fake.stripe), OWNER, {
      merchantId: MERCHANT_ID,
      environment: 'sandbox',
    });

    expect(status.onboardingStatus).toBe('restricted');
  });
});

describe('loadStripeAccount', () => {
  it('returns null when nothing is connected', async () => {
    const { client } = fakeClient();
    expect(await loadStripeAccount(client, MERCHANT_ID, 'sandbox')).toBeNull();
  });
});
