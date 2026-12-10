import { createHmac, timingSafeEqual } from 'node:crypto';

import {
  isSupportedCurrency,
  type Money,
  type ParsedWebhookEvent,
  type TransactionStatus,
} from '@payrata/shared';

import { KlarnaAdapterError } from './errors';

/**
 * Klarna webhook verification and parsing.
 *
 * Klarna signs every asynchronous notification (Klarna docs, "Register
 * Webhooks" — https://docs.klarna.com/acquirer/paytrail/additional-tools/notifications/webhooks-registration/):
 *
 *   * HMAC-SHA256 over the **raw** HTTP body (the bytes as received, not a
 *     re-serialized object),
 *   * the digest is rendered as **lowercase hexadecimal** (64 characters) —
 *     explicitly not Base64,
 *   * the result travels in the `Klarna-Signature` header,
 *   * the `Klarna-Signing-Key-Id` header names which of your signing keys
 *     produced it, so several keys may be valid at once during a rotation.
 *
 * Replay defence has two independent layers:
 *
 *   1. the `metadata.occurred_at` timestamp must sit inside a tolerance window
 *      ({@link DEFAULT_WEBHOOK_TOLERANCE_MS}), rejecting replayed deliveries,
 *      and
 *   2. `metadata.event_id` is persisted as `provider_event_id`; the
 *      `webhook_events` table is unique on `(provider, provider_event_id)`, so a
 *      redelivery of an already-stored event is discarded as a duplicate.
 *
 * Note on the timestamp window: Klarna retries a failed delivery for up to 12
 * hours (10s, 2m, 15m, 3h, 6h, 12h). The default tolerance is deliberately far
 * shorter than that, so a genuinely old delivery is rejected here. An
 * integration that must honour late retries should raise
 * `webhookToleranceMs`; the `(provider, provider_event_id)` constraint remains
 * the authoritative duplicate guard either way.
 */

/** Header carrying the lowercase-hex HMAC-SHA256 of the raw body. */
export const KLARNA_SIGNATURE_HEADER = 'klarna-signature';
/** Header naming the signing key the signature was produced with. */
export const KLARNA_SIGNING_KEY_ID_HEADER = 'klarna-signing-key-id';

/** Default freshness window for `metadata.occurred_at`: five minutes. */
export const DEFAULT_WEBHOOK_TOLERANCE_MS = 5 * 60 * 1000;

/** Shape of the signature Klarna sends: 64 lowercase hex characters. */
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;

export interface KlarnaWebhookInput {
  /** Raw, unmodified request body. */
  readonly rawBody: string;
  /** Lower-cased header names mapped to their values. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface KlarnaWebhookVerificationOptions {
  /** Active signing keys, keyed by the id Klarna sends in the header. */
  readonly signingKeys: Readonly<Record<string, string>>;
  /** Freshness window for `metadata.occurred_at`. Defaults to five minutes. */
  readonly toleranceMs?: number;
  /** Injectable clock (ms since epoch) for tests. */
  readonly now?: () => number;
}

/** Why a delivery was rejected. Stable, machine-readable, never a secret. */
export type KlarnaWebhookRejection =
  | 'missing_signature'
  | 'missing_key_id'
  | 'unknown_key'
  | 'invalid_signature'
  | 'malformed_body'
  | 'missing_occurred_at'
  | 'stale_timestamp';

export interface KlarnaWebhookVerification {
  readonly ok: boolean;
  readonly reason: KlarnaWebhookRejection | null;
}

/** Thrown by {@link parseKlarnaWebhook} when a verified body cannot be used. */
export class KlarnaWebhookError extends KlarnaAdapterError {
  constructor(message: string) {
    super(message);
    this.name = 'KlarnaWebhookError';
  }
}

