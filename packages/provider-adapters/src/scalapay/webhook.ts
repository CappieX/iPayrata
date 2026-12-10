import { createHmac, timingSafeEqual } from 'node:crypto';

import {
  isSupportedCurrency,
  toMinorUnits,
  type Money,
  type ParsedWebhookEvent,
  type TransactionStatus,
} from '@payrata/shared';

import { ScalapayAdapterError } from './errors';

/**
 * Scalapay webhook verification and parsing.
 *
 * Scalapay signs every asynchronous notification. The scheme DIFFERS from
 * Klarna's, and the difference matters (Scalapay docs, "Messages validation" —
 * https://developers.scalapay.com/reference/messages-validation):
 *
 *   * the signed string is NOT the raw body alone. It is
 *     `{version}:{timestamp}:{JSON.stringify(payload)}` with `version === 'V1'`,
 *   * the HMAC algorithm is **SHA-256** and the digest is **hexadecimal**
 *     (64 characters),
 *   * the secret is the merchant's **API key**,
 *   * the signature travels in `x-scalapay-hmac-v1` and the millisecond epoch
 *     timestamp it was computed with travels in `x-scalapay-timestamp`.
 *
 * Because the sender serialises the payload and then signs it, the string it
 * signs is byte-for-byte the body it sends — so this module reconstructs the
 * signed string from the **received bytes** (`rawBody`) plus the timestamp
 * header, and never re-serialises the parsed object. Re-serialising could change
 * key order or spacing and break a signature that was in fact valid.
 *
 * Replay defence has two independent layers:
 *
 *   1. the `x-scalapay-timestamp` header must sit inside a tolerance window
 *      ({@link SCALAPAY_DEFAULT_WEBHOOK_TOLERANCE_MS}), rejecting replayed
 *      deliveries, and
 *   2. Scalapay sends **no event id**. It does, however, resend the *same* body
 *      on retry, and each order passes through each status at most once, so the
 *      pair `orderToken:status` is a stable dedupe key. It is surfaced as
 *      `eventId` and persisted as `provider_event_id`; the `webhook_events`
 *      table is unique on `(provider, provider_event_id)`, so a redelivery is
 *      discarded as a duplicate while a genuinely new transition is not.
 *
 * Note on retries: Scalapay retries a non-200 delivery with exponential backoff
 * and **retries may arrive out of order**
 * (https://developers.scalapay.com/reference/connection-issues-and-retry-system).
 * The freshness window is deliberately far shorter than that backoff, so a
 * genuinely old delivery is rejected here; an integration that must honour late
 * retries should raise `webhookToleranceMs`, and the
 * `(provider, provider_event_id)` constraint remains the authoritative guard.
 */

/** Header carrying the lowercase-hex HMAC-SHA256 of the signed string. */
export const SCALAPAY_SIGNATURE_HEADER = 'x-scalapay-hmac-v1';
/** Header carrying the millisecond epoch timestamp the signature was made with. */
export const SCALAPAY_TIMESTAMP_HEADER = 'x-scalapay-timestamp';
/** Signature scheme version prefixed onto the signed string. */
export const SCALAPAY_SIGNATURE_VERSION = 'V1';

/** Default freshness window for `x-scalapay-timestamp`: five minutes. */
export const SCALAPAY_DEFAULT_WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;

/** Shape of the signature Scalapay sends: 64 lowercase hex characters. */
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;

export interface ScalapayWebhookInput {
  /** Raw, unmodified request body. */
  readonly rawBody: string;
  /** Lower-cased header names mapped to their values. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface ScalapayWebhookVerificationOptions {
  /** The merchant's Scalapay API key — Scalapay signs with it as the HMAC secret. */
  readonly apiKey: string;
  /** Freshness window for `x-scalapay-timestamp`. Defaults to five minutes. */
  readonly toleranceMs?: number;
  /** Injectable clock (ms since epoch) for tests. */
  readonly now?: () => number;
}

/** Why a delivery was rejected. Stable, machine-readable, never a secret. */
export type ScalapayWebhookRejection =
  | 'missing_signature'
  | 'missing_timestamp'
  | 'invalid_timestamp'
  | 'invalid_signature'
  | 'stale_timestamp';

export interface ScalapayWebhookVerification {
  readonly ok: boolean;
  readonly reason: ScalapayWebhookRejection | null;
}

/** Thrown by {@link parseScalapayWebhook} when a verified body cannot be used. */
export class ScalapayWebhookError extends ScalapayAdapterError {
  constructor(message: string) {
    super(message);
    this.name = 'ScalapayWebhookError';
  }
}

/**
 * HMAC-SHA256, as lowercase hexadecimal, over
 * `{version}:{timestamp}:{rawBody}` (Scalapay's scheme).
 */
export function computeScalapaySignature(
  rawBody: string,
  timestamp: string,
  apiKey: string,
): string {
  const signedString = `${SCALAPAY_SIGNATURE_VERSION}:${timestamp}:${rawBody}`;
  return createHmac('sha256', apiKey).update(signedString, 'utf8').digest('hex');
}

