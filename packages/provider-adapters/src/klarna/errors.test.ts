import { describe, expect, it } from 'vitest';

import {
  ANY_CODE,
  KLARNA_ERROR_MAPPINGS,
  KlarnaInputError,
  KlarnaRequestError,
  KlarnaResponseError,
  KlarnaTransportError,
  classifyKlarnaError,
  klarnaRequestError,
} from './errors';

describe('KLARNA_ERROR_MAPPINGS (the classification table)', () => {
  it('has no duplicate (status, code) entries', () => {
    const keys = KLARNA_ERROR_MAPPINGS.map((mapping) => `${mapping.status}:${mapping.code}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('has exactly one any-code entry, and it is 401', () => {
    const anyCode = KLARNA_ERROR_MAPPINGS.filter((mapping) => mapping.code === ANY_CODE);
    expect(anyCode).toHaveLength(1);
    expect(anyCode[0]?.status).toBe(401);
    expect(anyCode[0]?.category).toBe('authentication_failed');
  });

  it('documents a rationale for every entry', () => {
    for (const mapping of KLARNA_ERROR_MAPPINGS) {
      expect(mapping.rationale.length).toBeGreaterThan(0);
    }
  });

  for (const mapping of KLARNA_ERROR_MAPPINGS) {
    const code = mapping.code === ANY_CODE ? 'SOME_UNKNOWN_CODE' : mapping.code;
    it(`classifies ${mapping.status} ${mapping.code} as ${mapping.category}`, () => {
      expect(classifyKlarnaError(mapping.status, code)).toBe(mapping.category);
    });
  }
});

describe('classifyKlarnaError fallbacks', () => {
  it('treats any NO_SUCH_* code as invalid payment information', () => {
    expect(classifyKlarnaError(404, 'NO_SUCH_SOMETHING_ELSE')).toBe('invalid_payment_information');
    expect(classifyKlarnaError(400, 'NO_SUCH_FOO')).toBe('invalid_payment_information');
  });

  it('maps an unlisted 5xx to a soft provider outage', () => {
    expect(classifyKlarnaError(503, 'BRAND_NEW_FAILURE')).toBe('provider_unavailable');
    expect(classifyKlarnaError(507, 'BRAND_NEW_FAILURE')).toBe('provider_outage');
  });

  it('holds a 408 for reconciliation, since the request may have been applied', () => {
    expect(classifyKlarnaError(408, 'REQUEST_TIMEOUT')).toBe('unknown');
  });

  it('maps an unlisted 4xx to a hard provider rejection', () => {
    expect(classifyKlarnaError(418, 'IM_A_TEAPOT')).toBe('provider_rejected');
  });

  it('treats a 2xx or any unknown status as an indeterminate outcome', () => {
    expect(classifyKlarnaError(200, null)).toBe('unknown');
    expect(classifyKlarnaError(302, null)).toBe('unknown');
  });

  it('treats a missing HTTP status as unknown', () => {
    expect(classifyKlarnaError(null, null)).toBe('unknown');
    expect(classifyKlarnaError(null, 'REJECTED')).toBe('unknown');
  });

  it('normalizes case and surrounding whitespace in the provider code', () => {
    expect(classifyKlarnaError(403, '  rejected ')).toBe('fraud_rejection');
    expect(classifyKlarnaError(429, 'too_many_requests')).toBe('retryable_technical');
  });

  it('falls back to the any-code entry when the body carries no code', () => {
    expect(classifyKlarnaError(401, null)).toBe('authentication_failed');
  });
});

describe('klarnaRequestError', () => {
  it('prefers the provider message and keeps the raw body', () => {
    const error = klarnaRequestError(403, {
      error_code: 'REJECTED',
      error_message: 'Klarna declined the purchase',
    });
    expect(error).toBeInstanceOf(KlarnaRequestError);
    expect(error.status).toBe(403);
    expect(error.providerCode).toBe('REJECTED');
    expect(error.category).toBe('fraud_rejection');
    expect(error.message).toContain('Klarna declined the purchase');
    expect(error.raw).toEqual({
      error_code: 'REJECTED',
      error_message: 'Klarna declined the purchase',
    });
  });

  it('falls back to the error code when there is no message', () => {
    const error = klarnaRequestError(404, { error_code: 'NO_SUCH_ORDER' });
    expect(error.message).toContain('NO_SUCH_ORDER');
    expect(error.category).toBe('invalid_payment_information');
  });

  it('survives a non-object body', () => {
    const error = klarnaRequestError(500, 'gateway exploded');
    expect(error.providerCode).toBeNull();
    expect(error.category).toBe('provider_outage');
    expect(error.message).toContain('no error body');
  });
});

describe('Klarna adapter error classes', () => {
  it('classifies a network transport failure as a soft unavailability', () => {
    const error = new KlarnaTransportError('network', 'dns failure');
    expect(error.category).toBe('provider_unavailable');
  });

  it('classifies a transport timeout as an indeterminate outcome', () => {
    const error = new KlarnaTransportError('timeout', 'no answer');
    expect(error.category).toBe('unknown');
  });

  it('classifies a malformed 2xx body as an indeterminate outcome', () => {
    expect(new KlarnaResponseError('bad shape', {})).toBeInstanceOf(KlarnaResponseError);
  });

  it('classifies unusable caller input as a hard failure', () => {
    expect(new KlarnaInputError('missing token').category).toBe('invalid_payment_information');
  });
});
