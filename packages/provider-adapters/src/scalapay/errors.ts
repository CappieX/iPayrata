import type { ErrorCategory } from '@payrata/shared';

/**
 * Scalapay error classification and the adapter's error types.
 *
 * Scalapay reports a failure as an HTTP status plus a JSON body:
 *
 *   { "errorCode": "400", "errorId": "error-sktwiapnkhy2ynv8",
 *     "message": "startDate cannot be greater than endDate", "httpStatusCode": 400 }
 *
 * Two properties of that body shape the classifier:
 *
 *   * `errorCode` is a **string** and is frequently just the numeric status
 *     (`"400"`) rather than a symbolic code such as
 *     `order_amount_exceeds_maximum_limit`. Scalapay does not publish an
 *     exhaustive code list, so the HTTP status is the dependable signal and
 *     `errorCode` only ever *refines* it.
 *   * the human-readable `message` "may be updated over time", so it is never
 *     parsed — Scalapay's own guidance is to "rely on the error code and HTTP
 *     status code for error handling".
 *
 * `classifyScalapayError` therefore resolves, in order: an exact (status, code)
 * entry, then a status-only entry, then a status-class fallback. Categories map
 * onto the platform `ErrorCategory` vocabulary; retryability and conclusiveness
 * are defined once in @payrata/payments and consulted by the M9 waterfall.
 *
 * The full table is rendered in the header of ./adapter.ts; the machine-readable
 * twin is `SCALAPAY_ERROR_MAPPINGS` below and the two must be kept in step.
 */

/** Any code at this status maps to the same category. */
export const SCALAPAY_ANY_CODE = '*';

export interface ScalapayErrorMapping {
  /** HTTP status the mapping applies to. */
  readonly status: number;
  /** Scalapay `errorCode`, upper-case, or {@link SCALAPAY_ANY_CODE} for any code. */
  readonly code: string;
  readonly category: ErrorCategory;
  /** Why this category, in one line. */
  readonly rationale: string;
}

/**
 * The documented Scalapay failure surface, keyed by (status, code).
 *
 * Sources: "API Architecture" -> "Status codes" / "Error responses"
 * (https://developers.scalapay.com/reference/api-architecture) and the endpoint
 * references under https://developers.scalapay.com/reference. Most rows are
 * status-only because Scalapay's `errorCode` is typically the numeric status;
 * `order_amount_exceeds_maximum_limit` is the one symbolic code Scalapay shows.
 */
export const SCALAPAY_ERROR_MAPPINGS: readonly ScalapayErrorMapping[] = [
  // --- Credentials ---------------------------------------------------------
  {
    status: 401,
    code: SCALAPAY_ANY_CODE,
    category: 'authentication_failed',
    rationale:
      'Scalapay answers 401 when the Bearer API key is missing, wrong, or belongs to the other environment.',
  },

  // --- Request validation --------------------------------------------------
  {
    status: 400,
    code: SCALAPAY_ANY_CODE,
    category: 'invalid_payment_information',
    rationale:
      'Scalapay answers 400 for a malformed request or invalid field values; resending it unchanged cannot succeed.',
  },
  {
    status: 400,
    code: 'ORDER_AMOUNT_EXCEEDS_MAXIMUM_LIMIT',
    category: 'invalid_payment_information',
    rationale:
      'The order total exceeds the merchant contract ceiling; the same order can never be accepted.',
  },
  {
    status: 403,
    code: SCALAPAY_ANY_CODE,
    category: 'provider_rejected',
    rationale:
      'The API key is recognised but is not permitted to perform this operation (e.g. product not enabled).',
  },
  {
    status: 404,
    code: SCALAPAY_ANY_CODE,
    category: 'invalid_payment_information',
    rationale: 'The order token does not exist for this merchant.',
  },
  {
    status: 409,
    code: SCALAPAY_ANY_CODE,
    category: 'provider_rejected',
    rationale:
      'The request conflicts with the order’s current state (e.g. already captured or voided).',
  },
  {
    status: 422,
    code: SCALAPAY_ANY_CODE,
    category: 'invalid_payment_information',
    rationale:
      'Scalapay could not process the request as formed (e.g. an invalid order token or unsupported product).',
  },
  {
    status: 429,
    code: SCALAPAY_ANY_CODE,
    category: 'retryable_technical',
    rationale: 'Rate limited; the same request is expected to succeed after backing off.',
  },

  // --- Provider-side failures ---------------------------------------------
  {
    status: 500,
    code: SCALAPAY_ANY_CODE,
    category: 'provider_outage',
    rationale: 'Scalapay-side failure; the same request may succeed later.',
  },
  {
    status: 502,
    code: SCALAPAY_ANY_CODE,
    category: 'provider_unavailable',
    rationale: 'Scalapay is temporarily unavailable; retry (ideally on a fallback provider).',
  },
  {
    status: 503,
    code: SCALAPAY_ANY_CODE,
    category: 'provider_unavailable',
    rationale: 'Scalapay is temporarily unavailable; retry (ideally on a fallback provider).',
  },
  {
    status: 504,
    code: SCALAPAY_ANY_CODE,
    category: 'provider_unavailable',
    rationale: 'Scalapay is temporarily unavailable; retry (ideally on a fallback provider).',
  },
];

