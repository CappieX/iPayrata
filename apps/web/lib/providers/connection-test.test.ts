import { describe, expect, it } from 'vitest';

import {
  MAX_CREDENTIAL_LENGTH,
  MIN_CREDENTIAL_LENGTH,
  SHAPE_FAILURE_MESSAGE,
  inspectCredential,
  testProviderConnection,
} from './connection-test';

/** A value that satisfies every shape rule. */
const VALID = 'sk_test_51H8xQ2eZvKYlo2Cw';

describe('inspectCredential', () => {
  it('accepts a well-formed credential', () => {
    expect(inspectCredential(VALID)).toBeNull();
  });

  it('accepts the shortest permitted value', () => {
    expect(inspectCredential('a'.repeat(MIN_CREDENTIAL_LENGTH))).toBeNull();
  });

  it('accepts the longest permitted value', () => {
    expect(inspectCredential('a'.repeat(MAX_CREDENTIAL_LENGTH))).toBeNull();
  });

  it('reports an absent credential', () => {
    expect(inspectCredential(null)).toBe('missing');
  });

  it('reports an empty credential', () => {
    expect(inspectCredential('')).toBe('blank');
  });

  it('reports a whitespace-only credential', () => {
    expect(inspectCredential('   \t\n')).toBe('blank');
  });

  it('reports an internal whitespace as non-printable', () => {
    expect(inspectCredential('sk_live_abc def')).toBe('not_printable');
  });

  it('reports a non-ASCII value as non-printable', () => {
    expect(inspectCredential('sk_live_café0123')).toBe('not_printable');
  });

  it('reports a value below the minimum length', () => {
    expect(inspectCredential('abcde')).toBe('too_short');
  });

  it('reports a value above the maximum length', () => {
    expect(inspectCredential('a'.repeat(MAX_CREDENTIAL_LENGTH + 1))).toBe('too_long');
  });
});

describe('testProviderConnection (M5 stub)', () => {
  it('passes a well-formed credential with zero latency', () => {
    const result = testProviderConnection({ provider: 'klarna', plaintext: VALID });
    expect(result.ok).toBe(true);
    expect(result.latency_ms).toBe(0);
    expect(result.error).toBeNull();
  });

  it('states that no provider request was made', () => {
    const result = testProviderConnection({ provider: 'scalapay', plaintext: VALID });
    expect(result.note).toContain('no HTTP request was made');
    expect(result.note).toContain('scalapay');
    expect(result.note).toContain('M6/M7');
  });

  it('fails when no credential was stored', () => {
    const result = testProviderConnection({ provider: 'klarna', plaintext: null });
    expect(result.ok).toBe(false);
    expect(result.latency_ms).toBe(0);
    expect(result.error).toBe(SHAPE_FAILURE_MESSAGE.missing);
  });

  it('fails on a blank credential', () => {
    expect(testProviderConnection({ provider: 'klarna', plaintext: '  ' }).error).toBe(
      SHAPE_FAILURE_MESSAGE.blank,
    );
  });

  it('does not report ok when the credential shape is wrong', () => {
    const result = testProviderConnection({ provider: 'klarna', plaintext: 'abc' });
    expect(result.ok).toBe(false);
    expect(result.error).toBe(SHAPE_FAILURE_MESSAGE.too_short);
  });

  it('never echoes the credential in its result', () => {
    for (const plaintext of [VALID, ' abc ', 'sk_live_abc def', 'a'.repeat(4096)]) {
      const serialized = JSON.stringify(testProviderConnection({ provider: 'klarna', plaintext }));
      expect(serialized).not.toContain(plaintext);
      expect(serialized).not.toContain(plaintext.trim());
    }
  });
});
