import { describe, expect, it } from 'vitest';

import type { PaymentRequest, RefundRequest } from '@payrata/shared';

import {
  KLARNA_BASE_URLS,
  KlarnaAdapter,
  parseKlarnaCredential,
  type KlarnaAuthorizeRequest,
} from './adapter';
import {
  KlarnaInputError,
  KlarnaRequestError,
  KlarnaResponseError,
  KlarnaTransportError,
} from './errors';

const CREDENTIALS = { username: 'klarna_user_id', password: 'klarna_shared_secret' };
const BASIC_AUTH = `Basic ${Buffer.from('klarna_user_id:klarna_shared_secret').toString('base64')}`;
const ORDER_ID = 'f3392f8b-6116-4073-ab96-e330819e2c07';

const PAYMENT: PaymentRequest = {
  merchantId: '11111111-0000-0000-0000-000000000001',
  amount: { amountMinor: 1050, currency: 'EUR' },
  reference: 'order-123',
  description: 'Test purchase',
  returnUrl: 'https://merchant.example/return',
  idempotencyKey: 'idem-1a2b3c4d',
};

const REFUND: RefundRequest = {
  providerReference: ORDER_ID,
  amount: { amountMinor: 500, currency: 'EUR' },
  idempotencyKey: 'refund-1a2b3c4d',
  reason: 'Item damaged',
};

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A scripted `fetch` that records what the adapter sent. */
function createFetch(handler: (request: RecordedRequest) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [
        key.toLowerCase(),
        value,
      ]),
    );
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    const recorded: RecordedRequest = { url, method: init?.method ?? 'GET', headers, body };
    requests.push(recorded);
    return handler(recorded);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

function adapter(
  fetchImpl: typeof fetch,
  overrides: Partial<ConstructorParameters<typeof KlarnaAdapter>[0]> = {},
): KlarnaAdapter {
  return new KlarnaAdapter({
    credentials: CREDENTIALS,
    environment: 'sandbox',
    fetchImpl,
    now: () => 1_000_000,
    ...overrides,
  });
}

const MARKETING_URL = KLARNA_BASE_URLS.sandbox;

describe('parseKlarnaCredential', () => {
  it('splits username and secret on the first colon', () => {
    expect(parseKlarnaCredential('user_id:shared_secret')).toEqual({
      username: 'user_id',
      password: 'shared_secret',
    });
  });

  it('keeps colons that belong to the secret', () => {
    expect(parseKlarnaCredential('user_id:pa:ss:word')).toEqual({
      username: 'user_id',
      password: 'pa:ss:word',
    });
  });

  it('rejects values that are not `<username>:<password>`', () => {
    expect(parseKlarnaCredential('useronly')).toBeNull();
    expect(parseKlarnaCredential(':secret')).toBeNull();
    expect(parseKlarnaCredential('user_id:')).toBeNull();
  });
});

