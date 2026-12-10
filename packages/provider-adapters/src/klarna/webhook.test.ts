import { describe, expect, it } from 'vitest';

import {
  DEFAULT_WEBHOOK_TOLERANCE_MS,
  KLARNA_SIGNATURE_HEADER,
  KLARNA_SIGNING_KEY_ID_HEADER,
  KlarnaWebhookError,
  computeKlarnaSignature,
  mapKlarnaEventStatus,
  parseKlarnaWebhook,
  verifyKlarnaWebhook,
  type KlarnaWebhookInput,
} from './webhook';

const SIGNING_KEY = 'payrata-signing-key-1';
const KEY_ID = 'key-1';
const SIGNING_KEYS = { [KEY_ID]: SIGNING_KEY };

/** A fixed clock so the freshness window is deterministic. */
const NOW = Date.parse('2026-12-10T12:00:00.000Z');

function body(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    metadata: {
      event_id: 'b0e715e0-2ebd-462f-80f6-1366b4f9a4af',
      event_type: 'payment.transaction.state-change.authorized',
      event_version: 'v2',
      occurred_at: '2026-12-10T11:59:30.000Z',
      webhook_id: 'wh_123',
      live: false,
    },
    data: {
      order_id: 'f3392f8b-6116-4073-ab96-e330819e2c07',
      order_amount: 1050,
      purchase_currency: 'EUR',
    },
    ...overrides,
  });
}

/** Builds a validly signed delivery, with optional header/body tweaks. */
function signed(
  rawBody: string,
  options: {
    keyId?: string | null;
    signature?: string | null;
    signingKeys?: Record<string, string>;
  } = {},
): { input: KlarnaWebhookInput; signingKeys: Record<string, string> } {
  const signingKeys = options.signingKeys ?? SIGNING_KEYS;
  const signature =
    options.signature === undefined
      ? computeKlarnaSignature(rawBody, SIGNING_KEY)
      : options.signature;
  const keyId = options.keyId === undefined ? KEY_ID : options.keyId;

  const headers: Record<string, string> = {};
  if (signature !== null) {
    headers[KLARNA_SIGNATURE_HEADER] = signature;
  }
  if (keyId !== null) {
    headers[KLARNA_SIGNING_KEY_ID_HEADER] = keyId;
  }
  return { input: { rawBody, headers }, signingKeys };
}

const verifyOptions = (signingKeys: Record<string, string>, now = NOW) => ({
  signingKeys,
  now: () => now,
});

