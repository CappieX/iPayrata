import type { TransactionStatus } from '@payrata/shared';

import { FinancialInvariantError } from './errors';

/**
 * Financial invariants enforced at the application layer.
 * These mirror database-level constraints and MUST both hold.
 */

/** Amounts are positive integer minor units. */
export function assertPositiveAmount(amountMinor: number): void {
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
    throw new FinancialInvariantError(
      `Amount must be a positive integer minor unit, received ${amountMinor}`,
    );
  }
}

/** Capture is only valid from `authorized`; a captured payment cannot be captured again. */
export function assertCaptureAllowed(status: TransactionStatus): void {
  if (status !== 'authorized') {
    throw new FinancialInvariantError(
      `Capture is only allowed from 'authorized', current status is '${status}'`,
    );
  }
}

/**
 * The cumulative refunded amount must never exceed the captured amount.
 * Supports partial refunds where the provider allows them.
 */
export function assertRefundWithinCaptured(params: {
  capturedMinor: number;
  alreadyRefundedMinor: number;
  refundMinor: number;
}): void {
  const { capturedMinor, alreadyRefundedMinor, refundMinor } = params;
  assertPositiveAmount(refundMinor);
  if (alreadyRefundedMinor + refundMinor > capturedMinor) {
    throw new FinancialInvariantError(
      `Refund of ${refundMinor} would exceed captured ${capturedMinor} ` +
        `(already refunded ${alreadyRefundedMinor})`,
    );
  }
}

/**
 * A transaction may only be marked successful (captured) when a confirmed
 * provider result backs it. Unknown outcomes must not be treated as success.
 */
export function assertCapturableFromProviderResult(providerStatus: TransactionStatus): void {
  if (providerStatus !== 'authorized' && providerStatus !== 'captured') {
    throw new FinancialInvariantError(
      `Cannot confirm capture from provider status '${providerStatus}'`,
    );
  }
}
