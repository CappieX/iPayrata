import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  SCALAPAY_DEFAULT_WEBHOOK_TOLERANCE_MS,
  SCALAPAY_SIGNATURE_HEADER,
  SCALAPAY_TIMESTAMP_HEADER,
  ScalapayWebhookError,
  computeScalapaySignature,
  mapScalapayPaymentStatus,
  parseScalapayWebhook,
  verifyScalapayWebhook,
  type ScalapayWebhookInput,
} from './webhook';

const API_KEY = 'sp_sandbox_key_1a2b3c4d5e6f';
const ORDER_TOKEN = 'tok_a1b2c3d4e5f6';

/** A fixed clock so the freshness window is deterministic. */
const NOW = Date.parse('2026-12-11T12:00:00.000Z');

/** A realistic `charged` notification, as Scalapay posts it. */
function body(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    merchantReference: 'order-123',
    totalAmount: 40.7,
    status: 'charged',
    orderToken: ORDER_TOKEN,
    // Present on `created`; carries the only currency in the payload.
    orderDetails: { totalAmount: { amount: '40.70', currency: 'EUR' } },
    ...overrides,
  });
}

/** A validly signed delivery, with optional header tweaks. */
function signed(
  rawBody: string,
  options: {
    apiKey?: string;
    timestamp?: string;
    signature?: string | null;
    withSignature?: boolean;
    withTimestamp?: boolean;
  } = {},
): ScalapayWebhookInput {
  const apiKey = options.apiKey ?? API_KEY;
  const timestamp = options.timestamp ?? String(NOW);
  const signature =
    options.signature === undefined
      ? computeScalapaySignature(rawBody, timestamp, apiKey)
      : options.signature;

  const headers: Record<string, string> = {};
  if ((options.withSignature ?? true) && signature !== null) {
    headers[SCALAPAY_SIGNATURE_HEADER] = signature;
  }
  if (options.withTimestamp ?? true) {
    headers[SCALAPAY_TIMESTAMP_HEADER] = timestamp;
  }
  return { rawBody, headers };
}

const now = () => () => NOW;

