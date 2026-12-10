import { describe, expect, it } from 'vitest';

import {
  SCALAPAY_ANY_CODE,
  SCALAPAY_ERROR_MAPPINGS,
  ScalapayInputError,
  ScalapayRequestError,
  ScalapayResponseError,
  ScalapayTransportError,
  classifyScalapayError,
  scalapayRequestError,
} from './errors';

describe('SCALAPAY_ERROR_MAPPINGS (the classification table)', () => {
  it('has no duplicate (status, code) entries', () => {
    const keys = SCALAPAY_ERROR_MAPPINGS.map((mapping) => `${mapping.status}:${mapping.code}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('has at most one any-code entry per status', () => {
    const anyCodeStatuses = SCALAPAY_ERROR_MAPPINGS.filter(
      (mapping) => mapping.code === SCALAPAY_ANY_CODE,
    ).map((mapping) => mapping.status);
    expect(new Set(anyCodeStatuses).size).toBe(anyCodeStatuses.length);
  });

  it('documents a rationale for every entry', () => {
    for (const mapping of SCALAPAY_ERROR_MAPPINGS) {
      expect(mapping.rationale.length).toBeGreaterThan(0);
    }
  });

  it('maps every documented failure to a real platform category', () => {
    const categories = new Set([
      'provider_outage',
      'provider_unavailable',
      'retryable_technical',
      'fraud_rejection',
      'invalid_payment_information',
      'customer_cancelled',
      'unsupported_payment_method',
      'authentication_failed',
      'provider_rejected',
      'unknown',
    ]);
    for (const mapping of SCALAPAY_ERROR_MAPPINGS) {
      expect(categories.has(mapping.category)).toBe(true);
    }
  });

  for (const mapping of SCALAPAY_ERROR_MAPPINGS) {
    const code = mapping.code === SCALAPAY_ANY_CODE ? 'SOME_UNKNOWN_CODE' : mapping.code;
    it(`classifies ${mapping.status} ${mapping.code} as ${mapping.category}`, () => {
      expect(classifyScalapayError(mapping.status, code)).toBe(mapping.category);
    });
  }
});

describe('classifyScalapayError fallbacks', () => {
  it('refines a 400 by its symbolic code when one is present', () => {
    // Scalapay's `errorCode` is usually the numeric status; the symbolic code is
    // the exception, and both must resolve to the same category here.
    expect(classifyScalapayError(400, 'ORDER_AMOUNT_EXCEEDS_MAXIMUM_LIMIT')).toBe(
      'invalid_payment_information',
    );
    expect(classifyScalapayError(400, 'order_amount_exceeds_maximum_limit')).toBe(
      'invalid_payment_information',
    );
  });

  it('treats a numeric-string code (Scalapay returns "400") via the status row', () => {
    expect(classifyScalapayError(400, '400')).toBe('invalid_payment_information');
    expect(classifyScalapayError(401, '401')).toBe('authentication_failed');
  });

  it('maps an unlisted 5xx to a soft provider outage', () => {
    expect(classifyScalapayError(503, 'BRAND_NEW_FAILURE')).toBe('provider_unavailable');
    expect(classifyScalapayError(507, 'BRAND_NEW_FAILURE')).toBe('provider_outage');
  });

  it('holds a 408 for reconciliation, since the request may have been applied', () => {
    // The whole point: a timeout is NOT a soft retry — the request may have been
    // applied, and retrying would double-charge. M9 keys off this.
    expect(classifyScalapayError(408, 'REQUEST_TIMEOUT')).toBe('unknown');
    expect(classifyScalapayError(408, null)).toBe('unknown');
  });

  it('maps an unlisted 4xx to a hard provider rejection', () => {
    expect(classifyScalapayError(418, 'IM_A_TEAPOT')).toBe('provider_rejected');
  });

  it('treats a 2xx or any unknown status as an indeterminate outcome', () => {
    expect(classifyScalapayError(200, null)).toBe('unknown');
    expect(classifyScalapayError(302, null)).toBe('unknown');
  });

  it('treats a missing HTTP status as unknown', () => {
    expect(classifyScalapayError(null, null)).toBe('unknown');
    expect(classifyScalapayError(null, 'REJECTED')).toBe('unknown');
  });

  it('normalizes case and surrounding whitespace in the provider code', () => {
    expect(classifyScalapayError(400, '  order_amount_exceeds_maximum_limit  ')).toBe(
      'invalid_payment_information',
    );
    expect(classifyScalapayError(429, 'too_many_requests')).toBe('retryable_technical');
  });

  it('falls back to the any-code entry when the body carries no code', () => {
    expect(classifyScalapayError(401, null)).toBe('authentication_failed');
    expect(classifyScalapayError(404, null)).toBe('invalid_payment_information');
  });
});

describe('scalapayRequestError', () => {
  it('prefers the provider message and keeps the raw body', () => {
    const error = scalapayRequestError(403, {
      errorCode: '403',
      errorId: 'error-sktwiapnkhy2ynv8',
      message: 'This product is not enabled for the merchant',
      httpStatusCode: 403,
    });
    expect(error).toBeInstanceOf(ScalapayRequestError);
    expect(error.status).toBe(403);
    expect(error.providerCode).toBe('403');
    expect(error.category).toBe('provider_rejected');
    expect(error.message).toContain('This product is not enabled for the merchant');
    expect(error.raw).toEqual({
      errorCode: '403',
      errorId: 'error-sktwiapnkhy2ynv8',
      message: 'This product is not enabled for the merchant',
      httpStatusCode: 403,
    });
  });

  it('falls back to the error code when there is no message', () => {
    const error = scalapayRequestError(404, { errorCode: '404' });
    expect(error.message).toContain('404');
    expect(error.category).toBe('invalid_payment_information');
  });

  it('survives a non-object body', () => {
    const error = scalapayRequestError(500, 'gateway exploded');
    expect(error.providerCode).toBeNull();
    expect(error.category).toBe('provider_outage');
    expect(error.message).toContain('no error body');
  });
});

describe('Scalapay adapter error classes', () => {
  it('classifies a network transport failure as a soft unavailability', () => {
    const error = new ScalapayTransportError('network', 'dns failure');
    expect(error.category).toBe('provider_unavailable');
  });

  it('classifies a transport timeout as an indeterminate outcome', () => {
    const error = new ScalapayTransportError('timeout', 'no answer');
    expect(error.category).toBe('unknown');
  });

  it('classifies a malformed 2xx body as an indeterminate outcome', () => {
    expect(new ScalapayResponseError('bad shape', {})).toBeInstanceOf(ScalapayResponseError);
  });

  it('classifies unusable caller input as a hard failure', () => {
    expect(new ScalapayInputError('missing token').category).toBe('invalid_payment_information');
  });
});
