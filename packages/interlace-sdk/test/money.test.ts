import { describe, expect, it } from 'vitest';
import {
  MoneyParseError,
  formatMinorToDecimal,
  moneyFromDecimal,
  moneyToDecimal,
  parseDecimalToMinor,
} from '../src';

describe('money', () => {
  it('parses decimals into bigint minor units', () => {
    expect(parseDecimalToMinor('12.5', 2)).toBe(1250n);
    expect(parseDecimalToMinor('0', 6)).toBe(0n);
    expect(parseDecimalToMinor('-0.01', 2)).toBe(-1n);
    expect(parseDecimalToMinor('1.000000000000000001', 18)).toBe(1_000000000000000001n);
  });

  it('never loses precision silently', () => {
    expect(() => parseDecimalToMinor('0.001', 2)).toThrow(MoneyParseError);
    expect(parseDecimalToMinor('0.100', 2)).toBe(10n); // trailing zeros are fine
    expect(() => parseDecimalToMinor('1e3', 2)).toThrow(MoneyParseError);
    expect(() => parseDecimalToMinor('abc', 2)).toThrow(MoneyParseError);
  });

  it('formats minor units back', () => {
    expect(formatMinorToDecimal(1250n, 2)).toBe('12.5');
    expect(formatMinorToDecimal(5n, 6)).toBe('0.000005');
    expect(formatMinorToDecimal(-1n, 2)).toBe('-0.01');
    expect(formatMinorToDecimal(100n, 0)).toBe('100');
  });

  it('round-trips through Money', () => {
    const m = moneyFromDecimal('USDT', '1234.567891');
    expect(m.amountMinor).toBe(1234567891n);
    expect(moneyToDecimal(m)).toBe('1234.567891');
  });
});
