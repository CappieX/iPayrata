import { describe, expect, it } from 'vitest';

import type { PaymentRequest, RefundRequest } from '@payrata/shared';

import {
  SCALAPAY_BASE_URLS,
  ScalapayAdapter,
  parseScalapayCredential,
  type ScalapayAuthorizeRequest,
} from './adapter';
import {
  ScalapayInputError,
  ScalapayRequestError,
  ScalapayResponseError,
  ScalapayTransportError,
} from './errors';

const API_KEY = 'sp_sandbox_key_1a2b3c4d5e6f';
const CREDENTIALS = { apiKey: API_KEY };
const BEARER = `Bearer ${API_KEY}`;
const ORDER_TOKEN = 'tok_a1b2c3d4e5f6';
const BASE = SCALAPAY_BASE_URLS.sandbox;

/** Scalapay returns a money object as a decimal string in major units. */
const money = (amount: string, currency = 'EUR'): Record<string, string> => ({
  amount,
  currency,
});

/** A `GET /v2/payments/{token}` body. */
function payment(status: string, amount = '10.50', currency = 'EUR'): Record<string, unknown> {
  return { token: ORDER_TOKEN, status, totalAmount: money(amount, currency) };
}

const PAYMENT: PaymentRequest = {
  merchantId: '11111111-0000-0000-0000-000000000001',
  amount: { amountMinor: 1050, currency: 'EUR' },
  reference: 'order-123',
  description: 'Test purchase',
  returnUrl: 'https://merchant.example/return',
  idempotencyKey: 'idem-1a2b3c4d',
};

const REFUND: RefundRequest = {
  providerReference: ORDER_TOKEN,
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
  overrides: Partial<ConstructorParameters<typeof ScalapayAdapter>[0]> = {},
): ScalapayAdapter {
  return new ScalapayAdapter({
    credentials: CREDENTIALS,
    environment: 'sandbox',
    fetchImpl,
    now: () => 1_000_000,
    ...overrides,
  });
}

describe('parseScalapayCredential', () => {
  it('uses the whole stored value as the Bearer API key', () => {
    expect(parseScalapayCredential(API_KEY)).toEqual({ apiKey: API_KEY });
  });

  it('rejects an empty value', () => {
    expect(parseScalapayCredential('')).toBeNull();
  });
});

