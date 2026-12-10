import { describe, expect, it } from 'vitest';

import {
  MALFORMED_KLARNA_CREDENTIAL,
  MAX_CREDENTIAL_LENGTH,
  MIN_CREDENTIAL_LENGTH,
  SHAPE_FAILURE_MESSAGE,
  STRIPE_CONNECT_NOTE,
  UNSUPPORTED_PROVIDER_TEST,
  inspectCredential,
  testProviderConnection,
} from './connection-test';

/** A value that satisfies every shape rule. */
const VALID = 'sk_test_51H8xQ2eZvKYlo2Cw';
/** A Klarna credential in its stored `<username>:<password>` shape. */
const KLARNA_VALID = 'pk_test_user_9a8b7c6d:shared_secret_1f2e3d4c';

// ---------------------------------------------------------------------------
// HTTP stubs
// ---------------------------------------------------------------------------

interface Captured {
  readonly urls: string[];
  readonly authorizations: (string | null)[];
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A `fetch` that always answers with `response`, recording what it was asked. */
function responds(response: Response): { fetchImpl: typeof fetch; captured: Captured } {
  const captured: Captured = { urls: [], authorizations: [] };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.urls.push(String(input));
    const headers = new Headers(init?.headers);
    captured.authorizations.push(headers.get('authorization'));
    return response;
  }) as typeof fetch;
  return { fetchImpl, captured };
}

/** A `fetch` that fails before any response, as an unreachable host would. */
function unreachable(): { fetchImpl: typeof fetch; captured: Captured } {
  const captured: Captured = { urls: [], authorizations: [] };
  const fetchImpl = (async () => {
    throw new Error('connect ECONNREFUSED');
  }) as typeof fetch;
  return { fetchImpl, captured };
}

/** Deterministic clock: yields each tick in order, then repeats the last. */
function clock(...ticks: number[]): () => number {
  let index = 0;
  return () => {
    const value = ticks[index] ?? ticks[ticks.length - 1] ?? 0;
    index += 1;
    return value;
  };
}

// ---------------------------------------------------------------------------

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