describe('KlarnaAdapter lifecycle', () => {
  it('creates a session, returning the session id as the reference', async () => {
    const { fetchImpl, requests } = createFetch(() =>
      jsonResponse(200, {
        session_id: 'sess_1',
        client_token: 'tok',
        payment_method_categories: [],
      }),
    );

    const result = await adapter(fetchImpl).createPayment(PAYMENT);

    expect(requests[0]?.url).toBe(`${MARKETING_URL}/payments/v1/sessions`);
    expect(requests[0]?.method).toBe('POST');
    expect(requests[0]?.headers.authorization).toBe(BASIC_AUTH);
    expect(requests[0]?.body).toMatchObject({
      purchase_country: 'IT',
      purchase_currency: 'EUR',
      order_amount: 1050,
      merchant_reference1: 'order-123',
      intent: 'buy',
    });
    expect(result).toEqual({
      provider: 'klarna',
      providerReference: 'sess_1',
      status: 'initiated',
      amount: PAYMENT.amount,
    });
  });

  it('rejects a session response without a session_id', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(200, { client_token: 'tok' }));
    await expect(adapter(fetchImpl).createPayment(PAYMENT)).rejects.toBeInstanceOf(
      KlarnaResponseError,
    );
  });

  it('places an order using the authorization token', async () => {
    const { fetchImpl, requests } = createFetch(() =>
      jsonResponse(200, { order_id: ORDER_ID, redirect_url: 'https://klarna.example/redirect' }),
    );

    const authorizeRequest: KlarnaAuthorizeRequest = {
      ...PAYMENT,
      authorizationToken: 'auth_tok_1',
    };
    const result = await adapter(fetchImpl).authorize(authorizeRequest);

    expect(requests[0]?.url).toBe(`${MARKETING_URL}/payments/v1/authorizations/auth_tok_1/order`);
    expect(result.providerReference).toBe(ORDER_ID);
    expect(result.status).toBe('authorized');
  });

  it('fails fast when authorize is called without an authorization token', async () => {
    const { fetchImpl, requests } = createFetch(() => jsonResponse(200, {}));
    await expect(adapter(fetchImpl).authorize(PAYMENT)).rejects.toBeInstanceOf(KlarnaInputError);
    expect(requests).toHaveLength(0);
  });

  it('captures an order', async () => {
    const { fetchImpl, requests } = createFetch(() => jsonResponse(201, { capture_id: 'cap_1' }));
    const result = await adapter(fetchImpl).capture({
      providerReference: ORDER_ID,
      amount: { amountMinor: 500, currency: 'EUR' },
    });

    expect(requests[0]?.url).toBe(
      `${MARKETING_URL}/ordermanagement/v1/orders/${ORDER_ID}/captures`,
    );
    expect(requests[0]?.body).toEqual({ captured_amount: 500 });
    expect(result).toMatchObject({ providerReference: ORDER_ID, status: 'captured' });
  });

  it('rejects a capture response without a capture_id', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(201, {}));
    await expect(
      adapter(fetchImpl).capture({
        providerReference: ORDER_ID,
        amount: { amountMinor: 500, currency: 'EUR' },
      }),
    ).rejects.toBeInstanceOf(KlarnaResponseError);
  });

  it('refunds an order and returns the refund id', async () => {
    const { fetchImpl, requests } = createFetch(() => jsonResponse(201, { refund_id: 'ref_1' }));
    const result = await adapter(fetchImpl).refund(REFUND);

    expect(requests[0]?.url).toBe(`${MARKETING_URL}/ordermanagement/v1/orders/${ORDER_ID}/refunds`);
    expect(requests[0]?.body).toEqual({ refunded_amount: 500, description: 'Item damaged' });
    expect(result).toEqual({
      provider: 'klarna',
      providerReference: ORDER_ID,
      refundReference: 'ref_1',
      amount: REFUND.amount,
      status: 'succeeded',
    });
  });

  it('rejects a refund response without a refund_id', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(201, {}));
    await expect(adapter(fetchImpl).refund(REFUND)).rejects.toBeInstanceOf(KlarnaResponseError);
  });

  it('cancels an order, reading the amount first (the cancel endpoint answers 204)', async () => {
    const { fetchImpl, requests } = createFetch((request) =>
      request.method === 'GET'
        ? jsonResponse(200, { status: 'AUTHORIZED', order_amount: 1050, purchase_currency: 'EUR' })
        : new Response(null, { status: 204 }),
    );

    const result = await adapter(fetchImpl).cancel({ providerReference: ORDER_ID });

    expect(requests.map((request) => request.method)).toEqual(['GET', 'POST']);
    expect(requests[1]?.url).toBe(`${MARKETING_URL}/ordermanagement/v1/orders/${ORDER_ID}/cancel`);
    expect(result).toMatchObject({
      status: 'cancelled',
      amount: { amountMinor: 1050, currency: 'EUR' },
    });
  });

  describe('getStatus', () => {
    const cases: [string, string][] = [
      ['AUTHORIZED', 'authorized'],
      ['PART_CAPTURED', 'captured'],
      ['CAPTURED', 'captured'],
      ['CANCELLED', 'cancelled'],
      ['EXPIRED', 'failed'],
      ['SOMETHING_NEW', 'pending_reconciliation'],
    ];

    for (const [klarnaStatus, expected] of cases) {
      it(`maps ${klarnaStatus} to ${expected}`, async () => {
        const { fetchImpl, requests } = createFetch(() =>
          jsonResponse(200, {
            status: klarnaStatus,
            order_amount: 1050,
            purchase_currency: 'EUR',
          }),
        );
        const result = await adapter(fetchImpl).getStatus({ providerReference: ORDER_ID });
        expect(requests[0]?.url).toBe(`${MARKETING_URL}/ordermanagement/v1/orders/${ORDER_ID}`);
        expect(result.status).toBe(expected);
        expect(result.amount).toEqual({ amountMinor: 1050, currency: 'EUR' });
      });
    }

    it('rejects an order without an amount or currency', async () => {
      const { fetchImpl } = createFetch(() => jsonResponse(200, { status: 'AUTHORIZED' }));
      await expect(
        adapter(fetchImpl).getStatus({ providerReference: ORDER_ID }),
      ).rejects.toBeInstanceOf(KlarnaResponseError);
    });

    it('rejects an unsupported currency', async () => {
      const { fetchImpl } = createFetch(() =>
        jsonResponse(200, { status: 'AUTHORIZED', order_amount: 10, purchase_currency: 'XXX' }),
      );
      await expect(
        adapter(fetchImpl).getStatus({ providerReference: ORDER_ID }),
      ).rejects.toBeInstanceOf(KlarnaResponseError);
    });
  });
});

