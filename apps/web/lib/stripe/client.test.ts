import { afterEach, describe, expect, it, vi } from 'vitest';

import { getStripeClient, stripeMode } from './client';

/**
 * Stripe client construction.
 *
 * `stripeMode` is the single place the platform states whether it is talking to
 * Connect test or live mode. Until Marco confirms the platform account, only a
 * test key exists, and this suite pins that derivation to the key prefix so a
 * misconfigured environment cannot silently look live.
 */

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('stripeMode', () => {
  it('reports "test" for a test-mode key', () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_abc123');
    expect(stripeMode()).toBe('test');
  });

  it('reports "live" only for a live-mode key', () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_live_abc123');
    expect(stripeMode()).toBe('live');
  });

  it('throws when the key is missing', () => {
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    expect(() => stripeMode()).toThrow(/STRIPE_SECRET_KEY/);
  });
});

describe('getStripeClient', () => {
  it('memoizes a single client instance', () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_abc123');
    const first = getStripeClient();
    expect(first).toBe(getStripeClient());
  });
});
