import {
  isSupportedCurrency,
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
  KlarnaInputError,
  KlarnaRequestError,
  KlarnaResponseError,
  KlarnaTransportError,
  klarnaRequestError,
} from './errors';
import { parseKlarnaWebhook, verifyKlarnaWebhook } from './webhook';

/**
 * Klarna Payments + Order Management adapter (M6), sandbox-first.
 *
 * API surface used
 * ----------------
 *   Klarna Payments API        POST /payments/v1/sessions
 *                              POST /payments/v1/authorizations/{token}/order
 *   Klarna Order Management    GET  /ordermanagement/v1/orders/{order_id}
 *                              POST /ordermanagement/v1/orders/{order_id}/captures
 *                              POST /ordermanagement/v1/orders/{order_id}/refunds
 *                              POST /ordermanagement/v1/orders/{order_id}/cancel
 *
 * Docs relied on:
 *   * API URLs / environments — https://docs.klarna.com/api/api-urls/
 *   * Payments API            — https://docs.klarna.com/api/payments/
 *   * Order Management API    — https://docs.klarna.com/api/ordermanagement/
 *   * Webhooks + signatures   — https://docs.klarna.com/acquirer/paytrail/additional-tools/notifications/webhooks-registration/
 *
 * Base URLs: the current documented test host is `api.playground.klarna.com`
 * (the older `api.sandbox.klarna.com` is superseded). {@link KLARNA_BASE_URLS}
 * maps both environments.
 *
 * Authentication is HTTP Basic: `username` is the API-key user id linked to the
 * merchant id, `password` is the shared secret. A Vault credential for Klarna is
 * therefore stored as the single string `<username>:<password>` — see
 * {@link parseKlarnaCredential}.
 *
 * Lifecycle references
 * --------------------
 * Klarna has two identifiers per purchase. `createPayment` opens a session and
 * returns `session_id`; `authorize` places the order and returns `order_id`.
 * Every later operation (capture / refund / cancel / getStatus) works on the
 * `order_id`, so `providerReference` moves from the session to the order at
 * authorization, mirroring Klarna's own model.
 *
 * Error classification (soft / hard / unknown)
 * --------------------------------------------
 * Klarna reports a failure as an HTTP status plus a machine-readable
 * `error_code`. `classifyKlarnaError` (see ./errors.ts) turns that pair into the
 * platform's `ErrorCategory`; the retryability of each category — and therefore
 * whether M9's waterfall may fall back — is defined once in @payrata/payments.
 * The full table, which is the machine-readable `KLARNA_ERROR_MAPPINGS` twin and
 * must be kept in step with it:
 *
 * | Status | error_code              | Category                   | Class   |
 * | ------ | ----------------------- | -------------------------- | ------- |
 * | 401    | * (any)                 | authentication_failed      | hard    |
 * | 400    | BAD_REQUEST             | invalid_payment_information| hard    |
 * | 400    | BAD_VALUE               | invalid_payment_information| hard    |
 * | 403    | INVALID_OPERATION       | provider_rejected          | hard    |
 * | 403    | MERCHANT_INACTIVE       | provider_rejected          | hard    |
 * | 403    | REJECTED                | fraud_rejection            | hard    |
 * | 403    | NOT_ALLOWED             | provider_rejected          | hard    |
 * | 403    | CAPTURE_NOT_ALLOWED     | provider_rejected          | hard    |
 * | 403    | REFUND_NOT_ALLOWED      | provider_rejected          | hard    |
 * | 403    | CANCEL_NOT_ALLOWED      | provider_rejected          | hard    |
 * | 404    | NOT_FOUND               | invalid_payment_information| hard    |
 * | 404    | SESSION_COMPLETED       | provider_rejected          | hard    |
 * | 404    | NO_SUCH_ORDER           | invalid_payment_information| hard    |
 * | 404    | NO_SUCH_CAPTURE         | invalid_payment_information| hard    |
 * | 404    | NO_SUCH_REFUND          | invalid_payment_information| hard    |
 * | 409    | BAD_VALUE               | provider_rejected          | hard    |
 * | 409    | CONFLICT                | provider_rejected          | hard    |
 * | 413    | REQUEST_TOO_LARGE       | invalid_payment_information| hard    |
 * | 422    | UNPROCESSABLE_ENTITY    | invalid_payment_information| hard    |
 * | 422    | INVALID_ADDRESS         | invalid_payment_information| hard    |
 * | 429    | TOO_MANY_REQUESTS       | retryable_technical        | soft    |
 * | 500    | INTERNAL_SERVER_ERROR   | provider_outage            | soft    |
 * | 500    | UNEXPECTED_ERROR        | provider_outage            | soft    |
 * | 502    | TEMPORARILY_UNAVAILABLE | provider_unavailable       | soft    |
 * | 503    | TEMPORARILY_UNAVAILABLE | provider_unavailable       | soft    |
 * | 504    | TEMPORARILY_UNAVAILABLE | provider_unavailable       | soft    |
 *
 * Fallbacks that are not in the table but are implemented by
 * `classifyKlarnaError`: any unlisted `NO_SUCH_*` -> invalid_payment_information;
 * an unlisted 502/503/504 -> provider_unavailable and any other unlisted 5xx ->
 * provider_outage; 408 -> unknown (the request may have been applied); any other
 * 4xx -> provider_rejected; anything else, including a transport failure with no
 * status, -> unknown (held for reconciliation).
 */

