import { describe, expect, it } from "vitest";
import { borrowTokens, depositTokens, parseKaminoReserve } from "../src/lending/kamino-reserve";

const SF = 1n << 60n;

/** A Reserve account with just the fields the app reads, at klend's offsets. */
function reserveAccount(f: { available: bigint; borrowedSf: bigint; priceSf: bigint; decimals: bigint; rateBsf: bigint; feesSf: bigint; collateralSupply: bigint }): Uint8Array {
  const data = new Uint8Array(8624);
  const view = new DataView(data.buffer);
  const u64 = (at: number, v: bigint) => view.setBigUint64(at, v, true);
  const u128 = (at: number, v: bigint) => {
    u64(at, v & ((1n << 64n) - 1n));
    u64(at + 8, v >> 64n);
  };
  u64(224, f.available);
  u128(232, f.borrowedSf);
  u128(248, f.priceSf);
  u64(272, f.decimals);
  u128(296, f.rateBsf & ((1n << 128n) - 1n));
  u128(312, f.rateBsf >> 128n);
  u128(344, f.feesSf);
  u64(2592, f.collateralSupply);
  return data;
}

// The xStocks USDC reserve as read on 2026-12-15, when a 9 USDC deposit minted 8,467,644 collateral tokens.
const usdc = reserveAccount({
  available: 795_748_102_449n,
  borrowedSf: 5_563_773_909_043n * SF,
  priceSf: (99_980_219n * SF) / 100_000_000n,
  decimals: 6n,
  rateBsf: SF,
  feesSf: 11_239_375n * SF,
  collateralSupply: 5_983_341_928_495n,
});

describe("Kamino reserve values", () => {
  it("values a deposit at the reserve's exchange rate, not the obligation's stale mark", () => {
    const r = parseKaminoReserve(usdc)!;
    expect(r.decimals).toBe(6);
    expect(r.priceUsd).toBeCloseTo(0.9998, 4);
    expect(depositTokens("8467644", r)).toBeCloseTo(9, 5);
  });

  it("adds the interest a borrow has built up since its last refresh", () => {
    const r = parseKaminoReserve(reserveAccount({ available: 1n, borrowedSf: 0n, priceSf: SF, decimals: 6n, rateBsf: (SF * 105n) / 100n, feesSf: 0n, collateralSupply: 1n }))!;
    // 100 USDC borrowed when the rate was 1.00; the reserve's rate is now 1.05.
    expect(borrowTokens(100_000_000n * SF, SF, r)).toBeCloseTo(105, 6);
  });

  it("refuses an account too short to be a reserve", () => {
    expect(parseKaminoReserve(new Uint8Array(100))).toBeNull();
  });
});