describe('KlarnaAdapter error handling', () => {
  it('raises a classified request error for a hard decline', async () => {
    const { fetchImpl } = createFetch(() =>
      jsonResponse(403, { error_code: 'REJECTED', error_message: 'Klarna declined the purchase' }),
    );

    const error = await adapter(fetchImpl)
      .createPayment(PAYMENT)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KlarnaRequestError);
    expect((error as KlarnaRequestError).category).toBe('fraud_rejection');
    expect((error as KlarnaRequestError).status).toBe(403);
  });

  it('raises an authentication failure when Klarna answers 401', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(401, {}));
    const error = await adapter(fetchImpl)
      .createPayment(PAYMENT)
      .catch((caught: unknown) => caught);
    expect((error as KlarnaRequestError).category).toBe('authentication_failed');
  });

  it('times a hanging request out as an indeterminate outcome', async () => {
    const hangingFetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof fetch;

    const error = await adapter(hangingFetch, { timeoutMs: 5 })
      .createPayment(PAYMENT)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(KlarnaTransportError);
    expect((error as KlarnaTransportError).kind).toBe('timeout');
    expect((error as KlarnaTransportError).category).toBe('unknown');
  });

  it('reports a connection refusal as a soft unavailability', async () => {
    const failingFetch = (() => Promise.reject(new Error('ECONNREFUSED'))) as typeof fetch;
    const error = await adapter(failingFetch)
      .createPayment(PAYMENT)
      .catch((caught: unknown) => caught);
    expect((error as KlarnaTransportError).kind).toBe('network');
    expect((error as KlarnaTransportError).category).toBe('provider_unavailable');
  });
});

