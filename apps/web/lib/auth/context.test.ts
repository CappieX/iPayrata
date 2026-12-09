import { describe, expect, it } from 'vitest';

import type { MerchantMembership } from './context';
import { isMerchantOfRecord, pickActiveMerchant } from './context';

/**
 * Merchant-switching selection rules.
 *
 * These are the pure decisions behind "which merchant is this request acting
 * in". The integration suite proves the same behaviour end to end against live
 * membership rows; this suite pins the fallback rules themselves, which is where
 * a stale cookie could otherwise lock a user out or, worse, silently scope their
 * request to a merchant they no longer belong to.
 */

const MERCHANT_A = '11111111-1111-4111-8111-111111111111';
const MERCHANT_B = '22222222-2222-4222-8222-222222222222';
const MERCHANT_C = '33333333-3333-4333-8333-333333333333';

function membership(merchantId: string, joinedAt: string | null): MerchantMembership {
  return {
    merchantId,
    role: 'owner',
    track: 'direct_orchestrator',
    legalName: `Merchant ${merchantId.slice(0, 4)}`,
    tradingName: null,
    joinedAt,
  };
}

const MEMBERSHIPS = [
  membership(MERCHANT_A, '2026-01-01T00:00:00.000Z'),
  membership(MERCHANT_B, '2026-02-01T00:00:00.000Z'),
];

describe('pickActiveMerchant', () => {
  it('honours the stored preference when it is still an active membership', () => {
    expect(pickActiveMerchant(MEMBERSHIPS, MERCHANT_B)?.merchantId).toBe(MERCHANT_B);
  });

  it('defaults to the oldest membership when there is no preference', () => {
    expect(pickActiveMerchant(MEMBERSHIPS, null)?.merchantId).toBe(MERCHANT_A);
  });

  it('falls back to the oldest membership when the preference is unknown', () => {
    expect(pickActiveMerchant(MEMBERSHIPS, MERCHANT_C)?.merchantId).toBe(MERCHANT_A);
  });

  it('never selects a merchant the user is not a member of', () => {
    const single = [membership(MERCHANT_A, '2026-01-01T00:00:00.000Z')];
    expect(pickActiveMerchant(single, MERCHANT_B)?.merchantId).toBe(MERCHANT_A);
  });

  it('returns null when the user has no active membership at all', () => {
    expect(pickActiveMerchant([], MERCHANT_A)).toBeNull();
    expect(pickActiveMerchant([], null)).toBeNull();
  });
});

describe('isMerchantOfRecord', () => {
  it('is true only for a merchant_of_record tenant', () => {
    expect(isMerchantOfRecord({ ...membership(MERCHANT_A, null), track: 'merchant_of_record' })).toBe(
      true,
    );
    expect(isMerchantOfRecord(membership(MERCHANT_B, null))).toBe(false);
    expect(isMerchantOfRecord(null)).toBe(false);
  });
});
