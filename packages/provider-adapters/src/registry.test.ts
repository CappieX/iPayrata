import type { PaymentProvider } from '@payrata/shared';
import { describe, expect, it } from 'vitest';

import type { PaymentProviderAdapter } from './adapter';
import { DuplicateProviderError, ProviderRegistry, UnknownProviderError } from './registry';

function createFakeAdapter(provider: PaymentProvider): PaymentProviderAdapter {
  const notImplemented = (): never => {
    throw new Error('not implemented in fake adapter');
  };
  return {
    provider,
    createPayment: notImplemented,
    authorize: notImplemented,
    capture: notImplemented,
    refund: notImplemented,
    cancel: notImplemented,
    getStatus: notImplemented,
    parseWebhook: notImplemented,
    verifyWebhookSignature: notImplemented,
    normalizeError: notImplemented,
  };
}

describe('ProviderRegistry', () => {
  it('registers and resolves adapters', () => {
    const registry = new ProviderRegistry();
    registry.register('klarna', () => createFakeAdapter('klarna'));

    expect(registry.has('klarna')).toBe(true);
    expect(registry.has('scalapay')).toBe(false);
    expect(registry.get('klarna').provider).toBe('klarna');
  });

  it('lists registered providers', () => {
    const registry = new ProviderRegistry();
    registry.register('klarna', () => createFakeAdapter('klarna'));
    registry.register('scalapay', () => createFakeAdapter('scalapay'));
    expect(registry.list().sort()).toEqual(['klarna', 'scalapay']);
  });

  it('rejects duplicate registration', () => {
    const registry = new ProviderRegistry();
    registry.register('klarna', () => createFakeAdapter('klarna'));
    expect(() => registry.register('klarna', () => createFakeAdapter('klarna'))).toThrow(
      DuplicateProviderError,
    );
  });

  it('throws for unknown providers', () => {
    const registry = new ProviderRegistry();
    expect(() => registry.get('scalapay')).toThrow(UnknownProviderError);
  });

  it('supports unregistering', () => {
    const registry = new ProviderRegistry();
    registry.register('klarna', () => createFakeAdapter('klarna'));
    expect(registry.unregister('klarna')).toBe(true);
    expect(registry.unregister('klarna')).toBe(false);
    expect(registry.list()).toEqual([]);
  });

  it('constructs a fresh adapter instance per resolution via the factory', () => {
    const registry = new ProviderRegistry();
    registry.register('klarna', () => createFakeAdapter('klarna'));
    expect(registry.get('klarna')).not.toBe(registry.get('klarna'));
  });
});
