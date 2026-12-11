/**
 * Builds a payment provider adapter from a decrypted credential.
 *
 * Used by the two paths that call a provider on a merchant's behalf — the BNPL
 * checkout and the capture endpoint — which both hold a credential that was read
 * from Vault with the caller's own client (see lib/providers/checkout-credential).
 *
 * The credential shapes differ: Klarna is a `<username>:<password>` pair sent as
 * HTTP Basic, while Scalapay is a single Bearer API key. A malformed Klarna value
 * is refused here rather than sent, so a bad configuration becomes a clear error
 * instead of a puzzling 401.
 */
import {
  KlarnaAdapter,
  ScalapayAdapter,
  parseKlarnaCredential,
  parseScalapayCredential,
  type PaymentProviderAdapter,
} from '@payrata/provider-adapters';
import type { Environment, PaymentProvider } from '@payrata/shared';

import { conflict } from '../auth/errors';

export interface BuildProviderAdapterInput {
  provider: PaymentProvider;
  plaintext: string;
  environment: Environment;
}

/** A function with {@link buildProviderAdapter}'s shape, injectable for tests. */
export type BuildProviderAdapter = (input: BuildProviderAdapterInput) => PaymentProviderAdapter;

/**
 * Constructs the adapter for a provider.
 *
 * @throws AppError `conflict` when the provider cannot be served by these
 *   adapters, or when a Klarna credential is not of the `<username>:<password>`
 *   shape.
 */
export function buildProviderAdapter(input: BuildProviderAdapterInput): PaymentProviderAdapter {
  if (input.provider === 'klarna') {
    const credentials = parseKlarnaCredential(input.plaintext);
    if (credentials === null) {
      throw conflict(
        'The stored Klarna credential is malformed; it must be "<username>:<password>".',
      );
    }
    return new KlarnaAdapter({ credentials, environment: input.environment });
  }
  if (input.provider === 'scalapay') {
    const credentials = parseScalapayCredential(input.plaintext) ?? { apiKey: input.plaintext };
    return new ScalapayAdapter({ credentials, environment: input.environment });
  }
  throw conflict(`Provider ${input.provider} cannot be served by a BNPL adapter.`);
}
