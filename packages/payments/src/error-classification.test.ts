import type { ErrorCategory, NormalizedProviderError } from '@payrata/shared';
import { describe, expect, it } from 'vitest';

import {
  canFallbackToNextProvider,
  isConclusiveFailure,
  isRetryable,
} from './error-classification';

function error(category: ErrorCategory, retryable?: boolean): NormalizedProviderError {
  const base: NormalizedProviderError = { provider: 'klarna', category, message: category };
  return retryable === undefined ? base : { ...base, retryable };
}

describe('error classification', () => {
  it('classifies soft errors as retryable', () => {
    expect(isRetryable(error('provider_outage'))).toBe(true);
    expect(isRetryable(error('provider_unavailable'))).toBe(true);
    expect(isRetryable(error('retryable_technical'))).toBe(true);
  });

  it('classifies hard errors as non-retryable', () => {
    expect(isRetryable(error('fraud_rejection'))).toBe(false);
    expect(isRetryable(error('invalid_payment_information'))).toBe(false);
    expect(isRetryable(error('customer_cancelled'))).toBe(false);
    expect(isRetryable(error('unsupported_payment_method'))).toBe(false);
    expect(isRetryable(error('authentication_failed'))).toBe(false);
    expect(isRetryable(error('provider_rejected'))).toBe(false);
  });

  it('lets a provider override the category default', () => {
    expect(isRetryable(error('provider_rejected', true))).toBe(true);
    expect(isRetryable(error('provider_outage', false))).toBe(false);
  });

  it('treats unknown outcomes as inconclusive', () => {
    expect(isConclusiveFailure(error('unknown'))).toBe(false);
    expect(isConclusiveFailure(error('provider_outage'))).toBe(true);
  });

  it('only falls back on conclusive retryable failures', () => {
    expect(canFallbackToNextProvider(error('provider_outage'))).toBe(true);
    expect(canFallbackToNextProvider(error('provider_unavailable'))).toBe(true);
    // hard decline must not fall back
    expect(canFallbackToNextProvider(error('fraud_rejection'))).toBe(false);
    // unknown outcome must be held, never trigger a second charge
    expect(canFallbackToNextProvider(error('unknown'))).toBe(false);
    expect(canFallbackToNextProvider(error('unknown', true))).toBe(false);
  });
});
