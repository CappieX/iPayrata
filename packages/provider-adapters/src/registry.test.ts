import type { PaymentProvider } from '@payrata/shared';
import { describe, expect, it } from 'vitest';

import type { PaymentProviderAdapter } from './adapter';
import {
  DuplicateProviderError,
  ProviderRegistry,
  UnknownProviderError,
  providerRegistry,
  registerDefaultAdapters,
} from './registry';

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

describe('registerDefaultAdapters', () => {
  it('registers both Phase 1 providers on an empty registry', () => {
    const registry = registerDefaultAdapters(new ProviderRegistry());
    expect(registry.list().sort()).toEqual(['klarna', 'scalapay']);
  });

  it('resolves a real adapter (not a fake) for each default provider', () => {
    const registry = registerDefaultAdapters(new ProviderRegistry());
    expect(registry.get('klarna').provider).toBe('klarna');
    expect(registry.get('scalapay').provider).toBe('scalapay');
  });

  it('is idempotent, so a composition root may call it again safely', () => {
    const registry = new ProviderRegistry();
    registerDefaultAdapters(registry);
    expect(() => registerDefaultAdapters(registry)).not.toThrow();
    expect(registry.list().sort()).toEqual(['klarna', 'scalapay']);
  });
});

describe('providerRegistry (the shared default instance)', () => {
  it('ships with both Klarna and Scalapay registered', () => {
    expect(providerRegistry.list().sort()).toEqual(['klarna', 'scalapay']);
    expect(providerRegistry.has('klarna')).toBe(true);
    expect(providerRegistry.has('scalapay')).toBe(true);
  });

  it('returns the Scalapay adapter from get("scalapay")', () => {
    const adapter = providerRegistry.get('scalapay');
    expect(adapter.provider).toBe('scalapay');
    expect(typeof adapter.createPayment).toBe('function');
    expect(typeof adapter.verifyWebhookSignature).toBe('function');
  });

  it('returns the Klarna adapter from get("klarna")', () => {
    expect(providerRegistry.get('klarna').provider).toBe('klarna');
  });
});
