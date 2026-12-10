import type { ErrorCategory } from '@payrata/shared';

/**
 * Klarna error classification and the adapter's error types.
 *
 * Klarna reports a failure as an HTTP status plus a machine-readable
 * `error_code` and a human `error_message`:
 *
 *   { "error_code": "CAPTURE_NOT_ALLOWED",
 *     "error_message": "Order has no captures. Refund not possible" }
 *
 * `classifyKlarnaError` turns that pair into one of the platform's
 * `ErrorCategory` values. The retryability and conclusiveness of those
 * categories are defined once, in @payrata/payments (`ERROR_CATEGORY_RETRYABILITY`
 * / `canFallbackToNextProvider`), and that is what the M9 waterfall consults:
 *
 *   soft     provider_outage · provider_unavailable · retryable_technical
 *   hard     fraud_rejection · invalid_payment_information · customer_cancelled ·
 *            unsupported_payment_method · authentication_failed · provider_rejected
 *   unknown  outcome cannot be determined — never auto-retried, held for
 *            reconciliation instead
 *
 * The full (status, code) -> category table is rendered in the header of
 * ./adapter.ts; `KLARNA_ERROR_MAPPINGS` below is its machine-readable twin and
 * the two must be kept in step.
 */

/** Any code at this status maps to the same category. */
export const ANY_CODE = '*';

export interface KlarnaErrorMapping {
  /** HTTP status the mapping applies to. */
  readonly status: number;
  /** Klarna `error_code`, upper-case, or {@link ANY_CODE} for any code. */
  readonly code: string;
  readonly category: ErrorCategory;
  /** Why this category, in one line. */
  readonly rationale: string;
}

/**
 * Every documented Klarna error code, keyed by (status, code).
 *
 * Sources: Klarna Payments "Error codes and messages" and Order Management
 * "Error codes and messages" (see ./adapter.ts for the URLs). Codes that Klarna
 * documents with a different meaning per status (`BAD_VALUE` is 400 in Klarna
 * Payments and 409 as a conflict) are disambiguated by including the status.
 */