describe('verifyScalapayWebhook', () => {
  it('accepts a delivery signed with HMAC-SHA256 over V1:timestamp:body', () => {
    expect(verifyScalapayWebhook(signed(body()), { apiKey: API_KEY, now: now() })).toEqual({
      ok: true,
      reason: null,
    });
  });

  it('encodes the signature as lowercase hexadecimal, not Base64', () => {
    const signature = computeScalapaySignature(body(), String(NOW), API_KEY);
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
  });

  it('signs the version and timestamp, not the bare body (unlike Klarna)', () => {
    const rawBody = body();
    const timestamp = String(NOW);
    const expected = createHmac('sha256', API_KEY)
      .update(`V1:${timestamp}:${rawBody}`, 'utf8')
      .digest('hex');
    expect(computeScalapaySignature(rawBody, timestamp, API_KEY)).toBe(expected);
    // A signature over the raw body alone must NOT match.
    const bodyOnly = createHmac('sha256', API_KEY).update(rawBody, 'utf8').digest('hex');
    expect(bodyOnly).not.toBe(expected);
  });

  it('rejects a tampered body', () => {
    const input = signed(body());
    const tampered: ScalapayWebhookInput = {
      rawBody: input.rawBody.replace('40.7', '9999'),
      headers: input.headers,
    };
    expect(verifyScalapayWebhook(tampered, { apiKey: API_KEY, now: now() })).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('rejects a tampered timestamp (it is part of the signed string)', () => {
    const input = signed(body());
    const tampered: ScalapayWebhookInput = {
      rawBody: input.rawBody,
      headers: { ...input.headers, [SCALAPAY_TIMESTAMP_HEADER]: String(NOW + 1) },
    };
    expect(verifyScalapayWebhook(tampered, { apiKey: API_KEY, now: now() })).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('rejects a signature made with the wrong key', () => {
    const input = signed(body(), {
      signature: computeScalapaySignature(body(), String(NOW), 'someone-elses-key'),
    });
    expect(verifyScalapayWebhook(input, { apiKey: API_KEY, now: now() })).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('rejects a differently-encoded digest (a wrong algorithm or encoding)', () => {
    const rawBody = body();
    const base64 = createHmac('sha256', API_KEY)
      .update(`V1:${NOW}:${rawBody}`, 'utf8')
      .digest('base64');
    const sha1Hex = createHmac('sha1', API_KEY)
      .update(`V1:${NOW}:${rawBody}`, 'utf8')
      .digest('hex');

    for (const wrong of [base64, sha1Hex]) {
      // Neither is 64 lowercase hex characters, so it is rejected on shape.
      expect(
        verifyScalapayWebhook(signed(rawBody, { signature: wrong }), {
          apiKey: API_KEY,
          now: now(),
        }),
      ).toEqual({ ok: false, reason: 'invalid_signature' });
    }
  });

  it('rejects a signature that is not 64 hex characters', () => {
    const input = signed(body(), { signature: 'not-hex' });
    expect(verifyScalapayWebhook(input, { apiKey: API_KEY, now: now() })).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('rejects a delivery with no signature header', () => {
    const input = signed(body(), { withSignature: false });
    expect(verifyScalapayWebhook(input, { apiKey: API_KEY, now: now() })).toEqual({
      ok: false,
      reason: 'missing_signature',
    });
  });

  it('rejects a delivery with no timestamp header', () => {
    const input = signed(body(), { withTimestamp: false });
    expect(verifyScalapayWebhook(input, { apiKey: API_KEY, now: now() })).toEqual({
      ok: false,
      reason: 'missing_timestamp',
    });
  });

  it('rejects a non-numeric timestamp', () => {
    const input = signed(body(), { timestamp: 'yesterday' });
    expect(verifyScalapayWebhook(input, { apiKey: API_KEY, now: now() })).toEqual({
      ok: false,
      reason: 'invalid_timestamp',
    });
  });

  describe('replay protection', () => {
    it('rejects a replayed delivery whose timestamp is older than the window', () => {
      const stale = String(NOW - SCALAPAY_DEFAULT_WEBHOOK_TOLERANCE_MS - 60_000);
      expect(
        verifyScalapayWebhook(signed(body(), { timestamp: stale }), {
          apiKey: API_KEY,
          now: now(),
        }),
      ).toEqual({ ok: false, reason: 'stale_timestamp' });
    });

    it('rejects a future-dated timestamp outside the window', () => {
      const future = String(NOW + SCALAPAY_DEFAULT_WEBHOOK_TOLERANCE_MS + 60_000);
      expect(
        verifyScalapayWebhook(signed(body(), { timestamp: future }), {
          apiKey: API_KEY,
          now: now(),
        }),
      ).toEqual({ ok: false, reason: 'stale_timestamp' });
    });

    it('accepts a delivery inside the freshness window', () => {
      const recent = String(NOW - 1_000);
      expect(
        verifyScalapayWebhook(signed(body(), { timestamp: recent }), {
          apiKey: API_KEY,
          now: now(),
        }).ok,
      ).toBe(true);
    });

    it('honours a caller-supplied tolerance', () => {
      // Ten minutes old: stale under the default five-minute window, fresh once
      // the caller raises the tolerance to thirty minutes.
      const tenMinutesOld = String(NOW - 10 * 60_000);
      const input = signed(body(), { timestamp: tenMinutesOld });
      expect(verifyScalapayWebhook(input, { apiKey: API_KEY, now: now() })).toEqual({
        ok: false,
        reason: 'stale_timestamp',
      });
      expect(
        verifyScalapayWebhook(input, {
          apiKey: API_KEY,
          now: now(),
          toleranceMs: 30 * 60_000,
        }).ok,
      ).toBe(true);
    });
  });
});

describe('mapScalapayPaymentStatus', () => {
  it('maps documented payment statuses to canonical statuses', () => {
    expect(mapScalapayPaymentStatus('created')).toBe('initiated');
    expect(mapScalapayPaymentStatus('authorized')).toBe('authorized');
    expect(mapScalapayPaymentStatus('charged')).toBe('captured');
    expect(mapScalapayPaymentStatus('refunded')).toBe('captured');
    expect(mapScalapayPaymentStatus('expired')).toBe('failed');
  });

  it('is case- and whitespace-insensitive', () => {
    expect(mapScalapayPaymentStatus(' CHARGED ')).toBe('captured');
  });

  it('returns undefined for a status it does not recognise', () => {
    expect(mapScalapayPaymentStatus('something_new')).toBeUndefined();
  });
});

describe('parseScalapayWebhook', () => {
  it('extracts the stable dedupe key, type, reference, status and amount', () => {
    const event = parseScalapayWebhook({ rawBody: body(), headers: {} }, now());
    expect(event).toMatchObject({
      // Scalapay sends no event id; `orderToken:status` is the stable key that
      // the retry system repeats, so it is what `provider_event_id` stores.
      eventId: `${ORDER_TOKEN}:charged`,
      eventType: 'charged',
      providerReference: ORDER_TOKEN,
      status: 'captured',
      amount: { amountMinor: 4070, currency: 'EUR' },
      receivedAt: '2026-12-11T12:00:00.000Z',
    });
  });

  it('omits the amount when no currency can be found in the payload', () => {
    const raw = body({ orderDetails: undefined });
    const event = parseScalapayWebhook({ rawBody: raw, headers: {} }, now());
    expect(event.status).toBe('captured');
    expect(event.amount).toBeUndefined();
  });

  it('leaves status undefined for a status it cannot map', () => {
    const event = parseScalapayWebhook(
      { rawBody: body({ status: 'something_new' }), headers: {} },
      now(),
    );
    expect(event.status).toBeUndefined();
    expect(event.eventType).toBe('something_new');
  });

  it('throws when the order token is missing', () => {
    const raw = body({ orderToken: undefined });
    expect(() => parseScalapayWebhook({ rawBody: raw, headers: {} })).toThrow(ScalapayWebhookError);
  });

  it('throws when the status is missing', () => {
    const raw = body({ status: undefined });
    expect(() => parseScalapayWebhook({ rawBody: raw, headers: {} })).toThrow(ScalapayWebhookError);
  });

  it('throws when the body is not JSON', () => {
    expect(() => parseScalapayWebhook({ rawBody: '<html>', headers: {} })).toThrow(
      ScalapayWebhookError,
    );
  });
});
