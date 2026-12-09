import { createHash } from 'node:crypto';

/**
 * Deterministic idempotency-key derivation.
 *
 * Internal keys are stable so that retries of the same logical operation reuse the
 * same key. Provider idempotency keys are generated separately inside each adapter,
 * because providers document different requirements and limits.
 */

function hashKey(parts: ReadonlyArray<string | number>): string {
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

/** Stable idempotency key for a transaction scoped to a merchant. */
export function transactionIdempotencyKey(merchantId: string, rawKey: string): string {
  return `txn_${hashKey([merchantId, rawKey])}`;
}

/** Stable idempotency key for a single provider attempt. */
export function attemptIdempotencyKey(params: {
  transactionId: string;
  attemptNumber: number;
  provider: string;
}): string {
  const { transactionId, attemptNumber, provider } = params;
  return `att_${hashKey([transactionId, attemptNumber, provider])}`;
}

/** Stable idempotency key for a refund. */
export function refundIdempotencyKey(transactionId: string, rawKey: string): string {
  return `ref_${hashKey([transactionId, rawKey])}`;
}
