import { describe, expect, it } from 'vitest';

import { InvalidTransactionTransitionError } from './errors';
import { assertTransition, canTransition, isTerminal, nextStatuses } from './state-machine';

describe('transaction state machine', () => {
  it('allows the happy-path lifecycle', () => {
    expect(canTransition('initiated', 'routing')).toBe(true);
    expect(canTransition('routing', 'provider_processing')).toBe(true);
    expect(canTransition('provider_processing', 'authorized')).toBe(true);
    expect(canTransition('authorized', 'captured')).toBe(true);
  });

  it('allows unknown outcomes to be held for reconciliation', () => {
    expect(canTransition('provider_processing', 'pending_reconciliation')).toBe(true);
    expect(canTransition('pending_reconciliation', 'captured')).toBe(true);
    expect(canTransition('pending_reconciliation', 'failed')).toBe(true);
  });

  it('rejects captured being captured again', () => {
    expect(canTransition('captured', 'captured')).toBe(false);
    expect(canTransition('authorized', 'captured')).toBe(true);
    expect(canTransition('captured', 'authorized')).toBe(false);
  });

  it('rejects a failed transaction returning to processing', () => {
    expect(canTransition('failed', 'provider_processing')).toBe(false);
    expect(canTransition('failed', 'routing')).toBe(false);
  });

  it('rejects skipping states', () => {
    expect(canTransition('initiated', 'captured')).toBe(false);
    expect(canTransition('initiated', 'authorized')).toBe(false);
  });

  it('marks terminal states', () => {
    expect(isTerminal('captured')).toBe(true);
    expect(isTerminal('failed')).toBe(true);
    expect(isTerminal('cancelled')).toBe(true);
    expect(isTerminal('provider_processing')).toBe(false);
  });

  it('exposes next statuses', () => {
    expect(nextStatuses('authorized')).toEqual(['captured', 'cancelled', 'pending_reconciliation']);
  });

  it('assertTransition throws on an illegal transition', () => {
    expect(() => assertTransition('captured', 'authorized')).toThrow(
      InvalidTransactionTransitionError,
    );
    expect(() => assertTransition('authorized', 'captured')).not.toThrow();
  });
});