describe('ScalapayAdapter lifecycle', () => {
  it('creates an order, returning the order token as the reference', async () => {
    const { fetchImpl, requests } = createFetch(() =>
      jsonResponse(200, { token: ORDER_TOKEN, checkoutUrl: 'https://scalapay.example/checkout' }),
    );

    const result = await adapter(fetchImpl).createPayment(PAYMENT);

    expect(requests[0]?.url).toBe(`${BASE}/v2/orders`);
    expect(requests[0]?.method).toBe('POST');
    // Bearer auth with exactly one space, as Scalapay documents it.
    expect(requests[0]?.headers.authorization).toBe(BEARER);
    expect(requests[0]?.headers['idempotency-key']).toBe(PAYMENT.idempotencyKey);
    expect(requests[0]?.body).toMatchObject({
      // Scalapay speaks decimal strings in major units, not minor units.
      totalAmount: { amount: '10.50', currency: 'EUR' },
      merchant: {
        redirectConfirmUrl: PAYMENT.returnUrl,
        redirectCancelUrl: PAYMENT.returnUrl,
      },
      merchantReference: 'order-123',
      items: [{ name: 'Test purchase', quantity: 1, price: { amount: '10.50', currency: 'EUR' } }],
      product: 'pay-in-3',
      type: 'online',
    });
    expect(result).toEqual({
      provider: 'scalapay',
      providerReference: ORDER_TOKEN,
      status: 'initiated',
      amount: PAYMENT.amount,
    });
  });

  it('includes caller-supplied order context when present', async () => {
    const { fetchImpl, requests } = createFetch(() => jsonResponse(200, { token: ORDER_TOKEN }));
    const request: PaymentRequest = {
      ...PAYMENT,
      consumer: { email: 'buyer@example.com' },
      shipping: { countryCode: 'IT' },
      product: 'pay-in-4',
    } as PaymentRequest;

    await adapter(fetchImpl).createPayment(request);

    expect(requests[0]?.body).toMatchObject({
      consumer: { email: 'buyer@example.com' },
      shipping: { countryCode: 'IT' },
      product: 'pay-in-4',
    });
  });

  it('rejects an order response without a token', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(200, { checkoutUrl: 'https://x' }));
    await expect(adapter(fetchImpl).createPayment(PAYMENT)).rejects.toBeInstanceOf(
      ScalapayResponseError,
    );
  });

  it('authorizes by reading the order the customer completed on Scalapay', async () => {
    const { fetchImpl, requests } = createFetch(() => jsonResponse(200, payment('authorized')));
    const authorizeRequest: ScalapayAuthorizeRequest = { ...PAYMENT, orderToken: ORDER_TOKEN };

    const result = await adapter(fetchImpl).authorize(authorizeRequest);

    expect(requests[0]?.url).toBe(`${BASE}/v2/payments/${ORDER_TOKEN}`);
    expect(requests[0]?.method).toBe('GET');
    expect(result).toEqual({
      provider: 'scalapay',
      providerReference: ORDER_TOKEN,
      status: 'authorized',
      amount: { amountMinor: 1050, currency: 'EUR' },
    });
  });

  it('fails fast when authorize is called without an order token', async () => {
    const { fetchImpl, requests } = createFetch(() => jsonResponse(200, {}));
    await expect(adapter(fetchImpl).authorize(PAYMENT)).rejects.toBeInstanceOf(ScalapayInputError);
    expect(requests).toHaveLength(0);
  });

  it('captures an order', async () => {
    const { fetchImpl, requests } = createFetch(() => jsonResponse(200, { token: ORDER_TOKEN }));
    const result = await adapter(fetchImpl).capture({
      providerReference: ORDER_TOKEN,
      amount: { amountMinor: 500, currency: 'EUR' },
    });

    expect(requests[0]?.url).toBe(`${BASE}/v2/payments/capture`);
    expect(requests[0]?.body).toEqual({
      token: ORDER_TOKEN,
      amount: { amount: '5.00', currency: 'EUR' },
    });
    expect(result).toEqual({
      provider: 'scalapay',
      providerReference: ORDER_TOKEN,
      status: 'captured',
      amount: { amountMinor: 500, currency: 'EUR' },
    });
  });

  it('refunds an order and returns the refund token', async () => {
    const { fetchImpl, requests } = createFetch(() =>
      jsonResponse(201, {
        token: ORDER_TOKEN,
        amount: { amount: '5.00', currency: 'EUR' },
        merchantReference: 'order-123',
        merchantRefundReference: REFUND.idempotencyKey,
        refundToken: 'ref_1',
        refundedAt: '2026-12-11T12:00:00.000Z',
      }),
    );

    const result = await adapter(fetchImpl).refund(REFUND);

    expect(requests[0]?.url).toBe(`${BASE}/v2/payments/${ORDER_TOKEN}/refund`);
    expect(requests[0]?.headers['idempotency-key']).toBe(REFUND.idempotencyKey);
    expect(requests[0]?.body).toEqual({
      refundAmount: { amount: '5.00', currency: 'EUR' },
      merchantRefundReference: REFUND.idempotencyKey,
    });
    expect(result).toEqual({
      provider: 'scalapay',
      providerReference: ORDER_TOKEN,
      refundReference: 'ref_1',
      amount: REFUND.amount,
      status: 'succeeded',
    });
  });

  it('rejects a refund response without a refund token', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(201, { token: ORDER_TOKEN }));
    await expect(adapter(fetchImpl).refund(REFUND)).rejects.toBeInstanceOf(ScalapayResponseError);
  });

  it('cancels an order, reading the amount first (void answers without one)', async () => {
    const { fetchImpl, requests } = createFetch((request) =>
      request.method === 'GET'
        ? jsonResponse(200, payment('authorized'))
        : jsonResponse(200, { token: ORDER_TOKEN, voidedAt: '2026-12-11T12:00:00.000Z' }),
    );

    const result = await adapter(fetchImpl).cancel({ providerReference: ORDER_TOKEN });

    expect(requests.map((request) => request.method)).toEqual(['GET', 'POST']);
    expect(requests[1]?.url).toBe(`${BASE}/v2/payments/${ORDER_TOKEN}/void`);
    expect(result).toEqual({
      provider: 'scalapay',
      providerReference: ORDER_TOKEN,
      status: 'cancelled',
      amount: { amountMinor: 1050, currency: 'EUR' },
    });
  });

  describe('getStatus', () => {
    const cases: [string, string][] = [
      ['created', 'initiated'],
      ['authorized', 'authorized'],
      ['charged', 'captured'],
      ['refunded', 'captured'],
      ['expired', 'failed'],
      ['something_new', 'pending_reconciliation'],
    ];

    for (const [scalapayStatus, expected] of cases) {
      it(`maps ${scalapayStatus} to ${expected}`, async () => {
        const { fetchImpl, requests } = createFetch(() =>
          jsonResponse(200, payment(scalapayStatus)),
        );
        const result = await adapter(fetchImpl).getStatus({ providerReference: ORDER_TOKEN });
        expect(requests[0]?.url).toBe(`${BASE}/v2/payments/${ORDER_TOKEN}`);
        expect(result.status).toBe(expected);
        expect(result.amount).toEqual({ amountMinor: 1050, currency: 'EUR' });
      });
    }

    it('rejects a payment without an amount or status', async () => {
      const { fetchImpl } = createFetch(() => jsonResponse(200, { token: ORDER_TOKEN }));
      await expect(
        adapter(fetchImpl).getStatus({ providerReference: ORDER_TOKEN }),
      ).rejects.toBeInstanceOf(ScalapayResponseError);
    });

    it('rejects an unsupported currency', async () => {
      const { fetchImpl } = createFetch(() =>
        jsonResponse(200, payment('authorized', '10.50', 'XXX')),
      );
      await expect(
        adapter(fetchImpl).getStatus({ providerReference: ORDER_TOKEN }),
      ).rejects.toBeInstanceOf(ScalapayResponseError);
    });
  });
});