export const KLARNA_ERROR_MAPPINGS: readonly KlarnaErrorMapping[] = [
  // --- Credentials ---------------------------------------------------------
  {
    status: 401,
    code: ANY_CODE,
    category: 'authentication_failed',
    rationale: 'Klarna answers 401 when the API key is missing or incorrect.',
  },

  // --- Klarna Payments: create/update/read session, create order ------------
  {
    status: 400,
    code: 'BAD_REQUEST',
    category: 'invalid_payment_information',
    rationale: 'The request body is malformed; resending it unchanged cannot succeed.',
  },
  {
    status: 400,
    code: 'BAD_VALUE',
    category: 'invalid_payment_information',
    rationale: 'A field value is invalid; resending it unchanged cannot succeed.',
  },
  {
    status: 403,
    code: 'INVALID_OPERATION',
    category: 'provider_rejected',
    rationale: 'The operation is not permitted in the resource’s current state.',
  },
  {
    status: 403,
    code: 'MERCHANT_INACTIVE',
    category: 'provider_rejected',
    rationale: 'The Klarna merchant account is not active; a retry will not change that.',
  },
  {
    status: 403,
    code: 'REJECTED',
    category: 'fraud_rejection',
    rationale: 'Klarna declined the purchase (risk/credit decision).',
  },
  {
    status: 404,
    code: 'NOT_FOUND',
    category: 'invalid_payment_information',
    rationale: 'The referenced session/order does not exist for this merchant.',
  },
  {
    status: 404,
    code: 'SESSION_COMPLETED',
    category: 'provider_rejected',
    rationale: 'The session was already consumed; it cannot be used again.',
  },
  {
    status: 409,
    code: 'BAD_VALUE',
    category: 'provider_rejected',
    rationale: 'The request conflicts with the resource’s current state.',
  },
  {
    status: 500,
    code: 'INTERNAL_SERVER_ERROR',
    category: 'provider_outage',
    rationale: 'Klarna-side failure; the same request may succeed later.',
  },

  // --- Order Management: capture / refund / cancel / read order -------------
  {
    status: 403,
    code: 'NOT_ALLOWED',
    category: 'provider_rejected',
    rationale: 'Business rules forbid the operation for this order.',
  },
  {
    status: 403,
    code: 'CAPTURE_NOT_ALLOWED',
    category: 'provider_rejected',
    rationale: 'The order cannot be captured in its current state.',
  },
  {
    status: 403,
    code: 'REFUND_NOT_ALLOWED',
    category: 'provider_rejected',
    rationale: 'The order has no captures, so nothing can be refunded.',
  },
  {
    status: 403,
    code: 'CANCEL_NOT_ALLOWED',
    category: 'provider_rejected',
    rationale: 'The order has captures, so it cannot be cancelled.',
  },
  {
    status: 404,
    code: 'NO_SUCH_ORDER',
    category: 'invalid_payment_information',
    rationale: 'The order id does not exist for this merchant.',
  },
  {
    status: 404,
    code: 'NO_SUCH_CAPTURE',
    category: 'invalid_payment_information',
    rationale: 'The capture id does not exist for this order.',
  },
  {
    status: 404,
    code: 'NO_SUCH_REFUND',
    category: 'invalid_payment_information',
    rationale: 'The refund id does not exist for this order.',
  },
  {
    status: 409,
    code: 'CONFLICT',
    category: 'provider_rejected',
    rationale: 'The request conflicts with the order’s current state.',
  },
  {
    status: 413,
    code: 'REQUEST_TOO_LARGE',
    category: 'invalid_payment_information',
    rationale: 'The payload exceeds Klarna’s limit; resending it unchanged cannot succeed.',
  },
  {
    status: 422,
    code: 'UNPROCESSABLE_ENTITY',
    category: 'invalid_payment_information',
    rationale: 'Klarna could not process the request as formed.',
  },
  {
    status: 422,
    code: 'INVALID_ADDRESS',
    category: 'invalid_payment_information',
    rationale: 'The billing/shipping address was rejected.',
  },
  {
    status: 429,
    code: 'TOO_MANY_REQUESTS',
    category: 'retryable_technical',
    rationale: 'Rate limited; the same request is expected to succeed after backing off.',
  },
  {
    status: 500,
    code: 'UNEXPECTED_ERROR',
    category: 'provider_outage',
    rationale: 'Klarna-side failure; the same request may succeed later.',
  },
  {
    status: 502,
    code: 'TEMPORARILY_UNAVAILABLE',
    category: 'provider_unavailable',
    rationale: 'Klarna is temporarily unavailable; retry (ideally on a fallback provider).',
  },
  {
    status: 503,
    code: 'TEMPORARILY_UNAVAILABLE',
    category: 'provider_unavailable',
    rationale: 'Klarna is temporarily unavailable; retry (ideally on a fallback provider).',
  },
  {
    status: 504,
    code: 'TEMPORARILY_UNAVAILABLE',
    category: 'provider_unavailable',
    rationale: 'Klarna is temporarily unavailable; retry (ideally on a fallback provider).',
  },
];

/** Prefix Klarna uses for "this sub-resource does not exist" on order management. */
const NO_SUCH_PREFIX = 'NO_SUCH_';

/**
 * Gateway "temporarily unavailable" statuses. An *unlisted* code at one of
 * these means the same thing as the documented 502/503/504 rows, so it gets the
 * same soft `provider_unavailable` category rather than the generic
 * `provider_outage` an unlisted 500/507 earns.
 */
const GATEWAY_UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

function findMapping(status: number, code: string): KlarnaErrorMapping | undefined {
  return (
    KLARNA_ERROR_MAPPINGS.find((entry) => entry.status === status && entry.code === code) ??
    KLARNA_ERROR_MAPPINGS.find((entry) => entry.status === status && entry.code === ANY_CODE)
  );
}

