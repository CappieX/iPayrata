import { CURRENCY_EXPONENTS, SUPPORTED_CURRENCIES, type Currency } from './constants';

/** Type guard for a supported ISO 4217 currency code. */
export function isSupportedCurrency(value: string): value is Currency {
  return (SUPPORTED_CURRENCIES as readonly string[]).includes(value);
}

/** Throws unless `value` is a supported currency code. */
export function assertSupportedCurrency(value: string): asserts value is Currency {
  if (!isSupportedCurrency(value)) {
    throw new RangeError(`Unsupported currency: ${value}`);
  }
}

/** Number of minor units per major unit for the currency. */
export function minorUnitExponent(currency: Currency): number {
  return CURRENCY_EXPONENTS[currency];
}

/**
 * Convert a major-unit amount (e.g. 10.50) to integer minor units (e.g. 1050).
 * Rounds to the nearest minor unit to absorb floating-point representation error.
 */
export function toMinorUnits(amountMajor: number, currency: Currency): number {
  const factor = 10 ** minorUnitExponent(currency);
  return Math.round(amountMajor * factor);
}

/** Convert integer minor units (e.g. 1050) back to a major-unit amount (e.g. 10.5). */
export function fromMinorUnits(amountMinor: number, currency: Currency): number {
  const factor = 10 ** minorUnitExponent(currency);
  return amountMinor / factor;
}
