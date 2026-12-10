/**
 * Provider connection test — M5 stub.
 *
 * WHAT THIS ACTUALLY TESTS
 * ------------------------
 * Nothing on the network. The Klarna and Scalapay adapters are M6/M7, so M5
 * deliberately ships no provider HTTP client: there is no sandbox endpoint to
 * call yet, and hard-coding one would mean asserting credential formats
 * (prefixes, key lengths, header names) that only the adapters can know. A test
 * that guessed at them would fail on legitimate credentials, which is worse than
 * a test that is honest about its scope.
 *
 * What it does verify is that the stored credential is *usable as a credential*:
 *
 *   * a credential reference exists for this merchant/provider/environment,
 *   * Vault returned a value for it (the entry has not been orphaned), and
 *   * the value has a plausible API-key shape — non-empty, printable ASCII, no
 *     embedded whitespace, within a sane length.
 *
 * That covers the realistic M5 failure modes (never stored, Vault entry deleted
 * behind the reference, empty or truncated paste) without contacting a provider.
 * A well-formed credential therefore returns `ok: true, latency_ms: 0` plus a
 * `note` stating that no request was made — `ok` must NOT be read as "the
 * provider accepted these keys". M6/M7 replace this module with a real
 * authenticated sandbox ping.
 *
 * The credential value never appears in the result: failures are reported as a
 * fixed message keyed by a shape-failure code, so nothing derived from the
 * secret can reach a log or a response body.
 */
import type { PaymentProvider } from '@payrata/shared';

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

/** The disclosure that accompanies every result of this stub. */
export function connectionTestNote(provider: PaymentProvider): string {
  return `Shape validation only — no HTTP request was made to ${provider}. Adapter integration lands in M6/M7.`;
}

export interface ConnectionTestResult {
  ok: boolean;
  /** Always 0: no I/O happens, so there is no latency to report. */
  latency_ms: number;
  error: string | null;
  note: string;
}

export interface ConnectionTestInput {
  provider: PaymentProvider;
  /** The decrypted credential, or null when Vault had nothing to return. */
  plaintext: string | null;
}

/**
 * Runs the stub check. Pure and synchronous: it is the caller's job to have
 * loaded the credential server-side (see lib/providers/credentials.ts).
 */
export function testProviderConnection(input: ConnectionTestInput): ConnectionTestResult {
  const failure = inspectCredential(input.plaintext);
  const note = connectionTestNote(input.provider);
  if (failure !== null) {
    return { ok: false, latency_ms: 0, error: SHAPE_FAILURE_MESSAGE[failure], note };
  }
  return { ok: true, latency_ms: 0, error: null, note };
}