describe('ScalapayAdapter error handling', () => {
  it('raises a classified request error for a hard rejection', async () => {
    const { fetchImpl } = createFetch(() =>
      jsonResponse(403, {
        errorCode: '403',
        errorId: 'error-abc',
        message: 'Product not enabled',
        httpStatusCode: 403,
      }),
    );

    const error = await adapter(fetchImpl)
      .createPayment(PAYMENT)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ScalapayRequestError);
    expect((error as ScalapayRequestError).category).toBe('provider_rejected');
    expect((error as ScalapayRequestError).status).toBe(403);
  });

  it('classifies a 400 as invalid payment information', async () => {
    const { fetchImpl } = createFetch(() =>
      jsonResponse(400, { errorCode: '400', message: 'startDate cannot be greater than endDate' }),
    );
    const error = await adapter(fetchImpl)
      .createPayment(PAYMENT)
      .catch((caught: unknown) => caught);
    expect((error as ScalapayRequestError).category).toBe('invalid_payment_information');
  });

  it('raises an authentication failure when Scalapay answers 401', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(401, {}));
    const error = await adapter(fetchImpl)
      .createPayment(PAYMENT)
      .catch((caught: unknown) => caught);
    expect((error as ScalapayRequestError).category).toBe('authentication_failed');
  });

  it('holds a 408 as an indeterminate outcome rather than a soft retry', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(408, {}));
    const error = await adapter(fetchImpl)
      .createPayment(PAYMENT)
      .catch((caught: unknown) => caught);
    expect((error as ScalapayRequestError).category).toBe('unknown');
  });

  it('times a hanging request out as an indeterminate outcome', async () => {
    const hangingFetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as typeof fetch;

    const error = await adapter(hangingFetch, { timeoutMs: 5 })
      .createPayment(PAYMENT)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ScalapayTransportError);
    expect((error as ScalapayTransportError).kind).toBe('timeout');
    expect((error as ScalapayTransportError).category).toBe('unknown');
  });

  it('reports a connection refusal as a soft unavailability', async () => {
    const failingFetch = (() => Promise.reject(new Error('ECONNREFUSED'))) as typeof fetch;
    const error = await adapter(failingFetch)
      .createPayment(PAYMENT)
      .catch((caught: unknown) => caught);
    expect((error as ScalapayTransportError).kind).toBe('network');
    expect((error as ScalapayTransportError).category).toBe('provider_unavailable');
  });
});

describe('ScalapayAdapter.normalizeError', () => {
  const instance = new ScalapayAdapter({
    credentials: CREDENTIALS,
    environment: 'sandbox',
    fetchImpl: (() => Promise.reject(new Error('unused'))) as typeof fetch,
  });

  it('normalizes a provider request error, keeping the code and raw body', () => {
    const normalized = instance.normalizeError(
      new ScalapayRequestError({
        status: 429,
        providerCode: '429',
        category: 'retryable_technical',
        message: 'slow down',
        raw: { errorCode: '429' },
      }),
    );
    expect(normalized).toMatchObject({
      provider: 'scalapay',
      category: 'retryable_technical',
      providerCode: '429',
    });
  });

  it('normalizes a transport error', () => {
    expect(instance.normalizeError(new ScalapayTransportError('network', 'down'))).toMatchObject({
      provider: 'scalapay',
      category: 'provider_unavailable',
    });
  });

  it('normalizes unusable input as a hard failure', () => {
    expect(instance.normalizeError(new ScalapayInputError('no token'))).toMatchObject({
      category: 'invalid_payment_information',
    });
  });

  it('holds a malformed response as unknown', () => {
    expect(instance.normalizeError(new ScalapayResponseError('bad shape', {}))).toMatchObject({
      category: 'unknown',
    });
  });

  it('holds an unrecognized error as unknown', () => {
    expect(instance.normalizeError(new Error('boom'))).toMatchObject({
      provider: 'scalapay',
      category: 'unknown',
    });
    expect(instance.normalizeError('a string')).toMatchObject({ category: 'unknown' });
  });
});

