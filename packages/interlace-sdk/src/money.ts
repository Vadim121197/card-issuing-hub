import { z } from 'zod';

/**
 * Money handling rule for the whole repo: amounts are ALWAYS bigint minor units
 * internally. Interlace sends decimal strings on the wire; this module is the only
 * place that converts between the two.
 *
 * NOTE: decimals for crypto assets are the hub's storage precision (not an Interlace
 * contract). USDT/USDC/WUSD are stored with 6 decimals, which is their on-chain precision
 * on most chains.
 */
export const CURRENCY_DECIMALS = {
  USD: 2,
  USDT: 6,
  USDC: 6,
  WUSD: 6,
  BTC: 8,
  ETH: 18,
} as const;

export type CurrencyCode = keyof typeof CURRENCY_DECIMALS;

export const currencyCodeSchema = z.enum(['USD', 'USDT', 'USDC', 'WUSD', 'BTC', 'ETH']);

export interface Money {
  readonly amountMinor: bigint;
  readonly currency: CurrencyCode;
}

export class MoneyParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyParseError';
  }
}

const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

/** "12.5" with 2 decimals -> 1250n. Refuses to silently round (throws on lost precision). */
export function parseDecimalToMinor(value: string, decimals: number): bigint {
  const match = DECIMAL_RE.exec(value.trim());
  if (!match) throw new MoneyParseError(`Invalid decimal amount: "${value}"`);
  const [, sign, int = '0', frac = ''] = match;
  const extra = frac.slice(decimals);
  if (/[^0]/.test(extra)) {
    throw new MoneyParseError(`Amount "${value}" has more than ${decimals} fractional digits`);
  }
  const minor = BigInt(int + frac.slice(0, decimals).padEnd(decimals, '0'));
  return sign ? -minor : minor;
}

/** 1250n with 2 decimals -> "12.5" (trailing zeros trimmed). */
export function formatMinorToDecimal(minor: bigint, decimals: number): string {
  const negative = minor < 0n;
  const digits = (negative ? -minor : minor).toString().padStart(decimals + 1, '0');
  const int = digits.slice(0, digits.length - decimals);
  const frac = digits.slice(digits.length - decimals).replace(/0+$/, '');
  return `${negative ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
}

export function moneyFromDecimal(currency: CurrencyCode, value: string): Money {
  return { currency, amountMinor: parseDecimalToMinor(value, CURRENCY_DECIMALS[currency]) };
}

export function moneyToDecimal(money: Money): string {
  return formatMinorToDecimal(money.amountMinor, CURRENCY_DECIMALS[money.currency]);
}
