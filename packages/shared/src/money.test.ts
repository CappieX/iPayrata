import { describe, expect, it } from 'vitest';

import { fromMinorUnits, isSupportedCurrency, minorUnitExponent, toMinorUnits } from './money';

describe('money', () => {
  it('identifies supported currencies', () => {
    expect(isSupportedCurrency('EUR')).toBe(true);
    expect(isSupportedCurrency('JPY')).toBe(false);
    expect(isSupportedCurrency('eur')).toBe(false);
  });

  it('exposes the minor unit exponent', () => {
    expect(minorUnitExponent('EUR')).toBe(2);
  });

  it('converts major units to integer minor units', () => {
    expect(toMinorUnits(10.5, 'EUR')).toBe(1050);
    expect(toMinorUnits(0, 'EUR')).toBe(0);
    expect(toMinorUnits(19.99, 'EUR')).toBe(1999);
  });

  it('rounds to the nearest minor unit', () => {
    expect(toMinorUnits(10.004, 'EUR')).toBe(1000);
    expect(toMinorUnits(10.006, 'EUR')).toBe(1001);
  });

  it('converts minor units back to major units', () => {
    expect(fromMinorUnits(1050, 'EUR')).toBeCloseTo(10.5, 10);
    expect(fromMinorUnits(1999, 'EUR')).toBeCloseTo(19.99, 10);
  });

  it('round-trips without drift', () => {
    for (const major of [0.01, 1, 9.99, 123.45, 999999.99]) {
      expect(fromMinorUnits(toMinorUnits(major, 'EUR'), 'EUR')).toBeCloseTo(major, 10);
    }
  });
});