describe('verifyKlarnaWebhook', () => {
  it('accepts a delivery signed with HMAC-SHA256 over the raw body', () => {
    const { input, signingKeys } = signed(body());
    expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys))).toEqual({
      ok: true,
      reason: null,
    });
  });

  it('encodes the signature as lowercase hexadecimal, not Base64', () => {
    expect(computeKlarnaSignature(body(), SIGNING_KEY)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a tampered body', () => {
    const { input, signingKeys } = signed(body());
    const tampered: KlarnaWebhookInput = {
      rawBody: input.rawBody.replace('1050', '999999'),
      headers: input.headers,
    };
    expect(verifyKlarnaWebhook(tampered, verifyOptions(signingKeys))).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('rejects a signature made with the wrong key', () => {
    const { input, signingKeys } = signed(body(), {
      signature: computeKlarnaSignature(body(), 'someone-elses-key'),
    });
    expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys))).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('rejects a signature that is not 64 hex characters', () => {
    const { input, signingKeys } = signed(body(), { signature: 'not-hex' });
    expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys))).toEqual({
      ok: false,
      reason: 'invalid_signature',
    });
  });

  it('rejects a delivery with no signature header', () => {
    const { input, signingKeys } = signed(body(), { signature: null });
    expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys))).toEqual({
      ok: false,
      reason: 'missing_signature',
    });
  });

  it('rejects a delivery with no signing-key id header', () => {
    const { input, signingKeys } = signed(body(), { keyId: null });
    expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys))).toEqual({
      ok: false,
      reason: 'missing_key_id',
    });
  });

  it('rejects a signing-key id it does not hold', () => {
    const { input, signingKeys } = signed(body(), { keyId: 'key-unknown' });
    expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys))).toEqual({
      ok: false,
      reason: 'unknown_key',
    });
  });

  it('rejects a validly signed body that is not JSON', () => {
    const { input, signingKeys } = signed('not json at all');
    expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys))).toEqual({
      ok: false,
      reason: 'malformed_body',
    });
  });

  it('rejects a body with no occurred_at timestamp', () => {
    const { input, signingKeys } = signed(JSON.stringify({ metadata: { event_id: 'e' } }));
    expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys))).toEqual({
      ok: false,
      reason: 'missing_occurred_at',
    });
  });

  describe('replay protection', () => {
    it('rejects a replayed delivery whose timestamp is older than the window', () => {
      const stale = body({
        metadata: {
          event_id: 'e-1',
          event_type: 'payment.transaction.state-change.captured',
          occurred_at: new Date(NOW - DEFAULT_WEBHOOK_TOLERANCE_MS - 60_000).toISOString(),
        },
      });
      const { input, signingKeys } = signed(stale);
      expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys))).toEqual({
        ok: false,
        reason: 'stale_timestamp',
      });
    });

    it('accepts a delivery inside the freshness window', () => {
      const recent = body({
        metadata: {
          event_id: 'e-2',
          event_type: 'payment.transaction.state-change.captured',
          occurred_at: new Date(NOW - 1_000).toISOString(),
        },
      });
      const { input, signingKeys } = signed(recent);
      expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys)).ok).toBe(true);
    });

    it('honours a caller-supplied tolerance', () => {
      // Ten minutes old: stale under the default five-minute window, fresh once
      // the caller raises the tolerance to thirty minutes.
      const tenMinutesOld = body({
        metadata: {
          event_id: 'e-3',
          event_type: 'payment.transaction.state-change.captured',
          occurred_at: new Date(NOW - 10 * 60_000).toISOString(),
        },
      });
      const { input, signingKeys } = signed(tenMinutesOld);
      expect(verifyKlarnaWebhook(input, verifyOptions(signingKeys))).toEqual({
        ok: false,
        reason: 'stale_timestamp',
      });
      expect(
        verifyKlarnaWebhook(input, { signingKeys, now: () => NOW, toleranceMs: 30 * 60_000 }).ok,
      ).toBe(true);
    });
  });
});

describe('mapKlarnaEventStatus', () => {
  it('maps documented state-change events to canonical statuses', () => {
    expect(mapKlarnaEventStatus('payment.transaction.state-change.authorized')).toBe('authorized');
    expect(mapKlarnaEventStatus('payment.transaction.state-change.captured')).toBe('captured');
    expect(mapKlarnaEventStatus('payment.transaction.state-change.canceled')).toBe('cancelled');
    expect(mapKlarnaEventStatus('payment.transaction.state-change.declined')).toBe('failed');
    expect(mapKlarnaEventStatus('payment.transaction.state-change.expired')).toBe('failed');
  });

  it('returns undefined for event types it does not recognise', () => {
    expect(mapKlarnaEventStatus('payment.request.state-change.in-progress')).toBeUndefined();
  });
});

describe('parseKlarnaWebhook', () => {
  it('extracts the dedupe key, type, reference, status and amount', () => {
    const event = parseKlarnaWebhook({ rawBody: body(), headers: {} }, () => NOW);
    expect(event).toMatchObject({
      eventId: 'b0e715e0-2ebd-462f-80f6-1366b4f9a4af',
      eventType: 'payment.transaction.state-change.authorized',
      providerReference: 'f3392f8b-6116-4073-ab96-e330819e2c07',
      status: 'authorized',
      amount: { amountMinor: 1050, currency: 'EUR' },
      receivedAt: '2026-12-10T12:00:00.000Z',
    });
  });

  it('leaves status undefined for an event type it cannot map', () => {
    const raw = JSON.stringify({
      metadata: {
        event_id: 'e-4',
        event_type: 'payment.request.state-change.in-progress',
        occurred_at: '2026-12-10T11:59:30.000Z',
      },
    });
    expect(parseKlarnaWebhook({ rawBody: raw, headers: {} }).status).toBeUndefined();
  });

  it('throws when the dedupe key is missing', () => {
    const raw = JSON.stringify({ metadata: { event_type: 'x' } });
    expect(() => parseKlarnaWebhook({ rawBody: raw, headers: {} })).toThrow(KlarnaWebhookError);
  });

  it('throws when the body is not JSON', () => {
    expect(() => parseKlarnaWebhook({ rawBody: '<html>', headers: {} })).toThrow(
      KlarnaWebhookError,
    );
  });
});
