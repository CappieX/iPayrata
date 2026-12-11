import { describe, expect, it } from 'vitest';

import {
  MAX_BNPL_AMOUNT_MINOR,
  MAX_TRACK1_AMOUNT_MINOR,
  bnplCheckoutSchema,
  track1CheckoutSchema,
} from './validation';

/**
 * Checkout body schemas.
 *
 * The schema is the first thing a request meets, so the properties asserted here
 * are the boundary ones: a positive bounded amount, the two currencies each rail
 * supports, a required order reference, and — the trade-off the design records —
 * an idempotency key that is optional but constrained when present. The Track 1
 * `application_fee_minor` is optional as of M9 (the fee is resolved from
 * `merchant_pricing`); the BNPL rail adds a required `provider`.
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

  it('treats the application fee as optional, resolved from merchant_pricing when omitted', () => {
    const parsed = track1CheckoutSchema.parse({
      merchant_id: MERCHANT_ID,
      amount_minor: 5000,
      currency: 'EUR',
      reference: 'ORDER-1',
    });
    expect(parsed.application_fee_minor).toBeUndefined();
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

describe('bnplCheckoutSchema', () => {
  function bnplBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      merchant_id: MERCHANT_ID,
      amount_minor: 5000,
      currency: 'EUR',
      reference: 'ORDER-1',
      provider: 'klarna',
      ...overrides,
    };
  }

  it('accepts a minimal valid body and defaults the optional fields to undefined', () => {
    const parsed = bnplCheckoutSchema.parse(bnplBody());
    expect(parsed.provider).toBe('klarna');
    expect(parsed.description).toBeUndefined();
    expect(parsed.payment_link_id).toBeUndefined();
    expect(parsed.idempotency_key).toBeUndefined();
  });

  it('accepts the optional fields when supplied', () => {
    const parsed = bnplCheckoutSchema.parse(
      bnplBody({
        provider: 'scalapay',
        currency: 'USD',
        description: 'A mug',
        payment_link_id: PAYMENT_LINK_ID,
        idempotency_key: 'idem-1234',
      }),
    );
    expect(parsed.provider).toBe('scalapay');
    expect(parsed.description).toBe('A mug');
    expect(parsed.payment_link_id).toBe(PAYMENT_LINK_ID);
    expect(parsed.idempotency_key).toBe('idem-1234');
  });

  it('requires a uuid merchant id', () => {
    expect(bnplCheckoutSchema.safeParse(bnplBody({ merchant_id: 'not-a-uuid' })).success).toBe(
      false,
    );
  });

  it('requires a positive integer amount within the rail maximum', () => {
    expect(bnplCheckoutSchema.safeParse(bnplBody({ amount_minor: 0 })).success).toBe(false);
    expect(bnplCheckoutSchema.safeParse(bnplBody({ amount_minor: -1 })).success).toBe(false);
    expect(bnplCheckoutSchema.safeParse(bnplBody({ amount_minor: 10.5 })).success).toBe(false);
    expect(bnplCheckoutSchema.safeParse(bnplBody({ amount_minor: '5000' })).success).toBe(false);
    expect(
      bnplCheckoutSchema.safeParse(bnplBody({ amount_minor: MAX_BNPL_AMOUNT_MINOR })).success,
    ).toBe(true);
    expect(
      bnplCheckoutSchema.safeParse(bnplBody({ amount_minor: MAX_BNPL_AMOUNT_MINOR + 1 })).success,
    ).toBe(false);
  });

  it('restricts the currency to EUR and USD', () => {
    expect(bnplCheckoutSchema.safeParse(bnplBody({ currency: 'EUR' })).success).toBe(true);
    expect(bnplCheckoutSchema.safeParse(bnplBody({ currency: 'USD' })).success).toBe(true);
    expect(bnplCheckoutSchema.safeParse(bnplBody({ currency: 'GBP' })).success).toBe(false);
  });

  it('restricts the provider to klarna and scalapay', () => {
    expect(bnplCheckoutSchema.safeParse(bnplBody({ provider: 'klarna' })).success).toBe(true);
    expect(bnplCheckoutSchema.safeParse(bnplBody({ provider: 'scalapay' })).success).toBe(true);
    // `stripe` is the Track 1 rail, not a BNPL provider.
    expect(bnplCheckoutSchema.safeParse(bnplBody({ provider: 'stripe' })).success).toBe(false);
    expect(bnplCheckoutSchema.safeParse(bnplBody({ provider: 'alma' })).success).toBe(false);
  });

  it('requires a provider', () => {
    const withoutProvider = bnplBody();
    delete withoutProvider.provider;
    expect(bnplCheckoutSchema.safeParse(withoutProvider).success).toBe(false);
  });

  it('requires a bounded order reference', () => {
    expect(bnplCheckoutSchema.safeParse(bnplBody({ reference: '' })).success).toBe(false);
    expect(bnplCheckoutSchema.safeParse(bnplBody({ reference: 'x'.repeat(141) })).success).toBe(
      false,
    );
    expect(bnplCheckoutSchema.safeParse(bnplBody({ reference: 'x'.repeat(140) })).success).toBe(
      true,
    );
  });

  it('treats the idempotency key as optional but size-checked', () => {
    expect(bnplCheckoutSchema.safeParse(bnplBody({ idempotency_key: 'x'.repeat(7) })).success).toBe(
      false,
    );
    expect(bnplCheckoutSchema.safeParse(bnplBody({ idempotency_key: 'x'.repeat(8) })).success).toBe(
      true,
    );
    expect(
      bnplCheckoutSchema.safeParse(bnplBody({ idempotency_key: 'x'.repeat(129) })).success,
    ).toBe(false);
  });

  it('requires a uuid payment link id when one is given', () => {
    expect(bnplCheckoutSchema.safeParse(bnplBody({ payment_link_id: 'nope' })).success).toBe(false);
  });
});
