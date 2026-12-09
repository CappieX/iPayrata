import { describe, expect, it } from 'vitest';

import {
  attemptIdempotencyKey,
  refundIdempotencyKey,
  transactionIdempotencyKey,
} from './idempotency';

describe('idempotency keys', () => {
  it('is deterministic for the same inputs', () => {
    expect(transactionIdempotencyKey('m1', 'raw')).toBe(transactionIdempotencyKey('m1', 'raw'));
  });

  it('is scoped by merchant', () => {
    expect(transactionIdempotencyKey('m1', 'raw')).not.toBe(transactionIdempotencyKey('m2', 'raw'));
  });

  it('prefixes keys by type', () => {
    expect(transactionIdempotencyKey('m1', 'raw').startsWith('txn_')).toBe(true);
    expect(refundIdempotencyKey('t1', 'raw').startsWith('ref_')).toBe(true);
    expect(
      attemptIdempotencyKey({
        transactionId: 't1',
        attemptNumber: 1,
        provider: 'klarna',
      }).startsWith('att_'),
    ).toBe(true);
  });

  it('differs per attempt number and provider', () => {
    const a = attemptIdempotencyKey({ transactionId: 't1', attemptNumber: 1, provider: 'klarna' });
    const b = attemptIdempotencyKey({ transactionId: 't1', attemptNumber: 2, provider: 'klarna' });
    const c = attemptIdempotencyKey({
      transactionId: 't1',
      attemptNumber: 1,
      provider: 'scalapay',
    });
    expect(new Set([a, b, c]).size).toBe(3);
  });
});
