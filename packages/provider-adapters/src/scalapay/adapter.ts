import {
  fromMinorUnits,
  isSupportedCurrency,
  minorUnitExponent,
  toMinorUnits,
  type Environment,
  type Money,
  type NormalizedProviderError,
  type ParsedWebhookEvent,
  type PaymentProvider,
  type PaymentRequest,
  type ProviderPaymentResult,
  type RefundRequest,
  type RefundResult,
  type TransactionStatus,
} from '@payrata/shared';

import type {
  CaptureInput,
  PaymentProviderAdapter,
  ReferenceInput,
  WebhookInput,
} from '../adapter';
import {
  ScalapayInputError,
  ScalapayRequestError,
  ScalapayResponseError,
  ScalapayTransportError,
  scalapayRequestError,
} from './errors';
import { mapScalapayPaymentStatus, parseScalapayWebhook, verifyScalapayWebhook } from './webhook';

/**
 * Scalapay adapter (M7), sandbox-first.
 *
 * API surface used
 * ----------------
 *   POST /v2/orders                        create an order -> { token, checkoutUrl }
 *   GET  /v2/payments/{token}              read an order/payment
 *   POST /v2/payments/capture              capture an order
 *   POST /v2/payments/{token}/refund       refund a captured payment
 *   POST /v2/payments/{token}/void         void an authorization (cancel)
 *
 * Docs relied on:
 *   * API architecture (base URLs, auth, error shape) —
 *     https://developers.scalapay.com/reference/api-architecture
 *   * Create order        — https://developers.scalapay.com/reference/post_v2-orders
 *   * Get payment         — https://developers.scalapay.com/reference/get_v2-payments-token
 *   * Capture payment     — https://developers.scalapay.com/reference/post_v2-payments-capture
 *   * Refund payment      — https://developers.scalapay.com/reference/post_v2-payments-token-refund
 *   * Void payment        — https://developers.scalapay.com/reference/post_v2-payments-token-void
 *   * Webhook data model  — https://developers.scalapay.com/reference/wehook-data-model
 *   * Webhook signature   — https://developers.scalapay.com/reference/messages-validation
 *
 * Base URLs: integration sandbox is `https://integration.api.scalapay.com`;
 * production is `https://api.scalapay.com`. {@link SCALAPAY_BASE_URLS} maps both.
 *
 * Authentication is a Bearer token — `Authorization: Bearer <secret key>` with
 * exactly one space (Scalapay's own emphasis). The secret is the merchant's API
 * key (sandbox keys and production keys differ, both usually prefixed `sp_`; the
 * wrong environment's key yields 401). A Vault credential for Scalapay is
 * therefore the single API key string — see {@link parseScalapayCredential}.
 *
 * Amounts: Scalapay speaks decimal strings in major units
 * (`{ "amount": "10.50", "currency": "EUR" }`), unlike Klarna's integer minor
 * units. {@link ScalapayAdapter} converts at the boundary in both directions.
 *
 * Lifecycle references
 * --------------------
 * Scalapay authorises on its own hosted page, not through an API call: the
 * abort/redirect flow is create order -> consumer authorises on Scalapay ->
 * merchant confirms. `createPayment` therefore returns the order `token`; a
 * later `authorize` call simply confirmed the customer finished on Scalapay's
 * page by reading `/v2/payments/{token}` and returning its state. Every later
 * operation (capture / refund / void / getStatus) works on that same `token`, so
 * `providerReference` is stable across the lifecycle.
 *
 * Error classification (soft / hard / unknown)
 * --------------------------------------------
 * Scalapay reports a failure as an HTTP status plus a JSON body
 * (`{ errorCode, errorId, message, httpStatusCode }`). `classifyScalapayError`
 * (see ./errors.ts) turns that into the platform's `ErrorCategory`; the
 * retryability of each category — and therefore whether M9's waterfall may fall
 * back — is defined once in @payrata/payments. The full table, which is the
 * machine-readable `SCALAPAY_ERROR_MAPPINGS` twin and must be kept in step with
 * it:
 *
 * | Status | errorCode                          | Category                    | Class   |
 * | ------ | ---------------------------------- | --------------------------- | ------- |
 * | 401    | * (any)                            | authentication_failed       | hard    |
 * | 400    | * (any)                            | invalid_payment_information | hard    |
 * | 400    | ORDER_AMOUNT_EXCEEDS_MAXIMUM_LIMIT | invalid_payment_information | hard    |
 * | 403    | * (any)                            | provider_rejected           | hard    |
 * | 404    | * (any)                            | invalid_payment_information | hard    |
 * | 409    | * (any)                            | provider_rejected           | hard    |
 * | 422    | * (any)                            | invalid_payment_information | hard    |
 * | 429    | * (any)                            | retryable_technical         | soft    |
 * | 500    | * (any)                            | provider_outage             | soft    |
 * | 502    | * (any)                            | provider_unavailable        | soft    |
 * | 503    | * (any)                            | provider_unavailable        | soft    |
 * | 504    | * (any)                            | provider_unavailable        | soft    |
 *
 * Fallbacks that are not in the table but are implemented by
 * `classifyScalapayError`: an unlisted 5xx -> `provider_outage` (502/503/504 ->
 * `provider_unavailable`); **408 -> unknown** (the request may have been
 * applied, so it must never be treated as a soft retry — that is what causes
 * double charges); any other 4xx -> `provider_rejected`; anything else, and a
 * transport failure with no status, -> unknown (held for reconciliation).
 */

