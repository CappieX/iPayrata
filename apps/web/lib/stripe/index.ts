/**
 * Stripe Connect (Track 1).
 *
 *   * client.ts        — lazily-constructed SDK client + test/live mode detection
 *   * connect.ts       — connected accounts: create, onboard, read capability state
 *   * direct-charge.ts — Direct Charges with `application_fee_amount`
 */
export * from './client';
export * from './connect';
export * from './direct-charge';
