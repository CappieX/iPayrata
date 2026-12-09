import { describe, expect, it } from 'vitest';

import { createPaymentRequestSchema, moneySchema, refundRequestSchema } from './schemas';

describe('moneySchema', () => {
  it('accepts integer minor units with a supported currency', () => {
    expect(moneySchema.safeParse({ amountMinor: 1050, currency: 'EUR' }).success).toBe(true);
  });

  it('rejects non-integer amounts', () => {
    expect(moneySchema.safeParse({ amountMinor: 10.5, currency: 'EUR' }).success).toBe(false);
  });

  it('rejects unsupported currencies', () => {
    expect(moneySchema.safeParse({ amountMinor: 100, currency: 'JPY' }).success).toBe(false);
  });
});

describe('createPaymentRequestSchema', () => {
  const valid = {
    merchantId: '2f1c1f8e-6f2a-4a1b-9c3d-8e7f6a5b4c3d',
    amount: { amountMinor: 2500, currency: 'EUR' },
    reference: 'ORDER-1001',
    returnUrl: 'https://merchant.example/checkout/return',
    idempotencyKey: 'idem-0123456789',
  };

  it('accepts a valid payment request', () => {
    expect(createPaymentRequestSchema.safeParse(valid).success).toBe(true);
  });

  it('rejects a non-UUID merchant id', () => {
    expect(
      createPaymentRequestSchema.safeParse({ ...valid, merchantId: 'not-a-uuid' }).success,
    ).toBe(false);
  });

  it('rejects a non-http(s) return url', () => {
    expect(
      createPaymentRequestSchema.safeParse({ ...valid, returnUrl: 'javascript:alert(1)' }).success,
    ).toBe(false);
    expect(createPaymentRequestSchema.safeParse({ ...valid, returnUrl: 'not-a-url' }).success).toBe(
      false,
    );
  });

  it('rejects a too-short idempotency key', () => {
    expect(
      createPaymentRequestSchema.safeParse({ ...valid, idempotencyKey: 'short' }).success,
    ).toBe(false);
  });
});

describe('refundRequestSchema', () => {
  it('accepts a partial refund', () => {
    const result = refundRequestSchema.safeParse({
      providerReference: 'prov_ref_1',
      amount: { amountMinor: 500, currency: 'EUR' },
      idempotencyKey: 'refund-0123456',
    });
    expect(result.success).toBe(true);
  });
});
