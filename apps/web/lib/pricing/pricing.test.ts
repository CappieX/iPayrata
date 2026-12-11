import { describe, expect, it } from 'vitest';

import type { SupabaseClient } from '@supabase/supabase-js';

import { AppError } from '../auth/errors';
import { calculateFeeMinor, loadMerchantPricing, resolveApplicationFee } from './pricing';

/**
 * Merchant pricing — unit tests against a fake PostgREST.
 *
 * The properties asserted here are the ones that make the fee trustworthy: the
 * arithmetic is integer and rounds the way the spec says, the flat fee is added
 * after the rate, a Postgres `bigint` returned as a string is normalised, an
 * explicit override bypasses the table entirely (so a test can pin a value), and
 * a merchant with no pricing row is a server-side `conflict`, not a silent zero.
 */

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';

type Row = Record<string, unknown>;

interface QueryResult {
  data: Row | null;
  error: { message: string } | null;
}

class FakeQuery {
  private readonly filters: Array<[string, unknown]> = [];

  constructor(
    private readonly db: FakeDb,
    private readonly table: string,
  ) {}

  select(): this {
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push([column, value]);
    return this;
  }

  async maybeSingle(): Promise<QueryResult> {
    this.db.queries += 1;
    const row = this.db
      .rows(this.table)
      .find((candidate) => this.filters.every(([column, value]) => candidate[column] === value));
    return { data: row ?? null, error: null };
  }

  async single(): Promise<QueryResult> {
    return this.maybeSingle();
  }
}

class FakeDb {
  private readonly tables = new Map<string, Row[]>();
  /** Number of reads issued, so an override can be proven not to touch the table. */
  queries = 0;

  rows(table: string): Row[] {
    let rows = this.tables.get(table);
    if (!rows) {
      rows = [];
      this.tables.set(table, rows);
    }
    return rows;
  }

  from(table: string): FakeQuery {
    return new FakeQuery(this, table);
  }
}

function harness(): { db: FakeDb; client: SupabaseClient } {
  const db = new FakeDb();
  return { db, client: db as unknown as SupabaseClient };
}

describe('calculateFeeMinor', () => {
  it('applies the basis-point rate and rounds to the nearest minor unit', () => {
    // 1 bps = 0.01%, so 150 bps = 1.5%.
    expect(calculateFeeMinor(5000, { feeBps: 150, feeFixedMinor: 0 })).toBe(75);
    // 12345 * 250 / 10000 = 308.625 -> 309.
    expect(calculateFeeMinor(12345, { feeBps: 250, feeFixedMinor: 0 })).toBe(309);
    // Half-up: 1 * 5000 / 10000 = 0.5 -> 1.
    expect(calculateFeeMinor(1, { feeBps: 5000, feeFixedMinor: 0 })).toBe(1);
  });

  it('adds the flat fee after the rate component', () => {
    expect(calculateFeeMinor(10000, { feeBps: 150, feeFixedMinor: 25 })).toBe(175);
    expect(calculateFeeMinor(0, { feeBps: 150, feeFixedMinor: 50 })).toBe(50);
  });

  it('is zero when both components are zero', () => {
    expect(calculateFeeMinor(9999, { feeBps: 0, feeFixedMinor: 0 })).toBe(0);
  });
});

describe('loadMerchantPricing', () => {
  it('returns null when the merchant has no row for the provider', async () => {
    const { client } = harness();
    expect(await loadMerchantPricing(client, MERCHANT_ID, 'stripe')).toBeNull();
  });

  it('maps the row and normalises a bigint fee_fixed_minor returned as a string', async () => {
    const { db, client } = harness();
    db.rows('merchant_pricing').push({
      merchant_id: MERCHANT_ID,
      provider: 'klarna',
      fee_bps: 200,
      fee_fixed_minor: '50',
    });

    expect(await loadMerchantPricing(client, MERCHANT_ID, 'klarna')).toEqual({
      merchantId: MERCHANT_ID,
      provider: 'klarna',
      feeBps: 200,
      feeFixedMinor: 50,
    });
  });
});

describe('resolveApplicationFee', () => {
  it('returns the explicit override without consulting the pricing table', async () => {
    const { db, client } = harness();

    const fee = await resolveApplicationFee(client, {
      merchantId: MERCHANT_ID,
      provider: 'stripe',
      amountMinor: 5000,
      overrideMinor: 123,
    });

    expect(fee).toBe(123);
    expect(db.queries).toBe(0);
  });

  it('reads the fee from merchant_pricing when no override is given', async () => {
    const { db, client } = harness();
    db.rows('merchant_pricing').push({
      merchant_id: MERCHANT_ID,
      provider: 'stripe',
      fee_bps: 150,
      fee_fixed_minor: 0,
    });

    const fee = await resolveApplicationFee(client, {
      merchantId: MERCHANT_ID,
      provider: 'stripe',
      amountMinor: 5000,
    });

    expect(fee).toBe(75);
  });

  it('adds the flat fee from the pricing row', async () => {
    const { db, client } = harness();
    db.rows('merchant_pricing').push({
      merchant_id: MERCHANT_ID,
      provider: 'stripe',
      fee_bps: 100,
      fee_fixed_minor: '25',
    });

    const fee = await resolveApplicationFee(client, {
      merchantId: MERCHANT_ID,
      provider: 'stripe',
      amountMinor: 10000,
    });

    expect(fee).toBe(125);
  });

  it('conflicts when the merchant has no pricing row and no override is given', async () => {
    const { client } = harness();

    const error = await resolveApplicationFee(client, {
      merchantId: MERCHANT_ID,
      provider: 'stripe',
      amountMinor: 5000,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: 'conflict' });
  });
});
