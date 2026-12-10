/**
 * Provider connection test.
 *
 * The two supported providers are tested to different depths, and the result
 * says which one it was:
 *
 *   * klarna   — M6 wired the real adapter, so the test makes one authenticated
 *                call against Klarna's sandbox: `KlarnaAdapter.ping()`, a GET on
 *                an order id that cannot exist. Klarna authenticates before it
 *                resolves the resource, so a rejected credential answers 401
 *                (`no real credentials`) and a genuine sandbox key answers 404,
 *                which the ping reads as `ok`.
 *   * scalapay — the adapter is M7. Its test is a shape check only and says so
 *                plainly: no request is made, and `ok: true` must NOT be read as
 *                "Scalapay accepted these keys".
 *
 * Before either path, the stored value goes through {@link inspectCredential}, so
 * an absent or malformed credential fails fast with no network call. That covers
 * the realistic failure modes (never stored, Vault entry deleted behind the
 * reference, empty or truncated paste) without contacting a provider.
 *
 * The credential value never appears in the result: failures are reported as a
 * fixed message keyed by a stable code, so nothing derived from the secret can
 * reach a log or a response body.
 */
import {
  KlarnaAdapter,
  parseKlarnaCredential,
  type KlarnaPingFailure,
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

/** The disclosure that accompanies every shape-only result. */
export function connectionTestNote(provider: PaymentProvider): string {
  return `Shape validation only — no HTTP request was made to ${provider}. The ${provider} adapter is not wired yet.`;
}

/** The disclosure that accompanies every Klarna result. */
export function klarnaConnectionNote(): string {
  return 'Live Klarna sandbox call: reads a non-existent order from the Order Management API. No order is created or charged.';
}

export interface ConnectionTestResult {
  ok: boolean;
  /** Real round-trip time for Klarna; always 0 for the shape-only providers. */
  latency_ms: number;
  /** Stable machine-readable reason; null when `ok` is true. */
  reason: string | null;
  error: string | null;
  note: string;
}

export interface ConnectionTestInput {
  provider: PaymentProvider;
  /** Which environment's credential to use (Klarna picks its base URL from this). */
  environment: Environment;
  /** The decrypted credential, or null when Vault had nothing to return. */
  plaintext: string | null;
}

export interface ConnectionTestOptions {
  /** Injected HTTP client for the Klarna ping. Defaults to the global `fetch`. */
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
 * Runs the connection test. Only the Klarna path performs I/O; it is the
 * caller's job to have loaded the credential server-side (see
 * lib/providers/credentials.ts), and never to serialize the credential itself.
 */
export async function testProviderConnection(
  input: ConnectionTestInput,
  options: ConnectionTestOptions = {},
): Promise<ConnectionTestResult> {
  const { provider, plaintext } = input;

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

  // Scalapay (M7) and any provider without an adapter yet: shape-only.
  return {
    ok: true,
    latency_ms: 0,
    reason: null,
    error: null,
    note: connectionTestNote(provider),
  };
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
