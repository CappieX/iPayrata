import type { PaymentProvider } from '@payrata/shared';

import type { PaymentProviderAdapter } from './adapter';

/** Factory so adapters are constructed lazily with their own configuration. */
export type AdapterFactory = () => PaymentProviderAdapter;

/** Thrown when the same provider is registered twice. */
export class DuplicateProviderError extends Error {
  constructor(provider: PaymentProvider) {
    super(`Provider '${provider}' is already registered`);
    this.name = 'DuplicateProviderError';
  }
}

/** Thrown when a provider is requested but has not been registered. */
export class UnknownProviderError extends Error {
  constructor(provider: PaymentProvider) {
    super(`Provider '${provider}' is not registered`);
    this.name = 'UnknownProviderError';
  }
}

/**
 * Registry mapping provider ids to adapter factories.
 * The transaction engine resolves adapters here and never imports a concrete adapter.
 */
export class ProviderRegistry {
  readonly #factories = new Map<PaymentProvider, AdapterFactory>();

  register(provider: PaymentProvider, factory: AdapterFactory): this {
    if (this.#factories.has(provider)) {
      throw new DuplicateProviderError(provider);
    }
    this.#factories.set(provider, factory);
    return this;
  }

  has(provider: PaymentProvider): boolean {
    return this.#factories.has(provider);
  }

  get(provider: PaymentProvider): PaymentProviderAdapter {
    const factory = this.#factories.get(provider);
    if (!factory) {
      throw new UnknownProviderError(provider);
    }
    return factory();
  }

  list(): PaymentProvider[] {
    return [...this.#factories.keys()];
  }

  unregister(provider: PaymentProvider): boolean {
    return this.#factories.delete(provider);
  }
}

/** Shared default registry used by the application. */
export const providerRegistry = new ProviderRegistry();
