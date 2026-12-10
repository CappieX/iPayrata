import type { PaymentProvider } from '@payrata/shared';

import type { PaymentProviderAdapter } from './adapter';
import { KlarnaAdapter, parseKlarnaCredential } from './klarna';
import { ScalapayAdapter, parseScalapayCredential } from './scalapay';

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

/**
 * Builds a Klarna adapter from the platform's default sandbox configuration.
 *
 * The per-merchant credentials live in Supabase Vault and are supplied by the
 * request path (see apps/web/lib/providers); these environment-backed defaults
 * are the platform account, used so the shared registry can enumerate and
 * construct every supported provider. An absent key still yields a usable,
 * constructible adapter — its calls simply fail authentication, which is the
 * honest outcome.
 */
function defaultKlarnaAdapter(): PaymentProviderAdapter {
  const baseUrl = process.env.KLARNA_API_URL ?? '';
  return new KlarnaAdapter({
    credentials: parseKlarnaCredential(process.env.KLARNA_API_KEY ?? '') ?? {
      username: '',
      password: '',
    },
    environment: 'sandbox',
    ...(baseUrl.length > 0 ? { baseUrl } : {}),
  });
}

/** Builds a Scalapay adapter from the platform's default sandbox configuration. */
function defaultScalapayAdapter(): PaymentProviderAdapter {
  const baseUrl = process.env.SCALAPAY_API_URL ?? '';
  return new ScalapayAdapter({
    credentials: parseScalapayCredential(process.env.SCALAPAY_API_KEY ?? '') ?? { apiKey: '' },
    environment: 'sandbox',
    ...(baseUrl.length > 0 ? { baseUrl } : {}),
  });
}

/**
 * Registers every built-in provider adapter on a registry.
 *
 * Idempotent, so it is safe to call from a composition root that may also have
 * run the bootstrapping below. Defaults to the shared {@link providerRegistry}.
 */
export function registerDefaultAdapters(
  registry: ProviderRegistry = providerRegistry,
): ProviderRegistry {
  if (!registry.has('klarna')) {
    registry.register('klarna', defaultKlarnaAdapter);
  }
  if (!registry.has('scalapay')) {
    registry.register('scalapay', defaultScalapayAdapter);
  }
  return registry;
}

// The application's shared registry ships with both Phase 1 providers.
registerDefaultAdapters();