/** Current documented Klarna base URLs per environment. */
export const KLARNA_BASE_URLS: Readonly<Record<Environment, string>> = {
  sandbox: 'https://api.playground.klarna.com',
  production: 'https://api.klarna.com',
};

/** Default per-request timeout, in milliseconds. */
export const KLARNA_DEFAULT_TIMEOUT_MS = 15_000;

/** Klarna's API credentials: Basic-auth username + shared secret. */
export interface KlarnaCredentials {
  readonly username: string;
  readonly password: string;
}

/** Body of the confirmed-authorization request carried on an `authorize` call. */
export interface KlarnaAuthorizeRequest extends PaymentRequest {
  /** Token returned by the Klarna SDK once the customer confirms the purchase. */
  readonly authorizationToken: string;
}

export interface KlarnaAdapterConfig {
  readonly credentials: KlarnaCredentials;
  readonly environment: Environment;
  /** ISO 3166-1 alpha-2 purchase country. Klarna requires it. Defaults to `IT`. */
  readonly purchaseCountry?: string;
  /** Base URL override (regional hosts, tests). Defaults per environment. */
  readonly baseUrl?: string;
  /** Active webhook signing keys, keyed by `Klarna-Signing-Key-Id`. */
  readonly signingKeys?: Readonly<Record<string, string>>;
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
export type KlarnaPingFailure =
  'no real credentials' | 'provider unreachable' | 'unexpected response';

export interface KlarnaPingResult {
  readonly ok: boolean;
  readonly reason: KlarnaPingFailure | null;
  readonly message: string | null;
  readonly latencyMs: number;
}

/** Klarna order status -> canonical transaction status. */
const ORDER_STATUS_MAP: Readonly<Record<string, TransactionStatus>> = {
  AUTHORIZED: 'authorized',
  PART_CAPTURED: 'captured',
  CAPTURED: 'captured',
  CANCELLED: 'cancelled',
  CANCELED: 'cancelled',
  EXPIRED: 'failed',
};

/** Unrecognised order statuses are held rather than assumed failed. */
const UNKNOWN_ORDER_STATUS: TransactionStatus = 'pending_reconciliation';

/**
 * Splits a stored Klarna credential into its Basic-auth parts.
 *
 * The M5 credential model stores one string per (merchant, provider,
 * environment). Klarna needs two, so the convention is
 * `<username>:<password>` split on the **first** colon (a Klarna username id
 * never contains one; the secret may).
 *
 * Returns null when the value is not of that shape.
 */
export function parseKlarnaCredential(plaintext: string): KlarnaCredentials | null {
  const separator = plaintext.indexOf(':');
  if (separator <= 0 || separator === plaintext.length - 1) {
    return null;
  }
  return {
    username: plaintext.slice(0, separator),
    password: plaintext.slice(separator + 1),
  };
}

function readString(source: unknown, key: string): string | null {
  if (typeof source !== 'object' || source === null) {
    return null;
  }
  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readNumber(source: unknown, key: string): number | null {
  if (typeof source !== 'object' || source === null) {
    return null;
  }
  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Reads the authorization token a caller attached to an `authorize` request. */
function readAuthorizationToken(request: PaymentRequest): string {
  const token = (request as { authorizationToken?: unknown }).authorizationToken;
  if (typeof token !== 'string' || token.length === 0) {
    throw new KlarnaInputError(
      'Klarna authorize requires the authorization token returned by the Klarna SDK; ' +
        'pass it as `authorizationToken` on the request.',
    );
  }
  return token;
}

export class KlarnaAdapter implements PaymentProviderAdapter {
  readonly provider: PaymentProvider = 'klarna';

  readonly #baseUrl: string;
  readonly #credentials: KlarnaCredentials;
  readonly #purchaseCountry: string;
  readonly #signingKeys: Readonly<Record<string, string>>;
  readonly #webhookToleranceMs: number;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;

  constructor(config: KlarnaAdapterConfig) {
    this.#credentials = config.credentials;
    this.#baseUrl = (config.baseUrl ?? KLARNA_BASE_URLS[config.environment]).replace(/\/$/, '');
    this.#purchaseCountry = config.purchaseCountry ?? 'IT';
    this.#signingKeys = config.signingKeys ?? {};
    this.#webhookToleranceMs = config.webhookToleranceMs ?? 5 * 60 * 1000;
    this.#timeoutMs = config.timeoutMs ?? KLARNA_DEFAULT_TIMEOUT_MS;
    this.#fetch = config.fetchImpl ?? fetch;
    this.#now = config.now ?? Date.now;
  }

  // -- Lifecycle -----------------------------------------------------------

  async createPayment(request: PaymentRequest): Promise<ProviderPaymentResult> {
    const { body } = await this.#request('POST', '/payments/v1/sessions', {
      ...this.#orderPayload(request),
      intent: 'buy',
    });
    const sessionId = readString(body, 'session_id');
    if (sessionId === null) {
      throw new KlarnaResponseError(
        'Klarna did not return a session_id for the created session.',
        body,
      );
    }
    return {
      provider: this.provider,
      providerReference: sessionId,
      status: 'initiated',
      amount: request.amount,
    };
  }

  async authorize(request: PaymentRequest): Promise<ProviderPaymentResult> {
    const token = readAuthorizationToken(request);
    const { body } = await this.#request(
      'POST',
      `/payments/v1/authorizations/${encodeURIComponent(token)}/order`,
      this.#orderPayload(request),
    );
    const orderId = readString(body, 'order_id');
    if (orderId === null) {
      throw new KlarnaResponseError(
        'Klarna did not return an order_id for the placed order.',
        body,
      );
    }
    return {
      provider: this.provider,
      providerReference: orderId,
      status: 'authorized',
      amount: request.amount,
    };
  }

