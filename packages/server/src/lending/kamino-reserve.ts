import { getAccounts } from "../solana";

/**
 * What it takes to value a Kamino position from a reserve account. An obligation's own marks (marketValueSf) are
 * only as fresh as its last refresh, and a first deposit or borrow refreshes before it lands, so they read 0 until
 * the next transaction. Deposits are held as collateral tokens and debts as scaled amounts, so both are converted
 * here at the reserve's current rates, as Kamino does.
 */
export interface KaminoReserveState {
  decimals: number;
  /** The reserve's oracle price per whole token, as of its last refresh. */
  priceUsd: number;
  /** Collateral tokens minted per base unit of the liquidity token. */
  collateralPerUnit: number;
  /** The reserve's cumulative borrow rate, scaled by 2^60. */
  cumulativeBorrowRateBsf: bigint;
}

const SF = 2 ** 60;

/**
 * Byte offsets in klend's Reserve account, after the 8-byte discriminator. Checked on 2026-12-15 against the
 * xStocks USDC reserve: market, USDC mint and collateral mint all match, and a 9 USDC deposit's 8,467,644
 * collateral tokens convert back to 8.999999 USDC.
 */
const OFFSET = {
  availableAmount: 224,
  borrowedAmountSf: 232,
  marketPriceSf: 248,
  mintDecimals: 272,
  cumulativeBorrowRateBsf: 296,
  protocolFeesSf: 344,
  referrerFeesSf: 360,
  pendingReferrerFeesSf: 376,
  collateralMintTotalSupply: 2592,
} as const;
const MIN_LENGTH = OFFSET.collateralMintTotalSupply + 8;

function u64(data: Uint8Array, at: number): bigint {
  return new DataView(data.buffer, data.byteOffset + at, 8).getBigUint64(0, true);
}
function u128(data: Uint8Array, at: number): bigint {
  return u64(data, at) | (u64(data, at + 8) << 64n);
}
function u256(data: Uint8Array, at: number): bigint {
  return u128(data, at) | (u128(data, at + 16) << 128n);
}
const sf = (v: bigint) => Number(v >> 60n) + Number(v & ((1n << 60n) - 1n)) / SF;

export function parseKaminoReserve(data: Uint8Array): KaminoReserveState | null {
  if (data.length < MIN_LENGTH) return null;
  const available = Number(u64(data, OFFSET.availableAmount));
  const borrowed = sf(u128(data, OFFSET.borrowedAmountSf));
  const fees = sf(u128(data, OFFSET.protocolFeesSf)) + sf(u128(data, OFFSET.referrerFeesSf)) + sf(u128(data, OFFSET.pendingReferrerFeesSf));
  const totalLiquidity = available + borrowed - fees;
  const collateralSupply = Number(u64(data, OFFSET.collateralMintTotalSupply));
  return {
    decimals: Number(u64(data, OFFSET.mintDecimals)),
    priceUsd: sf(u128(data, OFFSET.marketPriceSf)),
    // An empty reserve mints one for one.
    collateralPerUnit: totalLiquidity > 0 && collateralSupply > 0 ? collateralSupply / totalLiquidity : 1,
    cumulativeBorrowRateBsf: u256(data, OFFSET.cumulativeBorrowRateBsf),
  };
}

/** The current state of each reserve, read from chain in one call. Missing or unreadable reserves are left out. */
export async function kaminoReserveStates(reserves: string[]): Promise<Map<string, KaminoReserveState>> {
  const unique = [...new Set(reserves)];
  const accounts = await getAccounts(unique);
  const out = new Map<string, KaminoReserveState>();
  unique.forEach((r, k) => {
    const parsed = accounts[k] ? parseKaminoReserve(accounts[k]!.data) : null;
    if (parsed) out.set(r, parsed);
  });
  return out;
}

/** Whole tokens behind a deposit of `collateralRaw` collateral tokens. */
export function depositTokens(collateralRaw: string | bigint, r: KaminoReserveState): number {
  return Number(collateralRaw) / r.collateralPerUnit / 10 ** r.decimals;
}

/** Whole tokens owed on a borrow, with interest since the obligation last caught up to the reserve's rate. */
export function borrowTokens(borrowedAmountSf: string | bigint, obligationRateBsf: bigint, r: KaminoReserveState): number {
  const base = sf(BigInt(borrowedAmountSf));
  const growth = obligationRateBsf > 0n ? Number((r.cumulativeBorrowRateBsf * 1_000_000_000_000n) / obligationRateBsf) / 1e12 : 1;
  return (base * growth) / 10 ** r.decimals;
}