/** Current documented Scalapay base URLs per environment. */
export const SCALAPAY_BASE_URLS: Readonly<Record<Environment, string>> = {
  sandbox: 'https://integration.api.scalapay.com',
  production: 'https://api.scalapay.com',
};

/** Default per-request timeout, in milliseconds. */
export const SCALAPAY_DEFAULT_TIMEOUT_MS = 15_000;

/** Product used when the caller does not choose one. */
export const SCALAPAY_DEFAULT_PRODUCT = 'pay-in-3';

/**
 * Optional order context a caller may attach to a `createPayment` request.
 *
 * The canonical `PaymentRequest` carries no consumer, address or line-item
 * data, but Scalapay requires `consumer`, `shipping` and `items`. When the
 * checkout context is available (M8) the caller passes it here; when it is not,
 * the adapter sends only what it can derive and lets Scalapay reject the order
 * with a validation error rather than inventing customer data.
 */
export interface ScalapayOrderExtensions {
  readonly consumer?: Record<string, unknown>;
  readonly shipping?: Record<string, unknown>;
  readonly billing?: Record<string, unknown>;
  readonly items?: readonly Record<string, unknown>[];
  /** `pay-in-3` | `pay-in-4` | `later` | `pay-now-standalone`. */
  readonly product?: string;
  /** `online` | `offline` | `link`. */
  readonly type?: string;
}

/** Scalapay's API credential: a single Bearer secret key. */
export interface ScalapayCredentials {
  readonly apiKey: string;
}

/** Body of an `authorize` call: the order token returned by `createPayment`. */
export interface ScalapayAuthorizeRequest extends PaymentRequest {
  /** Order token returned by {@link ScalapayAdapter.createPayment}. */
  readonly orderToken: string;
}

export interface ScalapayAdapterConfig {
  readonly credentials: ScalapayCredentials;
  readonly environment: Environment;
  /** Default product (`pay-in-3` unless overridden). */
  readonly product?: string;
  /** Order validity window in ms; omitted when not set. */
  readonly orderExpiryMilliseconds?: number;
  /** Base URL override (tests, regional hosts). Defaults per environment. */
  readonly baseUrl?: string;
  /** Webhook freshness window, in ms. Defaults to 5 minutes. */
  readonly webhookToleranceMs?: number;
  /** Per-request timeout, in ms. */
  readonly timeoutMs?: number;
  /** Injected HTTP client; defaults to the global `fetch`. */
  readonly fetchImpl?: typeof fetch;
  /** Injectable clock (ms since epoch) for tests. */
  readonly now?: () => number;
}

/** Stable machine-readable failure reasons a ping can report. */
export type ScalapayPingFailure =
  'no real credentials' | 'provider unreachable' | 'unexpected response';