/**
 * Maps a Klarna failure to a platform error category.
 *
 * Resolution order:
 *   1. an exact (status, code) entry,
 *   2. a status-only entry (e.g. 401 with any code),
 *   3. `NO_SUCH_*` — Klarna's naming for a missing sub-resource,
 *   4. the status class: 5xx -> soft (502/503/504 as `provider_unavailable`,
 *      any other 5xx as `provider_outage`), 408 -> unknown (the request may have
 *      been applied), other 4xx -> hard,
 *   5. anything else -> `unknown`, which the engine holds for reconciliation
 *      rather than retrying.
 */
export function classifyKlarnaError(status: number | null, code: string | null): ErrorCategory {
  if (status === null) {
    // No HTTP response at all; the transport decides (see KlarnaTransportError).
    return 'unknown';
  }

  const normalizedCode = code === null ? null : code.trim().toUpperCase();

  if (normalizedCode !== null && normalizedCode.length > 0) {
    const exact = findMapping(status, normalizedCode);
    if (exact) {
      return exact.category;
    }
    if (normalizedCode.startsWith(NO_SUCH_PREFIX)) {
      return 'invalid_payment_information';
    }
  } else {
    const byStatus = KLARNA_ERROR_MAPPINGS.find(
      (entry) => entry.status === status && entry.code === ANY_CODE,
    );
    if (byStatus) {
      return byStatus.category;
    }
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
export type KlarnaTransportFailure = 'timeout' | 'network';

/** Base class so callers can catch anything the adapter raises. */
export class KlarnaAdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KlarnaAdapterError';
  }
}

/**
 * Klarna could not be reached.
 *
 * A `network` failure means the request never left the client (DNS, connect,
 * TLS), so nothing happened at Klarna and retrying is safe: soft. A `timeout`
 * is genuinely ambiguous — the request may have been applied — so it is
 * `unknown` and must be reconciled rather than retried.
 */
export class KlarnaTransportError extends KlarnaAdapterError {
  readonly kind: KlarnaTransportFailure;
  readonly category: ErrorCategory;

  constructor(kind: KlarnaTransportFailure, message: string) {
    super(message);
    this.name = 'KlarnaTransportError';
    this.kind = kind;
    this.category = kind === 'timeout' ? 'unknown' : 'provider_unavailable';
  }
}

/** Klarna answered with a non-2xx status. */
export class KlarnaRequestError extends KlarnaAdapterError {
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
    this.name = 'KlarnaRequestError';
    this.status = input.status;
    this.providerCode = input.providerCode;
    this.category = input.category;
    this.raw = input.raw;
  }
}

/**
 * Klarna answered 2xx but with a shape the adapter cannot use (missing
 * `session_id`, an unsupported currency, a body that is not JSON).
 *
 * Classified as `unknown`: the call may well have succeeded at Klarna, so the
 * outcome must be reconciled instead of assumed failed.
 */
export class KlarnaResponseError extends KlarnaAdapterError {
  readonly raw: unknown;

  constructor(message: string, raw: unknown) {
    super(message);
    this.name = 'KlarnaResponseError';
    this.raw = raw;
  }
}

/**
 * The caller supplied input the adapter cannot use — most often an `authorize`
 * call without the authorization token the Klarna SDK hands back after the
 * customer confirms.
 *
 * No request is made, and resending the same input unchanged cannot succeed, so
 * it is classified as a hard `invalid_payment_information` failure.
 */
export class KlarnaInputError extends KlarnaAdapterError {
  readonly category: ErrorCategory = 'invalid_payment_information';

  constructor(message: string) {
    super(message);
    this.name = 'KlarnaInputError';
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
 * Builds the adapter error for a non-2xx Klarna response.
 *
 * The message prefers Klarna's own `error_message`; when the body carries only
 * an `error_code` (Klarna's own docs show that shape) the code is used instead.
 */
export function klarnaRequestError(status: number, body: unknown): KlarnaRequestError {
  const providerCode = readString(body, 'error_code');
  const providerMessage = readString(body, 'error_message');
  const category = classifyKlarnaError(status, providerCode);

  const detail = providerMessage ?? providerCode ?? 'no error body';
  return new KlarnaRequestError({
    status,
    providerCode,
    category,
    message: `Klarna request failed with ${status}: ${detail}`,
    raw: body,
  });
}