/** HMAC-SHA256 of `rawBody`, as lowercase hexadecimal (Klarna's encoding). */
export function computeKlarnaSignature(rawBody: string, signingKey: string): string {
  return createHmac('sha256', signingKey).update(rawBody, 'utf8').digest('hex');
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
 * Verifies a Klarna delivery: a valid HMAC signature from a known signing key,
 * over a body whose `occurred_at` is inside the freshness window.
 *
 * The signature is checked before the timestamp, so a forged body never reaches
 * the timestamp logic.
 */
export function verifyKlarnaWebhook(
  input: KlarnaWebhookInput,
  options: KlarnaWebhookVerificationOptions,
): KlarnaWebhookVerification {
  const signature = (input.headers[KLARNA_SIGNATURE_HEADER] ?? '').trim().toLowerCase();
  if (signature.length === 0) {
    return { ok: false, reason: 'missing_signature' };
  }

  const keyId = (input.headers[KLARNA_SIGNING_KEY_ID_HEADER] ?? '').trim();
  if (keyId.length === 0) {
    return { ok: false, reason: 'missing_key_id' };
  }

  const signingKey = options.signingKeys[keyId];
  if (typeof signingKey !== 'string' || signingKey.length === 0) {
    return { ok: false, reason: 'unknown_key' };
  }

  if (!SIGNATURE_PATTERN.test(signature)) {
    return { ok: false, reason: 'invalid_signature' };
  }
  if (!signaturesMatch(computeKlarnaSignature(input.rawBody, signingKey), signature)) {
    return { ok: false, reason: 'invalid_signature' };
  }

  const body = parseBody(input.rawBody);
  if (!body) {
    return { ok: false, reason: 'malformed_body' };
  }
  const occurredAt = readString(asRecord(body['metadata']), 'occurred_at');
  if (occurredAt === null) {
    return { ok: false, reason: 'missing_occurred_at' };
  }
  const occurredMs = Date.parse(occurredAt);
  if (!Number.isFinite(occurredMs)) {
    return { ok: false, reason: 'missing_occurred_at' };
  }
  const tolerance = options.toleranceMs ?? DEFAULT_WEBHOOK_TOLERANCE_MS;
  const now = (options.now ?? Date.now)();
  if (Math.abs(now - occurredMs) > tolerance) {
    return { ok: false, reason: 'stale_timestamp' };
  }

  return { ok: true, reason: null };
}

/** Klarna event-type suffix -> canonical transaction status. */
const EVENT_STATUS_BY_SUFFIX: Readonly<Record<string, TransactionStatus>> = {
  authorized: 'authorized',
  captured: 'captured',
  canceled: 'cancelled',
  cancelled: 'cancelled',
  declined: 'failed',
  expired: 'failed',
  failed: 'failed',
};

/** Maps e.g. `payment.transaction.state-change.authorized` -> `authorized`. */
export function mapKlarnaEventStatus(eventType: string): TransactionStatus | undefined {
  const separator = eventType.lastIndexOf('.');
  const suffix = (separator === -1 ? eventType : eventType.slice(separator + 1)).toLowerCase();
  return EVENT_STATUS_BY_SUFFIX[suffix];
}

/** Searches the documented envelopes for the order reference an event carries. */
function findOrderReference(body: Record<string, unknown>): string | undefined {
  const data = asRecord(body['data']);
  const payload = asRecord(body['payload']);
  const candidates = [
    readString(data, 'order_id'),
    readString(payload, 'order_id'),
    readString(asRecord(data?.['order']), 'order_id'),
    readString(asRecord(payload?.['order']), 'order_id'),
    readString(body, 'order_id'),
  ];
  return candidates.find((candidate): candidate is string => candidate !== null);
}

/** Searches the documented envelopes for an amount expressed in minor units. */
function findAmount(body: Record<string, unknown>): Money | undefined {
  const sources = [
    asRecord(body['data']),
    asRecord(body['payload']),
    asRecord(asRecord(body['data'])?.['order']),
    asRecord(asRecord(body['payload'])?.['order']),
    body,
  ];
  for (const source of sources) {
    const amountMinor = readNumber(source, 'order_amount');
    const currency = readString(source, 'purchase_currency');
    if (amountMinor !== null && currency !== null && isSupportedCurrency(currency)) {
      return { amountMinor, currency };
    }
  }
  return undefined;
}

/**
 * Turns a verified Klarna notification into the canonical event.
 *
 * `metadata.event_id` is the stable dedupe key Klarna retries against; the
 * caller stores it as `provider_event_id`.
 */
export function parseKlarnaWebhook(
  input: KlarnaWebhookInput,
  now: () => number = Date.now,
): Omit<ParsedWebhookEvent, 'provider'> {
  const body = parseBody(input.rawBody);
  if (!body) {
    throw new KlarnaWebhookError('The Klarna webhook body is not a JSON object.');
  }
  const metadata = asRecord(body['metadata']);
  const eventId = readString(metadata, 'event_id');
  const eventType = readString(metadata, 'event_type');
  if (eventId === null || eventType === null) {
    throw new KlarnaWebhookError(
      'The Klarna webhook body is missing metadata.event_id or metadata.event_type.',
    );
  }

  const providerReference = findOrderReference(body);
  const status = mapKlarnaEventStatus(eventType);
  const amount = findAmount(body);

  return {
    eventId,
    eventType,
    ...(providerReference !== undefined ? { providerReference } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(amount !== undefined ? { amount } : {}),
    receivedAt: new Date(now()).toISOString(),
    raw: body,
  };
}
