import { describe, expect, it } from 'vitest';

import { MAX_TRACK1_AMOUNT_MINOR, track1CheckoutSchema } from './validation';

/**
 * Track 1 checkout body schema.
 *
 * The schema is the first thing a request meets, so the properties asserted here
 * are the boundary ones: a positive bounded amount, the two currencies the rail
 * supports, a required order reference, and — the trade-off the design records —
 * an idempotency key that is optional but constrained when present.
 */

const MERCHANT_ID = '11111111-1111-4111-8111-111111111111';
const PAYMENT_LINK_ID = '22222222-2222-4222-8222-222222222222';

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    merchant_id: MERCHANT_ID,
    amount_minor: 5000,
    application_fee_minor: 100,
    currency: 'EUR',
    reference: 'ORDER-1',
    ...overrides,
  };
}

describe('track1CheckoutSchema', () => {
  it('accepts a minimal valid body', () => {
    const parsed = track1CheckoutSchema.parse(body());
    expect(parsed.merchant_id).toBe(MERCHANT_ID);
    expect(parsed.amount_minor).toBe(5000);
    expect(parsed.application_fee_minor).toBe(100);
    expect(parsed.currency).toBe('EUR');
    expect(parsed.reference).toBe('ORDER-1');
    expect(parsed.idempotency_key).toBeUndefined();
  });

  it('accepts the optional fields when supplied', () => {
    const parsed = track1CheckoutSchema.parse(
      body({
        currency: 'USD',
        description: 'A mug',
        payment_link_id: PAYMENT_LINK_ID,
        idempotency_key: 'idem-1234',
      }),
    );
    expect(parsed.description).toBe('A mug');
    expect(parsed.payment_link_id).toBe(PAYMENT_LINK_ID);
    expect(parsed.idempotency_key).toBe('idem-1234');
  });

  it('requires a uuid merchant id', () => {
    expect(track1CheckoutSchema.safeParse(body({ merchant_id: 'not-a-uuid' })).success).toBe(false);
  });

  it('requires a positive integer amount within Stripe\u2019s maximum', () => {
    expect(track1CheckoutSchema.safeParse(body({ amount_minor: 0 })).success).toBe(false);
    expect(track1CheckoutSchema.safeParse(body({ amount_minor: -1 })).success).toBe(false);
    expect(track1CheckoutSchema.safeParse(body({ amount_minor: 10.5 })).success).toBe(false);
    expect(track1CheckoutSchema.safeParse(body({ amount_minor: '5000' })).success).toBe(false);
    expect(
      track1CheckoutSchema.safeParse(body({ amount_minor: MAX_TRACK1_AMOUNT_MINOR })).success,
    ).toBe(true);
    expect(
      track1CheckoutSchema.safeParse(body({ amount_minor: MAX_TRACK1_AMOUNT_MINOR + 1 })).success,
    ).toBe(false);
  });

  it('accepts a zero fee but rejects a negative one', () => {
    expect(track1CheckoutSchema.safeParse(body({ application_fee_minor: 0 })).success).toBe(true);
    expect(track1CheckoutSchema.safeParse(body({ application_fee_minor: -1 })).success).toBe(false);
  });

  it('restricts the currency to EUR and USD', () => {
    expect(track1CheckoutSchema.safeParse(body({ currency: 'EUR' })).success).toBe(true);
    expect(track1CheckoutSchema.safeParse(body({ currency: 'USD' })).success).toBe(true);
    expect(track1CheckoutSchema.safeParse(body({ currency: 'GBP' })).success).toBe(false);
    expect(track1CheckoutSchema.safeParse(body({ currency: 'eur' })).success).toBe(false);
  });

  it('requires a bounded order reference', () => {
    expect(track1CheckoutSchema.safeParse(body({ reference: '' })).success).toBe(false);
    expect(track1CheckoutSchema.safeParse(body({ reference: 'x'.repeat(141) })).success).toBe(
      false,
    );
    expect(track1CheckoutSchema.safeParse(body({ reference: 'x'.repeat(140) })).success).toBe(true);
  });

  it('treats the idempotency key as optional but size-checked', () => {
    expect(track1CheckoutSchema.safeParse(body({ idempotency_key: 'x'.repeat(7) })).success).toBe(
      false,
    );
    expect(track1CheckoutSchema.safeParse(body({ idempotency_key: 'x'.repeat(8) })).success).toBe(
      true,
    );
    expect(track1CheckoutSchema.safeParse(body({ idempotency_key: 'x'.repeat(128) })).success).toBe(
      true,
    );
    expect(track1CheckoutSchema.safeParse(body({ idempotency_key: 'x'.repeat(129) })).success).toBe(
      false,
    );
  });

  it('requires a uuid payment link id when one is given', () => {
    expect(track1CheckoutSchema.safeParse(body({ payment_link_id: 'nope' })).success).toBe(false);
  });

  it('rejects an empty description but allows a omitted one', () => {
    expect(track1CheckoutSchema.safeParse(body({ description: '' })).success).toBe(false);
    expect(track1CheckoutSchema.safeParse(body({ description: 'x'.repeat(351) })).success).toBe(
      false,
    );
    expect(track1CheckoutSchema.safeParse(body({ description: 'x'.repeat(350) })).success).toBe(
      true,
    );
  });
});