  async capture(input: CaptureInput): Promise<ProviderPaymentResult> {
    const { body } = await this.#request(
      'POST',
      `/ordermanagement/v1/orders/${encodeURIComponent(input.providerReference)}/captures`,
      { captured_amount: input.amount.amountMinor },
    );
    const captureId = readString(body, 'capture_id');
    if (captureId === null) {
      throw new KlarnaResponseError('Klarna did not return a capture_id.', body);
    }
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
      `/ordermanagement/v1/orders/${encodeURIComponent(request.providerReference)}/refunds`,
      {
        refunded_amount: request.amount.amountMinor,
        ...(request.reason !== undefined ? { description: request.reason } : {}),
      },
    );
    const refundId = readString(body, 'refund_id');
    if (refundId === null) {
      throw new KlarnaResponseError('Klarna did not return a refund_id.', body);
    }
    return {
      provider: this.provider,
      providerReference: request.providerReference,
      refundReference: refundId,
      amount: request.amount,
      // Klarna registers the refund synchronously and returns its id; settlement
      // happens later and is confirmed by the refund webhook.
      status: 'succeeded',
    };
  }

  async cancel(input: ReferenceInput): Promise<ProviderPaymentResult> {
    // Klarna's cancel answers 204 with no body, so the amount is read from the
    // order first — this also fails fast when the order cannot be cancelled.
    const order = await this.#readOrder(input.providerReference);
    await this.#request(
      'POST',
      `/ordermanagement/v1/orders/${encodeURIComponent(input.providerReference)}/cancel`,
    );
    return {
      provider: this.provider,
      providerReference: input.providerReference,
      status: 'cancelled',
      amount: order.amount,
    };
  }

  async getStatus(input: ReferenceInput): Promise<ProviderPaymentResult> {
    const order = await this.#readOrder(input.providerReference);
    return {
      provider: this.provider,
      providerReference: input.providerReference,
      status: order.status,
      amount: order.amount,
    };
  }

  // -- Webhooks ------------------------------------------------------------

  async parseWebhook(input: WebhookInput): Promise<ParsedWebhookEvent> {
    return { provider: this.provider, ...parseKlarnaWebhook(input, this.#now) };
  }

  async verifyWebhookSignature(input: WebhookInput): Promise<boolean> {
    return verifyKlarnaWebhook(input, {
      signingKeys: this.#signingKeys,
      toleranceMs: this.#webhookToleranceMs,
      now: this.#now,
    }).ok;
  }

  // -- Errors --------------------------------------------------------------

  normalizeError(error: unknown): NormalizedProviderError {
    if (error instanceof KlarnaRequestError) {
      return {
        provider: this.provider,
        category: error.category,
        message: error.message,
        ...(error.providerCode !== null ? { providerCode: error.providerCode } : {}),
        raw: error.raw,
      };
    }
    if (error instanceof KlarnaTransportError || error instanceof KlarnaInputError) {
      return { provider: this.provider, category: error.category, message: error.message };
    }
    if (error instanceof KlarnaResponseError) {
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
      message: `Unrecognized Klarna error: ${message}`,
      raw: error,
    };
  }

  // -- Connection test -----------------------------------------------------

  /**
   * Minimal authenticated request, used by `POST /api/providers/:id/test`.
   *
   * Klarna has no dedicated ping endpoint, so this reads a random order from the
   * Order Management API. Klarna authenticates before resolving the resource:
   *   * 404 `NO_SUCH_ORDER` proves the credentials were accepted, and
   *   * 401 proves they were not.
   *
   * An unknown credential therefore yields `ok: false, reason: 'no real
   * credentials'`; a genuine sandbox key yields `ok: true`.
   */
  async ping(): Promise<KlarnaPingResult> {
    const started = this.#now();
    const elapsed = (): number => this.#now() - started;
    const probeId = '00000000-0000-4000-8000-000000000000';

    try {
      await this.#request('GET', `/ordermanagement/v1/orders/${probeId}`);
      return { ok: true, reason: null, message: null, latencyMs: elapsed() };
    } catch (error) {
      if (error instanceof KlarnaRequestError && error.status === 404) {
        // The order does not exist, but the request was authenticated.
        return { ok: true, reason: null, message: null, latencyMs: elapsed() };
      }
      if (error instanceof KlarnaRequestError && error.status === 401) {
        return {
          ok: false,
          reason: 'no real credentials',
          message: 'Klarna rejected the stored credential (HTTP 401).',
          latencyMs: elapsed(),
        };
      }
      if (error instanceof KlarnaTransportError) {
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

  /** Reads an order and normalizes its status and amount. */
  async #readOrder(orderId: string): Promise<{ status: TransactionStatus; amount: Money }> {
    const { body } = await this.#request(
      'GET',
      `/ordermanagement/v1/orders/${encodeURIComponent(orderId)}`,
    );
    const amountMinor = readNumber(body, 'order_amount');
    const currency = readString(body, 'purchase_currency');
    const status = readString(body, 'status');

    if (amountMinor === null || currency === null) {
      throw new KlarnaResponseError(
        'Klarna returned an order without an order_amount or purchase_currency.',
        body,
      );
    }
    if (!isSupportedCurrency(currency)) {
      throw new KlarnaResponseError(`Klarna returned an unsupported currency "${currency}".`, body);
    }
    return {
      status:
        status === null ? UNKNOWN_ORDER_STATUS : (ORDER_STATUS_MAP[status] ?? UNKNOWN_ORDER_STATUS),
      amount: { amountMinor, currency },
    };
  }

  /** The shared purchase payload for create-session and create-order. */
  #orderPayload(request: PaymentRequest): Record<string, unknown> {
    return {
      purchase_country: this.#purchaseCountry,
      purchase_currency: request.amount.currency,
      order_amount: request.amount.amountMinor,
      order_lines: [
        {
          name: request.description ?? request.reference,
          quantity: 1,
          unit_price: request.amount.amountMinor,
          total_amount: request.amount.amountMinor,
          tax_rate: 0,
        },
      ],
      merchant_reference1: request.reference,
      merchant_urls: { confirmation: request.returnUrl },
    };
  }

  /**
   * Performs one Klarna call. 2xx resolves with the parsed body (null for 204);
   * any other outcome raises a classified {@link KlarnaAdapterError}.
   */
  async #request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#timeoutMs);

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(
            `${this.#credentials.username}:${this.#credentials.password}`,
          ).toString('base64')}`,
          accept: 'application/json',
          'content-type': 'application/json',
          'user-agent': 'Payrata/1.0 (+https://payrata.example)',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (controller.signal.aborted) {
        throw new KlarnaTransportError(
          'timeout',
          `Klarna did not answer within ${this.#timeoutMs}ms.`,
        );
      }
      throw new KlarnaTransportError('network', `Klarna could not be reached: ${reason}`);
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
          throw new KlarnaResponseError('Klarna returned a body that is not JSON.', text);
        }
      }
    }

    if (!response.ok) {
      throw klarnaRequestError(response.status, parsed);
    }
    return { status: response.status, body: parsed };
  }
}