/**
 * Gateway "temporarily unavailable" statuses. An *unlisted* code at one of
 * these means the same thing as the documented 502/503/504 rows, so it earns the
 * soft `provider_unavailable` category rather than the generic `provider_outage`
 * an unlisted 500/507 would.
 */
const GATEWAY_UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/**
 * Maps a Scalapay failure to a platform error category.
 *
 * Resolution order:
 *   1. an exact (status, code) entry,
 *   2. a status-only entry (`SCALAPAY_ANY_CODE`),
 *   3. the status class: 5xx -> soft (502/503/504 as `provider_unavailable`,
 *      any other 5xx as `provider_outage`), 408 -> unknown (the request may have
 *      been applied), other 4xx -> hard `provider_rejected`,
 *   4. anything else -> `unknown`, which the engine holds for reconciliation
 *      rather than retrying.
 *
 * A missing status (no HTTP response at all) is `unknown`; the transport layer
 * decides the rest (see {@link ScalapayTransportError}).
 */
export function classifyScalapayError(status: number | null, code: string | null): ErrorCategory {
  if (status === null) {
    return 'unknown';
  }

  const normalizedCode = code === null ? null : code.trim().toUpperCase();
  if (normalizedCode !== null && normalizedCode.length > 0) {
    const exact = SCALAPAY_ERROR_MAPPINGS.find(
      (entry) => entry.status === status && entry.code === normalizedCode,
    );
    if (exact) {
      return exact.category;
    }
  }

  const byStatus = SCALAPAY_ERROR_MAPPINGS.find(
    (entry) => entry.status === status && entry.code === SCALAPAY_ANY_CODE,
  );
  if (byStatus) {
    return byStatus.category;
  }

  if (status >= 500) {
    return GATEWAY_UNAVAILABLE_STATUSES.has(status) ? 'provider_unavailable' : 'provider_outage';
  }
  if (status === 408) {
    return 'unknown';
  }
  if (status >= 400) {
    return 'provider_rejected';
  }
  return 'unknown';
}

/** Transport-level failure kinds, which have no HTTP status. */
export type ScalapayTransportFailure = 'timeout' | 'network';

/** Base class so callers can catch anything the adapter raises. */
export class ScalapayAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScalapayAdapterError';
  }
}

/**
 * Scalapay could not be reached.
 *
 * A `network` failure means the request never left the client (DNS, connect,
 * TLS), so nothing happened at Scalapay and retrying is safe: soft. A `timeout`
 * is genuinely ambiguous — the request may have been applied — so it is
 * `unknown` and must be reconciled rather than retried, exactly as for Klarna.
 */
export class ScalapayTransportError extends ScalapayAdapterError {
  readonly kind: ScalapayTransportFailure;
  readonly category: ErrorCategory;

  constructor(kind: ScalapayTransportFailure, message: string) {
    super(message);
    this.name = 'ScalapayTransportError';
    this.kind = kind;
    this.category = kind === 'timeout' ? 'unknown' : 'provider_unavailable';
  }
}

/** Scalapay answered with a non-2xx status. */
export class ScalapayRequestError extends ScalapayAdapterError {
  readonly status: number;
  readonly providerCode: string | null;
  readonly category: ErrorCategory;
  readonly raw: unknown;

  constructor(input: {
    status: number;
    providerCode: string | null;
    category: ErrorCategory;
    message: string;
    raw: unknown;
  }) {
    super(input.message);
    this.name = 'ScalapayRequestError';
    this.status = input.status;
    this.providerCode = input.providerCode;
    this.category = input.category;
    this.raw = input.raw;
  }
}

/**
 * Scalapay answered 2xx but with a shape the adapter cannot use (missing
 * `token`, an unparseable amount, a body that is not JSON).
 *
 * Classified as `unknown`: the call may well have succeeded at Scalapay, so the
 * outcome must be reconciled instead of assumed failed.
 */
export class ScalapayResponseError extends ScalapayAdapterError {
  readonly raw: unknown;

  constructor(message: string, raw: unknown) {
    super(message);
    this.name = 'ScalapayResponseError';
    this.raw = raw;
  }
}

/**
 * The caller supplied input the adapter cannot use — most often an `authorize`
 * call without the order token returned by `createPayment`.
 *
 * No request is made, and resending the same input unchanged cannot succeed, so
 * it is classified as a hard `invalid_payment_information` failure.
 */
export class ScalapayInputError extends ScalapayAdapterError {
  readonly category: ErrorCategory = 'invalid_payment_information';

  constructor(message: string) {
    super(message);
    this.name = 'ScalapayInputError';
  }
}

function readString(source: unknown, key: string): string | null {
  if (typeof source !== 'object' || source === null) {
    return null;
  }
  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Builds the adapter error for a non-2xx Scalapay response.
 *
 * The message prefers Scalapay's own `message`, then its `errorCode`. Note that
 * `errorCode` is a string and is often the numeric status.
 */
export function scalapayRequestError(status: number, body: unknown): ScalapayRequestError {
  const providerCode = readString(body, 'errorCode');
  const providerMessage = readString(body, 'message');
  const category = classifyScalapayError(status, providerCode);

  const detail = providerMessage ?? providerCode ?? 'no error body';
  return new ScalapayRequestError({
    status,
    providerCode,
    category,
    message: `Scalapay request failed with ${status}: ${detail}`,
    raw: body,
  });
}