describe('KlarnaAdapter.normalizeError', () => {
  const instance = new KlarnaAdapter({
    credentials: CREDENTIALS,
    environment: 'sandbox',
    fetchImpl: (() => Promise.reject(new Error('unused'))) as typeof fetch,
  });

  it('normalizes a provider request error, keeping the code and raw body', () => {
    const normalized = instance.normalizeError(
      new KlarnaRequestError({
        status: 429,
        providerCode: 'TOO_MANY_REQUESTS',
        category: 'retryable_technical',
        message: 'slow down',
        raw: { error_code: 'TOO_MANY_REQUESTS' },
      }),
    );
    expect(normalized).toMatchObject({
      provider: 'klarna',
      category: 'retryable_technical',
      providerCode: 'TOO_MANY_REQUESTS',
    });
  });

  it('normalizes a transport error', () => {
    expect(instance.normalizeError(new KlarnaTransportError('network', 'down'))).toMatchObject({
      provider: 'klarna',
      category: 'provider_unavailable',
    });
  });

  it('normalizes unusable input as a hard failure', () => {
    expect(instance.normalizeError(new KlarnaInputError('no token'))).toMatchObject({
      category: 'invalid_payment_information',
    });
  });

  it('holds a malformed response as unknown', () => {
    expect(instance.normalizeError(new KlarnaResponseError('bad shape', {}))).toMatchObject({
      category: 'unknown',
    });
  });

  it('holds an unrecognized error as unknown', () => {
    expect(instance.normalizeError(new Error('boom'))).toMatchObject({
      provider: 'klarna',
      category: 'unknown',
    });
    expect(instance.normalizeError('a string')).toMatchObject({ category: 'unknown' });
  });
});

describe('KlarnaAdapter.ping', () => {
  it('reports success when Klarna answers 404 (credentials were accepted)', async () => {
    const { fetchImpl, requests } = createFetch(() =>
      jsonResponse(404, { error_code: 'NO_SUCH_ORDER' }),
    );
    const result = await adapter(fetchImpl).ping();
    expect(result.ok).toBe(true);
    expect(result.reason).toBeNull();
    expect(requests[0]?.url).toContain('/ordermanagement/v1/orders/');
  });

  it('reports "no real credentials" when Klarna answers 401', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(401, {}));
    const result = await adapter(fetchImpl).ping();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('no real credentials');
  });

  it('reports an unreachable provider on a transport failure', async () => {
    const failingFetch = (() => Promise.reject(new Error('ENOTFOUND'))) as typeof fetch;
    const result = await adapter(failingFetch).ping();
    expect(result).toMatchObject({ ok: false, reason: 'provider unreachable' });
  });

  it('reports an unexpected response for other failures', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(500, { error_code: 'UNEXPECTED_ERROR' }));
    const result = await adapter(fetchImpl).ping();
    expect(result).toMatchObject({ ok: false, reason: 'unexpected response' });
  });

  it('accepts a caller-supplied base URL', async () => {
    const { fetchImpl, requests } = createFetch(() => jsonResponse(404, {}));
    await adapter(fetchImpl, { baseUrl: 'https://api.example.test/' }).ping();
    expect(requests[0]?.url.startsWith('https://api.example.test/ordermanagement')).toBe(true);
  });
});

describe('KlarnaAdapter webhook delegation', () => {
  it('verifies a valid signature through the configured signing keys', async () => {
    const rawBody = JSON.stringify({
      metadata: {
        event_id: 'e-1',
        event_type: 'payment.transaction.state-change.captured',
        occurred_at: new Date(1_000_000).toISOString(),
      },
    });
    const { computeKlarnaSignature } = await import('./webhook');
    const fetchImpl = (() => Promise.reject(new Error('unused'))) as typeof fetch;
    const instance = adapter(fetchImpl, { signingKeys: { 'key-1': 'secret' } });

    const ok = await instance.verifyWebhookSignature({
      rawBody,
      headers: {
        'klarna-signature': computeKlarnaSignature(rawBody, 'secret'),
        'klarna-signing-key-id': 'key-1',
      },
    });
    expect(ok).toBe(true);
  });

  it('parses a verified body into the canonical event', async () => {
    const rawBody = JSON.stringify({
      metadata: { event_id: 'e-2', event_type: 'payment.transaction.state-change.captured' },
      data: { order_id: ORDER_ID, order_amount: 1050, purchase_currency: 'EUR' },
    });
    const fetchImpl = (() => Promise.reject(new Error('unused'))) as typeof fetch;
    const event = await adapter(fetchImpl).parseWebhook({ rawBody, headers: {} });
    expect(event).toMatchObject({
      provider: 'klarna',
      eventId: 'e-2',
      status: 'captured',
      providerReference: ORDER_ID,
    });
  });
});
