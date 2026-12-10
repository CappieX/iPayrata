/**
 * Provider connection test.
 *
 * Both supported providers are now tested with a live adapter call, and the
 * result's `note` says which one was made:
 *
 *   * klarna   — M6 wired the real adapter: `KlarnaAdapter.ping()` GETs an order
 *                id that cannot exist from the Order Management API. Klarna
 *                authenticates before it resolves the resource, so a rejected
 *                credential answers 401 (`no real credentials`) and a genuine
 *                sandbox key answers 404, which the ping reads as `ok`.
 *   * scalapay — M7 wired the real adapter: `ScalapayAdapter.ping()` reads a
 *                payment token that cannot exist from the Payments API. Scalapay
 *                likewise authenticates first, so a rejected key answers 401
 *                (`no real credentials`) and a genuine sandbox key answers
 *                404/422, which the ping reads as `ok`.
 *   * stripe   — no credential test exists, and there is nothing to ping. Track 1
 *                reaches Stripe through the platform's Connect account with the
 *                platform key (see lib/stripe), so a merchant has no Stripe secret
 *                of its own. It is reported explicitly as `unsupported_provider`
 *                rather than being routed into the Scalapay branch.
 *
 * Before either live path, the stored value goes through {@link inspectCredential}, so
 * an absent or malformed credential fails fast with no network call. That covers
 * the realistic failure modes (never stored, Vault entry deleted behind the
 * reference, empty or truncated paste) without contacting a provider; the
 * resulting `note` records that no request was made.
 *
 * The credential value never appears in the result: failures are reported as a
 * fixed message keyed by a stable code, so nothing derived from the secret can
 * reach a log or a response body.
 */
import {
  KlarnaAdapter,
  ScalapayAdapter,
  parseKlarnaCredential,
  parseScalapayCredential,
  type KlarnaPingFailure,
  type ScalapayPingFailure,
} from '@payrata/provider-adapters';
import type { Environment, PaymentProvider } from '@payrata/shared';

/** Shortest value that could plausibly be an API credential. */
export const MIN_CREDENTIAL_LENGTH = 8;
/** Upper bound; also enforced when a credential is stored. */
export const MAX_CREDENTIAL_LENGTH = 2048;

/** Why a credential cannot be used, as a stable machine-readable code. */
export type CredentialShapeFailure =
  'missing' | 'blank' | 'too_short' | 'too_long' | 'not_printable';

/** Human-readable form of each failure. Never contains credential material. */
export const SHAPE_FAILURE_MESSAGE: Record<CredentialShapeFailure, string> = {
  missing: 'No credential is stored for this provider and environment.',
  blank: 'The stored credential is empty or whitespace only.',
  too_short: `The stored credential is shorter than ${MIN_CREDENTIAL_LENGTH} characters.`,
  too_long: `The stored credential is longer than ${MAX_CREDENTIAL_LENGTH} characters.`,
  not_printable:
    'The stored credential contains whitespace or non-printable characters, which cannot appear in an API key.',
};

/** Reported when a Klarna credential is not of the `<username>:<password>` shape. */
export const MALFORMED_KLARNA_CREDENTIAL = 'malformed_klarna_credential';

/** Reported for a provider that has no merchant-credential connection test. */
export const UNSUPPORTED_PROVIDER_TEST = 'unsupported_provider';

/** Why Stripe cannot be pinged with a merchant credential. */
export const STRIPE_CONNECT_NOTE =
  'Stripe Connect is configured with the Payrata platform account, not a per-merchant credential, so there is no key to test here (see lib/stripe).';

/**
 * Returns the reason a credential is unusable, or null when it looks like a
 * credential. The value itself is never included in the outcome.
 */
export function inspectCredential(plaintext: string | null): CredentialShapeFailure | null {
  if (plaintext === null) {
    return 'missing';
  }
  if (plaintext.trim().length === 0) {
    return 'blank';
  }
  // Printable ASCII with no spaces: 0x21-0x7E.
  if (!/^[\x21-\x7e]+$/.test(plaintext)) {
    return 'not_printable';
  }
  if (plaintext.length < MIN_CREDENTIAL_LENGTH) {
    return 'too_short';
  }
  if (plaintext.length > MAX_CREDENTIAL_LENGTH) {
    return 'too_long';
  }
  return null;
}

/** The disclosure that accompanies a result where no request was made. */
export function connectionTestNote(provider: PaymentProvider): string {
  return `Shape validation only — no HTTP request was made to ${provider}.`;
}

/** The disclosure that accompanies every Klarna result. */
export function klarnaConnectionNote(): string {
  return 'Live Klarna sandbox call: reads a non-existent order from the Order Management API. No order is created or charged.';
}