/** Constant-time comparison of two lowercase-hex digests. */
function signaturesMatch(expected: string, provided: string): boolean {
  const expectedBytes = Buffer.from(expected, 'hex');
  const providedBytes = Buffer.from(provided, 'hex');
  if (expectedBytes.length === 0 || expectedBytes.length !== providedBytes.length) {
    return false;
  }
  return timingSafeEqual(expectedBytes, providedBytes);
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

function readNumber(source: unknown, key: string): number | null {
  const record = asRecord(source);
  if (!record) {
    return null;
  }
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Parses the body, returning null when it is not a JSON object. */
function parseBody(rawBody: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(rawBody));
  } catch {
    return null;
  }
}

/**
 * Verifies a Scalapay delivery: a valid HMAC-SHA256 signature over
 * `V1:{timestamp}:{body}` whose timestamp header is inside the freshness window.
 *
 * Order of checks: presence of signature and timestamp, timestamp format,
 * signature match, then staleness. The timestamp is part of the signed string,
 * so a forged timestamp cannot survive the signature check.
 */
export function verifyScalapayWebhook(
  input: ScalapayWebhookInput,
  options: ScalapayWebhookVerificationOptions,
): ScalapayWebhookVerification {
  const signature = (input.headers[SCALAPAY_SIGNATURE_HEADER] ?? '').trim().toLowerCase();
  if (signature.length === 0) {
    return { ok: false, reason: 'missing_signature' };
  }

  const timestamp = (input.headers[SCALAPAY_TIMESTAMP_HEADER] ?? '').trim();
  if (timestamp.length === 0) {
    return { ok: false, reason: 'missing_timestamp' };
  }
  const timestampMs = Number(timestamp);
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return { ok: false, reason: 'invalid_timestamp' };
  }

  if (!SIGNATURE_PATTERN.test(signature)) {
    return { ok: false, reason: 'invalid_signature' };
  }
  if (
    !signaturesMatch(computeScalapaySignature(input.rawBody, timestamp, options.apiKey), signature)
  ) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const tolerance = options.toleranceMs ?? SCALAPAY_DEFAULT_WEBHOOK_TOLERANCE_MS;
  const now = (options.now ?? Date.now)();
  if (Math.abs(now - timestampMs) > tolerance) {
    return { ok: false, reason: 'stale_timestamp' };
  }

  return { ok: true, reason: null };
}

/** Scalapay payment status -> canonical transaction status. */
const PAYMENT_STATUS_MAP: Readonly<Record<string, TransactionStatus>> = {
  created: 'initiated',
  authorized: 'authorized',
  charged: 'captured',
  // A refunded payment was captured first; the refund itself is tracked through
  // RefundResult and the refund webhook, not through the transaction status.
  refunded: 'captured',
  expired: 'failed',
};

/** Maps a Scalapay payment status to a canonical status, or undefined if unknown. */
export function mapScalapayPaymentStatus(status: string): TransactionStatus | undefined {
  return PAYMENT_STATUS_MAP[status.trim().toLowerCase()];
}

/** Searches the documented envelopes for the currency of the order total. */
function findCurrency(body: Record<string, unknown>): string | null {
  const orderDetails = asRecord(body['orderDetails']);
  const candidates = [
    readString(asRecord(orderDetails?.['totalAmount']), 'currency'),
    readString(orderDetails, 'currency'),
    readString(body, 'currency'),
  ];
  return candidates.find((candidate): candidate is string => candidate !== null) ?? null;
}

/**
 * Builds the amount from the webhook. `totalAmount` is a bare number in major
 * units (e.g. `40.7`); the currency is only present on some statuses (Scalapay
 * includes `orderDetails` on `created`). When no currency can be found the amount
 * is omitted — the canonical `amount` is optional and the stored transaction
 * already knows its currency, so guessing one would be worse than leaving it out.
 */
function findAmount(body: Record<string, unknown>): Money | undefined {
  const totalMajor = readNumber(body, 'totalAmount');
  if (totalMajor === null) {
    return undefined;
  }
  const currency = findCurrency(body);
  if (currency === null || !isSupportedCurrency(currency)) {
    return undefined;
  }
  return { amountMinor: toMinorUnits(totalMajor, currency), currency };
}

/**
 * Turns a verified Scalapay notification into the canonical event.
 *
 * Scalapay sends no event id, so `eventId` is the stable `orderToken:status`
 * pair Scalapay retries against; the caller stores it as `provider_event_id`.
 */
export function parseScalapayWebhook(
  input: ScalapayWebhookInput,
  now: () => number = Date.now,
): Omit<ParsedWebhookEvent, 'provider'> {
  const body = parseBody(input.rawBody);
  if (!body) {
    throw new ScalapayWebhookError('The Scalapay webhook body is not a JSON object.');
  }

  const orderToken = readString(body, 'orderToken');
  const status = readString(body, 'status');
  if (orderToken === null || status === null) {
    throw new ScalapayWebhookError('The Scalapay webhook body is missing orderToken or status.');
  }

  const mappedStatus = mapScalapayPaymentStatus(status);
  const amount = findAmount(body);

  return {
    eventId: `${orderToken}:${status}`,
    eventType: status,
    providerReference: orderToken,
    ...(mappedStatus !== undefined ? { status: mappedStatus } : {}),
    ...(amount !== undefined ? { amount } : {}),
    receivedAt: new Date(now()).toISOString(),
    raw: body,
  };
}
