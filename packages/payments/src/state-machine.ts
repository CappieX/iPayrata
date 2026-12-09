import type { TransactionStatus } from '@payrata/shared';

import { InvalidTransactionTransitionError } from './errors';

/**
 * Explicit transaction state machine.
 *
 * Status changes must go through these rules; arbitrary status writes are rejected.
 * `pending_reconciliation` represents an unknown provider outcome and is never
 * treated as a confirmed failure.
 */
export const TRANSACTION_TRANSITIONS: Record<TransactionStatus, readonly TransactionStatus[]> = {
  initiated: ['routing', 'cancelled', 'failed'],
  routing: ['provider_processing', 'cancelled', 'failed'],
  provider_processing: ['authorized', 'failed', 'pending_reconciliation', 'cancelled'],
  authorized: ['captured', 'cancelled', 'pending_reconciliation'],
  pending_reconciliation: ['authorized', 'captured', 'failed', 'cancelled'],
  captured: [],
  failed: [],
  cancelled: [],
};

/** True if the transaction may move from `from` to `to`. */
export function canTransition(from: TransactionStatus, to: TransactionStatus): boolean {
  return TRANSACTION_TRANSITIONS[from].includes(to);
}

/** Throws `InvalidTransactionTransitionError` unless the transition is allowed. */
export function assertTransition(from: TransactionStatus, to: TransactionStatus): void {
  if (!canTransition(from, to)) {
    throw new InvalidTransactionTransitionError(from, to);
  }
}

/** True if the status has no outgoing transitions (terminal). */
export function isTerminal(status: TransactionStatus): boolean {
  return TRANSACTION_TRANSITIONS[status].length === 0;
}

/** Next statuses reachable from `status`. */
export function nextStatuses(status: TransactionStatus): readonly TransactionStatus[] {
  return TRANSACTION_TRANSITIONS[status];
}