describe('testProviderConnection (shape gate)', () => {
  it('fails when no credential was stored', async () => {
    const result = await testProviderConnection({
      provider: 'klarna',
      environment: 'sandbox',
      plaintext: null,
    });
    expect(result.ok).toBe(false);
    expect(result.latency_ms).toBe(0);
    expect(result.reason).toBe('missing');
    expect(result.error).toBe(SHAPE_FAILURE_MESSAGE.missing);
  });

  it('fails on a blank credential', async () => {
    const result = await testProviderConnection({
      provider: 'klarna',
      environment: 'sandbox',
      plaintext: '  ',
    });
    expect(result.reason).toBe('blank');
    expect(result.error).toBe(SHAPE_FAILURE_MESSAGE.blank);
  });

  it('fails a too-short Klarna credential without making a request', async () => {
    const { fetchImpl, captured } = responds(jsonResponse(404, {}));
    const result = await testProviderConnection(
      { provider: 'klarna', environment: 'sandbox', plaintext: 'abc' },
      { fetchImpl },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('too_short');
    expect(result.latency_ms).toBe(0);
    // The shape gate short-circuits before any HTTP client is touched.
    expect(captured.urls).toEqual([]);
  });

  it('reports a Klarna credential that is not <username>:<password>', async () => {
    const { fetchImpl, captured } = responds(jsonResponse(404, {}));
    const result = await testProviderConnection(
      { provider: 'klarna', environment: 'sandbox', plaintext: VALID },
      { fetchImpl },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe(MALFORMED_KLARNA_CREDENTIAL);
    expect(result.error).toContain('<username>:<password>');
    expect(captured.urls).toEqual([]);
  });
});

describe('testProviderConnection (Klarna, live ping)', () => {
  it('reports ok when Klarna authenticates (404 NO_SUCH_ORDER)', async () => {
    const { fetchImpl, captured } = responds(
      jsonResponse(404, { error_code: 'NO_SUCH_ORDER', error_message: 'no such order' }),
    );
    const result = await testProviderConnection(
      { provider: 'klarna', environment: 'sandbox', plaintext: KLARNA_VALID },
      { fetchImpl, now: clock(1_000, 1_042) },
    );

    expect(result.ok).toBe(true);
    expect(result.reason).toBeNull();
    expect(result.error).toBeNull();
    expect(result.latency_ms).toBe(42);
    expect(result.note).toContain('Klarna sandbox');

    // It pings the sandbox order-management API with the stored Basic credentials.
    expect(captured.urls[0]).toBe(
      'https://api.playground.klarna.com/ordermanagement/v1/orders/00000000-0000-4000-8000-000000000000',
    );
    expect(captured.authorizations[0]).toMatch(/^Basic /);
  });

  it('reports "no real credentials" when Klarna rejects the key (401)', async () => {
    const { fetchImpl } = responds(jsonResponse(401, { error_code: 'UNAUTHORIZED' }));
    const result = await testProviderConnection(
      { provider: 'klarna', environment: 'sandbox', plaintext: KLARNA_VALID },
      { fetchImpl },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('no real credentials');
    expect(result.error).not.toBeNull();
  });

  it('reports "provider unreachable" when the host cannot be reached', async () => {
    const { fetchImpl } = unreachable();
    const result = await testProviderConnection(
      { provider: 'klarna', environment: 'sandbox', plaintext: KLARNA_VALID },
      { fetchImpl },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('provider unreachable');
  });

  it('reports an unexpected response for any other status', async () => {
    const { fetchImpl } = responds(jsonResponse(500, { error_code: 'UNEXPECTED_ERROR' }));
    const result = await testProviderConnection(
      { provider: 'klarna', environment: 'sandbox', plaintext: KLARNA_VALID },
      { fetchImpl },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('unexpected response');
  });

  it('targets the production host for a production credential', async () => {
    const { fetchImpl, captured } = responds(jsonResponse(404, {}));
    await testProviderConnection(
      { provider: 'klarna', environment: 'production', plaintext: KLARNA_VALID },
      { fetchImpl },
    );
    expect(captured.urls[0]?.startsWith('https://api.klarna.com/')).toBe(true);
  });
});

describe('testProviderConnection (Scalapay, live ping)', () => {
  /** A value that satisfies every shape rule and looks like a Scalapay key. */
  const SCALAPAY_VALID = 'sp_sandbox_key_9a8b7c6d5e4f';

  it('reports ok when Scalapay authenticates (404 on a non-existent token)', async () => {
    const { fetchImpl, captured } = responds(
      jsonResponse(404, { errorCode: '404', message: 'Order not found' }),
    );
    const result = await testProviderConnection(
      { provider: 'scalapay', environment: 'sandbox', plaintext: SCALAPAY_VALID },
      { fetchImpl, now: clock(2_000, 2_055) },
    );

    expect(result.ok).toBe(true);
    expect(result.reason).toBeNull();
    expect(result.error).toBeNull();
    expect(result.latency_ms).toBe(55);
    expect(result.note).toContain('Scalapay sandbox');

    // It pings the sandbox payments API with a token that cannot exist.
    expect(captured.urls[0]).toBe('https://integration.api.scalapay.com/v2/payments/0000000000');
    expect(captured.authorizations[0]).toMatch(/^Bearer /);
  });

  it('reports ok when Scalapay answers 422 (invalid token, key accepted)', async () => {
    const { fetchImpl } = responds(jsonResponse(422, { errorCode: '422' }));
    const result = await testProviderConnection(
      { provider: 'scalapay', environment: 'sandbox', plaintext: SCALAPAY_VALID },
      { fetchImpl },
    );
    expect(result.ok).toBe(true);
    expect(result.reason).toBeNull();
  });

  it('reports "no real credentials" when Scalapay rejects the key (401)', async () => {
    const { fetchImpl } = responds(jsonResponse(401, { errorCode: '401' }));
    const result = await testProviderConnection(
      { provider: 'scalapay', environment: 'sandbox', plaintext: SCALAPAY_VALID },
      { fetchImpl },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('no real credentials');
    expect(result.error).not.toBeNull();
  });

  it('reports "provider unreachable" when the host cannot be reached', async () => {
    const { fetchImpl } = unreachable();
    const result = await testProviderConnection(
      { provider: 'scalapay', environment: 'sandbox', plaintext: SCALAPAY_VALID },
      { fetchImpl },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('provider unreachable');
  });

  it('reports an unexpected response for any other status', async () => {
    const { fetchImpl } = responds(jsonResponse(500, { errorCode: '500' }));
    const result = await testProviderConnection(
      { provider: 'scalapay', environment: 'sandbox', plaintext: SCALAPAY_VALID },
      { fetchImpl },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('unexpected response');
  });

  it('targets the production host for a production credential', async () => {
    const { fetchImpl, captured } = responds(jsonResponse(404, {}));
    await testProviderConnection(
      { provider: 'scalapay', environment: 'production', plaintext: SCALAPAY_VALID },
      { fetchImpl },
    );
    expect(captured.urls[0]?.startsWith('https://api.scalapay.com/')).toBe(true);
  });

  it('does not report ok when the credential shape is wrong', async () => {
    const { fetchImpl, captured } = responds(jsonResponse(404, {}));
    const result = await testProviderConnection(
      { provider: 'scalapay', environment: 'sandbox', plaintext: 'abc' },
      { fetchImpl },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('too_short');
    // The shape gate short-circuits before any HTTP client is touched.
    expect(captured.urls).toEqual([]);
  });
});

describe('testProviderConnection (Stripe, no credential test)', () => {
  it('reports an unsupported provider without touching the network', async () => {
    const { fetchImpl, captured } = responds(jsonResponse(404, {}));
    const result = await testProviderConnection(
      { provider: 'stripe', environment: 'sandbox', plaintext: VALID },
      { fetchImpl },
    );

    expect(result.ok).toBe(false);
    expect(result.reason).toBe(UNSUPPORTED_PROVIDER_TEST);
    expect(result.error).toBe(STRIPE_CONNECT_NOTE);
    expect(result.latency_ms).toBe(0);
    // It is not silently routed into the Scalapay sandbox call.
    expect(captured.urls).toEqual([]);
  });

  it('answers the same way when no credential is present', async () => {
    const result = await testProviderConnection({
      provider: 'stripe',
      environment: 'sandbox',
      plaintext: null,
    });
    expect(result.reason).toBe(UNSUPPORTED_PROVIDER_TEST);
  });
});

describe('the result never carries the credential', () => {
  it('redacts the value for every provider and outcome', async () => {
    const results = await Promise.all([
      testProviderConnection(
        { provider: 'scalapay', environment: 'sandbox', plaintext: VALID },
        { fetchImpl: responds(jsonResponse(401, {})).fetchImpl },
      ),
      testProviderConnection(
        { provider: 'scalapay', environment: 'sandbox', plaintext: VALID },
        { fetchImpl: responds(jsonResponse(404, {})).fetchImpl },
      ),
      testProviderConnection(
        { provider: 'klarna', environment: 'sandbox', plaintext: KLARNA_VALID },
        { fetchImpl: responds(jsonResponse(401, {})).fetchImpl },
      ),
      testProviderConnection(
        { provider: 'klarna', environment: 'sandbox', plaintext: KLARNA_VALID },
        { fetchImpl: responds(jsonResponse(404, {})).fetchImpl },
      ),
    ]);

    for (const result of results) {
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(VALID);
      expect(serialized).not.toContain(KLARNA_VALID);
      expect(serialized).not.toContain('shared_secret_1f2e3d4c');
    }
  });
});
