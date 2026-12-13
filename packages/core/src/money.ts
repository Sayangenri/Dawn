import Decimal from "decimal.js";

Decimal.set({ precision: 60, rounding: Decimal.ROUND_DOWN, toExpNeg: -40, toExpPos: 60 });

export { Decimal };
export type Numeric = Decimal.Value;

export const USDC_DECIMALS = 6;
export const SOL_DECIMALS = 9;

/**
 * Solana USDC never pays gas: the app's fee payer covers swaps, and a small SOL top-up covers the rest. So a
 * 'Max' buy spends the whole USDC balance. The parameter stays for venues that do need a cushion.
 */
export const HOME_GAS_RESERVE_USDC6 = 0n;

/**
 * Native SOL held as a position keeps this much back when sold, so the wallet can still pay rent and fees
 * for the app-built transactions (lending, perps deposits) that the fee payer doesn't cover. 0.003 SOL.
 */
export const SOL_SELL_RESERVE_LAMPORTS = 3_000_000n;

export function D(value: Numeric | null | undefined): Decimal {
  return new Decimal(value ?? 0);
}

export function toBaseUnits(amount: Numeric, decimals: number): bigint {
  const scaled = D(amount).mul(D(10).pow(decimals)).toDecimalPlaces(0, Decimal.ROUND_DOWN);
  return BigInt(scaled.toFixed(0));
}

export function fromBaseUnits(amount: bigint | string, decimals: number): string {
  return D(amount.toString()).div(D(10).pow(decimals)).toFixed();
}

/** What the 'Max' preset spends: the balance minus any reserve, never negative. */
export function maxSpendableUsdc6(balanceUsdc6: bigint, reserve: bigint = HOME_GAS_RESERVE_USDC6): bigint {
  return balanceUsdc6 > reserve ? balanceUsdc6 - reserve : 0n;
}

/** Keeps what someone types in an amount field to a plain decimal. Some keyboards only offer a comma. */
export function cleanAmountInput(raw: string, maxDecimals: number): string {
  const [whole = "", ...rest] = raw.replace(/,/g, ".").replace(/[^\d.]/g, "").split(".");
  const digits = whole.slice(0, 12);
  return rest.length ? `${digits}.${rest.join("").slice(0, maxDecimals)}` : digits;
}

/** The amount typed, or null while it's empty, unfinished or zero. */
export function parseAmountInput(text: string): Decimal | null {
  if (!/^(\d+\.?\d*|\.\d+)$/.test(text)) return null;
  const value = new Decimal(text);
  return value.gt(0) ? value : null;
}

/** Native SOL that can be sold from a balance in lamports: everything above the reserve, never negative. */
export function sellableLamports(balanceLamports: bigint, reserve: bigint = SOL_SELL_RESERVE_LAMPORTS): bigint {
  return balanceLamports > reserve ? balanceLamports - reserve : 0n;
}

export function isPositiveDecimal(value: string): boolean {
  try {
    const d = new Decimal(value);
    return d.isFinite() && d.gt(0);
  } catch {
    return false;
  }
}