export interface ScalapayPingResult {
  readonly ok: boolean;
  readonly reason: ScalapayPingFailure | null;
  readonly message: string | null;
  readonly latencyMs: number;
}

/** Unrecognised payment statuses are held rather than assumed failed. */
const UNKNOWN_PAYMENT_STATUS: TransactionStatus = 'pending_reconciliation';

/**
 * Wraps a stored Scalapay credential.
 *
 * Scalapay needs a single value (the Bearer API key), so the stored string is
 * used as-is. Returns null when there is nothing to use. The value is never
 * logged or echoed back.
 */
export function parseScalapayCredential(plaintext: string): ScalapayCredentials | null {
  return plaintext.length > 0 ? { apiKey: plaintext } : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function readString(source: unknown, key: string): string | null {
  const record = asRecord(source);
  if (!record) {
    return null;
  }
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Reads a Scalapay money object `{ amount: "10.50", currency: "EUR" }`. */
function readMoney(source: unknown): Money | null {
  const record = asRecord(source);
  if (!record) {
    return null;
  }
  const currency = record['currency'];
  if (typeof currency !== 'string' || !isSupportedCurrency(currency)) {
    return null;
  }
  const raw = record['amount'];
  const major = typeof raw === 'string' ? Number(raw) : raw;
  if (typeof major !== 'number' || !Number.isFinite(major)) {
    return null;
  }
  return { amountMinor: toMinorUnits(major, currency), currency };
}

/** Encodes canonical minor units as Scalapay's decimal-string money object. */
function moneyBody(money: Money): { amount: string; currency: string } {
  return {
    amount: fromMinorUnits(money.amountMinor, money.currency).toFixed(
      minorUnitExponent(money.currency),
    ),
    currency: money.currency,
  };
}

/** Reads the optional Scalapay order context a caller attached to the request. */
function readOrderExtensions(request: PaymentRequest): ScalapayOrderExtensions {
  return request as PaymentRequest & ScalapayOrderExtensions;
}

/** Reads the order token a caller attached to an `authorize` request. */
function readOrderToken(request: PaymentRequest): string {
  const token = (request as { orderToken?: unknown }).orderToken;
  if (typeof token !== 'string' || token.length === 0) {
    throw new ScalapayInputError(
      'Scalapay authorize requires the order token returned by createPayment; pass it as ' +
        '`orderToken` on the request.',
    );
  }
  return token;
}

export class ScalapayAdapter implements PaymentProviderAdapter {
  readonly provider: PaymentProvider = 'scalapay';

  readonly #baseUrl: string;
  readonly #credentials: ScalapayCredentials;
  readonly #product: string;
  readonly #orderExpiryMs: number | null;
  readonly #webhookToleranceMs: number;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;

  constructor(config: ScalapayAdapterConfig) {
    this.#credentials = config.credentials;
    this.#baseUrl = (config.baseUrl ?? SCALAPAY_BASE_URLS[config.environment]).replace(/\/$/, '');
    this.#product = config.product ?? SCALAPAY_DEFAULT_PRODUCT;
    this.#orderExpiryMs = config.orderExpiryMilliseconds ?? null;
    this.#webhookToleranceMs = config.webhookToleranceMs ?? 5 * 60 * 1000;
    this.#timeoutMs = config.timeoutMs ?? SCALAPAY_DEFAULT_TIMEOUT_MS;
    this.#fetch = config.fetchImpl ?? fetch;
    this.#now = config.now ?? Date.now;
  }

  // -- Lifecycle -----------------------------------------------------------

  async createPayment(request: PaymentRequest): Promise<ProviderPaymentResult> {
    const { body } = await this.#request(
      'POST',
      '/v2/orders',
      this.#orderPayload(request),
      request.idempotencyKey,
    );
    const token = readString(body, 'token');
    if (token === null) {
      throw new ScalapayResponseError(
        'Scalapay did not return a token for the created order.',
        body,
      );
    }
    return {
      provider: this.provider,
      providerReference: token,
      status: 'initiated',
      amount: request.amount,
    };
  }

  async authorize(request: PaymentRequest): Promise<ProviderPaymentResult> {
    // Scalapay authorizes on its own hosted page; there is no authorize API
    // call. This confirms the customer completed that step by reading the order.
    const orderToken = readOrderToken(request);
    const payment = await this.#readPayment(orderToken);
    return {
      provider: this.provider,
      providerReference: orderToken,
      status: payment.status,
      amount: payment.amount,
    };
  }

  async capture(input: CaptureInput): Promise<ProviderPaymentResult> {
    await this.#request('POST', '/v2/payments/capture', {
      token: input.providerReference,
      amount: moneyBody(input.amount),
    });
    return {
      provider: this.provider,
      providerReference: input.providerReference,
      status: 'captured',
      amount: input.amount,
    };
  }

  async refund(request: RefundRequest): Promise<RefundResult> {
    const { body } = await this.#request(
      'POST',
      `/v2/payments/${encodeURIComponent(request.providerReference)}/refund`,
      // Scalapay has no free-text reason on a refund; the caller's idempotency
      // key doubles as the merchant-side reference so the refund can be traced.
      {
        refundAmount: moneyBody(request.amount),
        merchantRefundReference: request.idempotencyKey,
      },
      request.idempotencyKey,
    );
    const refundToken = readString(body, 'refundToken');
    if (refundToken === null) {
      throw new ScalapayResponseError('Scalapay did not return a refundToken.', body);
    }
    return {
      provider: this.provider,
      providerReference: request.providerReference,
      refundReference: refundToken,
      amount: request.amount,
      // Scalapay registers the refund synchronously and returns its token;
      // settlement happens later and is confirmed by the refund webhook.
      status: 'succeeded',
    };
  }

  async cancel(input: ReferenceInput): Promise<ProviderPaymentResult> {
    // Read the order first: void answers without an amount, and reading it also
    // fails fast when the order cannot be voided.
    const payment = await this.#readPayment(input.providerReference);
    await this.#request(
      'POST',
      `/v2/payments/${encodeURIComponent(input.providerReference)}/void`,
      {},
    );
    return {
      provider: this.provider,
      providerReference: input.providerReference,
      status: 'cancelled',
      amount: payment.amount,
    };
  }

  async getStatus(input: ReferenceInput): Promise<ProviderPaymentResult> {
    const payment = await this.#readPayment(input.providerReference);
    return {
      provider: this.provider,
      providerReference: input.providerReference,
      status: payment.status,
      amount: payment.amount,
    };
  }

  // -- Webhooks ------------------------------------------------------------

  async parseWebhook(input: WebhookInput): Promise<ParsedWebhookEvent> {
    return { provider: this.provider, ...parseScalapayWebhook(input, this.#now) };
  }

  async verifyWebhookSignature(input: WebhookInput): Promise<boolean> {
    return verifyScalapayWebhook(input, {
      apiKey: this.#credentials.apiKey,
      toleranceMs: this.#webhookToleranceMs,
      now: this.#now,
    }).ok;
  }

  // -- Errors --------------------------------------------------------------

  normalizeError(error: unknown): NormalizedProviderError {
    if (error instanceof ScalapayRequestError) {
      return {
        provider: this.provider,
        category: error.category,
        message: error.message,
        ...(error.providerCode !== null ? { providerCode: error.providerCode } : {}),
        raw: error.raw,
      };
    }
    if (error instanceof ScalapayTransportError || error instanceof ScalapayInputError) {
      return { provider: this.provider, category: error.category, message: error.message };
    }
    if (error instanceof ScalapayResponseError) {
      return {
        provider: this.provider,
        category: 'unknown',
        message: error.message,
        raw: error.raw,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      provider: this.provider,
      category: 'unknown',
      message: `Unrecognized Scalapay error: ${message}`,
      raw: error,
    };
  }

  // -- Connection test -----------------------------------------------------

  /**
   * Minimal authenticated request, used by `POST /api/providers/:id/test`.
   *
   * Scalapay has no ping endpoint, so this reads a random order token from the
   * payments API — a token that cannot exist, so the call never touches a real
   * order or moves money. Scalapay authenticates before it resolves the
   * resource:
   *   * a 404 (token not found) or 422 (invalid token) proves the credentials
   *     were accepted, and
   *   * a 401 proves they were not.
   *
   * An unknown key therefore yields `ok: false, reason: 'no real credentials'`;
   * a genuine sandbox key yields `ok: true`.
   */
  async ping(): Promise<ScalapayPingResult> {
    const started = this.#now();
    const elapsed = (): number => this.#now() - started;
    const probeToken = '0000000000';

    try {
      await this.#request('GET', `/v2/payments/${probeToken}`);
      return { ok: true, reason: null, message: null, latencyMs: elapsed() };
    } catch (error) {
      if (error instanceof ScalapayRequestError && (error.status === 404 || error.status === 422)) {
        // The token does not exist, but the request was authenticated.
        return { ok: true, reason: null, message: null, latencyMs: elapsed() };
      }
      if (error instanceof ScalapayRequestError && error.status === 401) {
        return {
          ok: false,
          reason: 'no real credentials',
          message: 'Scalapay rejected the stored API key (HTTP 401).',
          latencyMs: elapsed(),
        };
      }
      if (error instanceof ScalapayTransportError) {
        return {
          ok: false,
          reason: 'provider unreachable',
          message: error.message,
          latencyMs: elapsed(),
        };
      }
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: 'unexpected response', message, latencyMs: elapsed() };
    }
  }

  // -- Internals -----------------------------------------------------------

  /** Reads an order/payment and normalizes its status and amount. */
  async #readPayment(token: string): Promise<{ status: TransactionStatus; amount: Money }> {
    const { body } = await this.#request('GET', `/v2/payments/${encodeURIComponent(token)}`);
    const amount = readMoney(asRecord(body)?.['totalAmount']);
    const status = readString(body, 'status');

    if (amount === null || status === null) {
      throw new ScalapayResponseError(
        'Scalapay returned a payment without a totalAmount or status.',
        body,
      );
    }
    return {
      status: mapScalapayPaymentStatus(status) ?? UNKNOWN_PAYMENT_STATUS,
      amount,
    };
  }

  /** The order-creation payload, using any caller-supplied order context. */
  #orderPayload(request: PaymentRequest): Record<string, unknown> {
    const extension = readOrderExtensions(request);
    const amount = moneyBody(request.amount);
    const defaultItem = {
      name: request.description ?? request.reference,
      quantity: 1,
      price: amount,
    };

    return {
      totalAmount: amount,
      merchant: {
        redirectConfirmUrl: request.returnUrl,
        redirectCancelUrl: request.returnUrl,
      },
      merchantReference: request.reference,
      items: extension.items ?? [defaultItem],
      product: extension.product ?? this.#product,
      type: extension.type ?? 'online',
      ...(this.#orderExpiryMs !== null ? { orderExpiryMilliseconds: this.#orderExpiryMs } : {}),
      ...(extension.consumer !== undefined ? { consumer: extension.consumer } : {}),
      ...(extension.shipping !== undefined ? { shipping: extension.shipping } : {}),
      ...(extension.billing !== undefined ? { billing: extension.billing } : {}),
    };
  }

  /**
   * Performs one Scalapay call. 2xx resolves with the parsed body (null for
   * 204); any other outcome raises a classified {@link ScalapayAdapterError}.
   */
  async #request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<{ status: number; body: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          // Exactly one space between `Bearer` and the key (Scalapay's docs).
          authorization: `Bearer ${this.#credentials.apiKey}`,
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': 'Payrata/1.0 (+https://payrata.example)',
          ...(idempotencyKey !== undefined ? { 'idempotency-key': idempotencyKey } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (controller.signal.aborted) {
        throw new ScalapayTransportError(
          'timeout',
          `Scalapay did not answer within ${this.#timeoutMs}ms.`,
        );
      }
      throw new ScalapayTransportError('network', `Scalapay could not be reached: ${reason}`);
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text().catch(() => '');
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (response.ok) {
          throw new ScalapayResponseError('Scalapay returned a body that is not JSON.', text);
        }
      }
    }

    if (!response.ok) {
      throw scalapayRequestError(response.status, parsed);
    }
    return { status: response.status, body: parsed };
  }
}