describe('ScalapayAdapter.ping', () => {
  it('reports success when Scalapay answers 404 (credentials were accepted)', async () => {
    const { fetchImpl, requests } = createFetch(() =>
      jsonResponse(404, { errorCode: '404', message: 'Order not found' }),
    );
    const result = await adapter(fetchImpl).ping();
    expect(result.ok).toBe(true);
    expect(result.reason).toBeNull();
    // It probes a token that cannot exist, so no real order is touched.
    expect(requests[0]?.url).toBe(`${BASE}/v2/payments/0000000000`);
  });

  it('reports success when Scalapay answers 422 (token is invalid, key was accepted)', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(422, { errorCode: '422' }));
    const result = await adapter(fetchImpl).ping();
    expect(result.ok).toBe(true);
    expect(result.reason).toBeNull();
  });

  it('reports "no real credentials" when Scalapay answers 401', async () => {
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
    const { fetchImpl } = createFetch(() => jsonResponse(500, { errorCode: '500' }));
    const result = await adapter(fetchImpl).ping();
    expect(result).toMatchObject({ ok: false, reason: 'unexpected response' });
  });

  it('accepts a caller-supplied base URL', async () => {
    const { fetchImpl, requests } = createFetch(() => jsonResponse(404, {}));
    await adapter(fetchImpl, { baseUrl: 'https://api.example.test/' }).ping();
    expect(requests[0]?.url.startsWith('https://api.example.test/v2/payments/')).toBe(true);
  });
});

describe('ScalapayAdapter webhook delegation', () => {
  /** A fixed clock inside the freshness window, shared by the delegation tests. */
  const WEBHOOK_NOW = Date.parse('2026-12-11T12:00:00.000Z');
  const WEBHOOK_TIMESTAMP = String(WEBHOOK_NOW);

  it('verifies a valid signature through the configured API key', async () => {
    const rawBody = JSON.stringify({
      merchantReference: 'order-123',
      totalAmount: 40.7,
      status: 'charged',
      orderToken: ORDER_TOKEN,
    });
    const { computeScalapaySignature } = await import('./webhook');
    const fetchImpl = (() => Promise.reject(new Error('unused'))) as typeof fetch;
    const instance = adapter(fetchImpl, { now: () => WEBHOOK_NOW });

    const ok = await instance.verifyWebhookSignature({
      rawBody,
      headers: {
        'x-scalapay-hmac-v1': computeScalapaySignature(rawBody, WEBHOOK_TIMESTAMP, API_KEY),
        'x-scalapay-timestamp': WEBHOOK_TIMESTAMP,
      },
    });
    expect(ok).toBe(true);
  });

  it('rejects a signature made with a different key', async () => {
    const rawBody = JSON.stringify({ orderToken: ORDER_TOKEN, status: 'charged' });
    const { computeScalapaySignature } = await import('./webhook');
    const fetchImpl = (() => Promise.reject(new Error('unused'))) as typeof fetch;

    const ok = await adapter(fetchImpl, { now: () => WEBHOOK_NOW }).verifyWebhookSignature({
      rawBody,
      headers: {
        'x-scalapay-hmac-v1': computeScalapaySignature(rawBody, WEBHOOK_TIMESTAMP, 'other-key'),
        'x-scalapay-timestamp': WEBHOOK_TIMESTAMP,
      },
    });
    expect(ok).toBe(false);
  });

  it('parses a verified body into the canonical event', async () => {
    const rawBody = JSON.stringify({
      merchantReference: 'order-123',
      totalAmount: 10.5,
      status: 'charged',
      orderToken: ORDER_TOKEN,
      orderDetails: { totalAmount: { amount: '10.50', currency: 'EUR' } },
    });
    const fetchImpl = (() => Promise.reject(new Error('unused'))) as typeof fetch;
    const event = await adapter(fetchImpl).parseWebhook({ rawBody, headers: {} });
    expect(event).toMatchObject({
      provider: 'scalapay',
      eventId: `${ORDER_TOKEN}:charged`,
      eventType: 'charged',
      providerReference: ORDER_TOKEN,
      status: 'captured',
      amount: { amountMinor: 1050, currency: 'EUR' },
    });
  });
});
