import { describe, expect, it } from 'vitest';

import { FinancialInvariantError } from './errors';
import {
  assertCaptureAllowed,
  assertCapturableFromProviderResult,
  assertPositiveAmount,
  assertRefundWithinCaptured,
} from './invariants';

describe('financial invariants', () => {
  it('requires positive integer minor units', () => {
    expect(() => assertPositiveAmount(100)).not.toThrow();
    expect(() => assertPositiveAmount(0)).toThrow(FinancialInvariantError);
    expect(() => assertPositiveAmount(-5)).toThrow(FinancialInvariantError);
    expect(() => assertPositiveAmount(10.5)).toThrow(FinancialInvariantError);
  });

  it('only allows capture from authorized', () => {
    expect(() => assertCaptureAllowed('authorized')).not.toThrow();
    expect(() => assertCaptureAllowed('captured')).toThrow(FinancialInvariantError);
    expect(() => assertCaptureAllowed('provider_processing')).toThrow(FinancialInvariantError);
  });

  it('prevents refunds exceeding the captured amount', () => {
    expect(() =>
      assertRefundWithinCaptured({
        capturedMinor: 1000,
        alreadyRefundedMinor: 0,
        refundMinor: 1000,
      }),
    ).not.toThrow();

    expect(() =>
      assertRefundWithinCaptured({
        capturedMinor: 1000,
        alreadyRefundedMinor: 600,
        refundMinor: 500,
      }),
    ).toThrow(FinancialInvariantError);
  });

  it('allows partial refunds', () => {
    expect(() =>
      assertRefundWithinCaptured({
        capturedMinor: 1000,
        alreadyRefundedMinor: 200,
        refundMinor: 300,
      }),
    ).not.toThrow();
  });

  it('only confirms capture from a confirmed provider result', () => {
    expect(() => assertCapturableFromProviderResult('authorized')).not.toThrow();
    expect(() => assertCapturableFromProviderResult('captured')).not.toThrow();
    expect(() => assertCapturableFromProviderResult('pending_reconciliation')).toThrow(
      FinancialInvariantError,
    );
    expect(() => assertCapturableFromProviderResult('failed')).toThrow(FinancialInvariantError);
  });
});
