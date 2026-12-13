import { describe, expect, it } from "vitest";
import {
  BORROW_MARKET_ID,
  LENDING_MARKETS,
  LENDING_MIN_HEALTH,
  STOCK_TOKENS,
  collateralStocks,
  fromKaminoSf,
  isSolanaAddress,
  lendingActionSchema,
  lendingHealthFactor,
  lendingMarketDef,
  lendingMaxBorrow,
  lendingMaxCollateralOut,
} from "../src";

describe("lending math", () => {
  it("reads health as the liquidation limit over the debt", () => {
    // $1,000 of NVDAx at a 65% liquidation LTV can carry $650 of debt before liquidation.
    expect(lendingHealthFactor(650, 400)).toBeCloseTo(1.625);
    expect(lendingHealthFactor(650, 0)).toBeNull();
  });

  it("caps borrowing at Kamino's limit and at the app's health margin, whichever is lower", () => {
    // Borrow limit (max LTV 55%) is $550; the liquidation limit is $650, so health 1.25 allows $520.
    expect(lendingMaxBorrow(550, 650, 0)).toBeCloseTo(650 / LENDING_MIN_HEALTH);
    expect(lendingMaxBorrow(400, 650, 0)).toBeCloseTo(400);
    expect(lendingMaxBorrow(550, 650, 600)).toBe(0);
  });

  it("lets collateral out only as far as keeps the position healthy", () => {
    const totals = { borrowLimitUsd: 550, liquidationLimitUsd: 650, borrowedUsd: 200 };
    // 10 shares at $100: health needs $250 of liquidation limit, so $400 of the $650 is spare, about 6.15 shares.
    const out = lendingMaxCollateralOut(10, 100, 0.55, 0.65, totals);
    expect(out).toBeCloseTo(400 / 65);
    expect(lendingMaxCollateralOut(10, 100, 0.55, 0.65, { ...totals, borrowedUsd: 0 })).toBe(10);
    expect(lendingMaxCollateralOut(10, 100, 0.55, 0.65, { ...totals, borrowedUsd: 1000 })).toBe(0);
  });

  it("decodes Kamino's 60-bit fixed point values", () => {
    expect(fromKaminoSf((5n << 60n) + (1n << 59n))).toBeCloseTo(5.5);
    expect(fromKaminoSf("0")).toBe(0);
    // A real deposit's market value: 22950470848596959343611 / 2^60 is about $19,906.
    expect(fromKaminoSf("22950470848596959343611")).toBeCloseTo(19906.3, 0);
  });
});

describe("lending catalogue", () => {
  it("lists only Solana venues with valid addresses", () => {
    expect(LENDING_MARKETS.map((m) => m.venue).sort()).toEqual(["jupiter_earn", "kamino_borrow", "kamino_earn", "kamino_earn"]);
    for (const m of LENDING_MARKETS) {
      expect(isSolanaAddress(m.usdcReserve)).toBe(true);
      if (m.market) expect(isSolanaAddress(m.market)).toBe(true);
    }
    expect(lendingMarketDef(BORROW_MARKET_ID)?.venue).toBe("kamino_borrow");
  });

  it("offers every xStock with a Kamino reserve as collateral", () => {
    const stocks = collateralStocks();
    expect(stocks.length).toBeGreaterThan(5);
    expect(stocks.every((s) => s.kaminoReserve && isSolanaAddress(s.kaminoReserve) && isSolanaAddress(s.address))).toBe(true);
    expect(new Set(STOCK_TOKENS.map((s) => s.address)).size).toBe(STOCK_TOKENS.length);
  });

  it("needs an amount or max, and a stock for collateral moves", () => {
    expect(lendingActionSchema.safeParse({ marketId: "jupiter-usdc", action: "supply", amount: "10" }).success).toBe(true);
    expect(lendingActionSchema.safeParse({ marketId: "jupiter-usdc", action: "withdraw", max: true }).success).toBe(true);
    expect(lendingActionSchema.safeParse({ marketId: "jupiter-usdc", action: "supply" }).success).toBe(false);
    expect(lendingActionSchema.safeParse({ marketId: BORROW_MARKET_ID, action: "supply_collateral", amount: "1" }).success).toBe(false);
    expect(lendingActionSchema.safeParse({ marketId: BORROW_MARKET_ID, action: "supply_collateral", amount: "1", asset: "NVDA" }).success).toBe(true);
  });
});
