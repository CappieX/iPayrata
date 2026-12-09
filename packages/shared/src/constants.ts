/**
 * Currency and platform-wide constants.
 *
 * All monetary values in Payrata are integer minor units (e.g. euro cents).
 * Floating point numbers are never used for financial calculations.
 */

export const SUPPORTED_CURRENCIES = [
  'EUR',
  'USD',
  'GBP',
  'CHF',
  'SEK',
  'NOK',
  'DKK',
  'PLN',
] as const;

export type Currency = (typeof SUPPORTED_CURRENCIES)[number];

/** ISO 4217 minor-unit exponent: 2 means 1 unit = 100 minor units (cents). */
export const CURRENCY_EXPONENTS: Record<Currency, number> = {
  EUR: 2,
  USD: 2,
  GBP: 2,
  CHF: 2,
  SEK: 2,
  NOK: 2,
  DKK: 2,
  PLN: 2,
};

/** Default per-attempt provider HTTP timeout. */
export const DEFAULT_PROVIDER_TIMEOUT_MS = 15_000;

/** Maximum number of sequential provider attempts (waterfall) per transaction. */
export const MAX_ATTEMPTS_PER_TRANSACTION = 3;