/** The disclosure that accompanies every Scalapay result. */
export function scalapayConnectionNote(): string {
  return 'Live Scalapay sandbox call: reads a non-existent payment token from the Payments API. No order is created or charged.';
}

export interface ConnectionTestResult {
  ok: boolean;
  /** Real round-trip time for a live call; 0 when the shape gate short-circuited. */
  latency_ms: number;
  /** Stable machine-readable reason; null when `ok` is true. */
  reason: string | null;
  error: string | null;
  note: string;
}

export interface ConnectionTestInput {
  provider: PaymentProvider;
  /** Which environment's credential to use (each adapter picks its base URL from this). */
  environment: Environment;
  /** The decrypted credential, or null when Vault had nothing to return. */
  plaintext: string | null;
}

export interface ConnectionTestOptions {
  /** Injected HTTP client for the live ping. Defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injected clock (ms since epoch), for deterministic latency in tests. */
  now?: () => number;
}

function shapeFailureResult(
  provider: PaymentProvider,
  failure: CredentialShapeFailure,
): ConnectionTestResult {
  return {
    ok: false,
    latency_ms: 0,
    reason: failure,
    error: SHAPE_FAILURE_MESSAGE[failure],
    note: connectionTestNote(provider),
  };
}

/**
 * The result for a provider that is not configured with a merchant credential.
 * Answering explicitly keeps it out of the Klarna/Scalapay branches, which would
 * otherwise mis-route it into a Scalapay sandbox call.
 */
function unsupportedProviderResult(): ConnectionTestResult {
  return {
    ok: false,
    latency_ms: 0,
    reason: UNSUPPORTED_PROVIDER_TEST,
    error: STRIPE_CONNECT_NOTE,
    note: STRIPE_CONNECT_NOTE,
  };
}

/**
 * Runs the connection test. Both supported providers perform a live sandbox
 * call; the shape gate above short-circuits before any I/O. It is the caller's
 * job to have loaded the credential server-side (see lib/providers/credentials.ts),
 * and never to serialize the credential itself.
 */
export async function testProviderConnection(
  input: ConnectionTestInput,
  options: ConnectionTestOptions = {},
): Promise<ConnectionTestResult> {
  const { provider, plaintext } = input;

  // Stripe has no merchant credential to shape-check or ping — the Track 1 rail
  // is driven with the platform Connect account. Decided before the shape gate so
  // an absent ciphertext cannot mask the more specific answer.
  if (provider === 'stripe') {
    return unsupportedProviderResult();
  }

  if (plaintext === null) {
    return shapeFailureResult(provider, 'missing');
  }
  const failure = inspectCredential(plaintext);
  if (failure !== null) {
    return shapeFailureResult(provider, failure);
  }

  if (provider === 'klarna') {
    return testKlarnaConnection(plaintext, input.environment, options);
  }
  return testScalapayConnection(plaintext, input.environment, options);
}

/**
 * The Klarna path: split the stored `<username>:<password>`, then ping the
 * sandbox. A 401 becomes `no real credentials`; anything else the ping can
 * report is passed through unchanged.
 */
async function testKlarnaConnection(
  plaintext: string,
  environment: Environment,
  options: ConnectionTestOptions,
): Promise<ConnectionTestResult> {
  const credentials = parseKlarnaCredential(plaintext);
  if (credentials === null) {
    return {
      ok: false,
      latency_ms: 0,
      reason: MALFORMED_KLARNA_CREDENTIAL,
      error:
        'A Klarna credential must be stored as "<username>:<password>" so it can be sent as HTTP Basic auth.',
      note: klarnaConnectionNote(),
    };
  }

  const adapter = new KlarnaAdapter({
    credentials,
    environment,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const ping = await adapter.ping();
  const reason: KlarnaPingFailure | null = ping.reason;
  return {
    ok: ping.ok,
    latency_ms: ping.latencyMs,
    reason,
    error: ping.ok ? null : (ping.message ?? reason),
    note: klarnaConnectionNote(),
  };
}

/**
 * The Scalapay path: the stored value is the Bearer API key, so it is passed
 * through as-is, then the sandbox is pinged. A 401 becomes `no real
 * credentials`; anything else the ping can report is passed through unchanged.
 */
async function testScalapayConnection(
  plaintext: string,
  environment: Environment,
  options: ConnectionTestOptions,
): Promise<ConnectionTestResult> {
  const credentials = parseScalapayCredential(plaintext) ?? { apiKey: plaintext };

  const adapter = new ScalapayAdapter({
    credentials,
    environment,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const ping = await adapter.ping();
  const reason: ScalapayPingFailure | null = ping.reason;
  return {
    ok: ping.ok,
    latency_ms: ping.latencyMs,
    reason,
    error: ping.ok ? null : (ping.message ?? reason),
    note: scalapayConnectionNote(),
  };
}
