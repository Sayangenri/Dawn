import { describe, expect, it } from "vitest";
import { PERP_MARGIN_CUSHION, pacificaAssetClass, perpLiquidationPrice, perpMaxCollateral, perpOpenSchema, perpOrderProblem, perpPnlUsd, roundToLot, roundToTick } from "../src/perps";
import { PERP_ICONS } from "../src/perp-icons";

const market = { symbol: "BTC", minLeverage: 1, maxLeverage: 50, minPositionUsd: 100, isOpen: true };

describe("perps", () => {
  it("prices profit and loss by side and leverage", () => {
    expect(perpPnlUsd({ side: "long", collateralUsd: 100, leverage: 10, entryPrice: 100 }, 110)).toBeCloseTo(100);
    expect(perpPnlUsd({ side: "short", collateralUsd: 100, leverage: 10, entryPrice: 100 }, 110)).toBeCloseTo(-100);
    expect(perpPnlUsd({ side: "short", collateralUsd: 50, leverage: 2, entryPrice: 200 }, 180)).toBeCloseTo(10);
  });

  it("puts liquidation on the losing side, closer with more leverage", () => {
    expect(perpLiquidationPrice({ side: "long", leverage: 10, entryPrice: 100 })).toBeCloseTo(91);
    expect(perpLiquidationPrice({ side: "short", leverage: 10, entryPrice: 100 })).toBeCloseTo(109);
    expect(perpLiquidationPrice({ side: "long", leverage: 2, entryPrice: 100 })).toBeCloseTo(55);
  });

  it("refuses orders the venue would refuse", () => {
    expect(perpOrderProblem(market, { collateralUsd: 20, leverage: 5, side: "long" }, 100)).toBeNull();
    expect(perpOrderProblem(market, { collateralUsd: 10, leverage: 5, side: "long" }, 100)).toMatch(/smallest position/);
    expect(perpOrderProblem(market, { collateralUsd: 10, leverage: 60, side: "long" }, 100)).toMatch(/between 1x and 50x/);
    expect(perpOrderProblem({ ...market, isOpen: false }, { collateralUsd: 50, leverage: 5, side: "long" }, 100)).toMatch(/closed/);
  });

  it("checks take-profit and stop-loss sit on the right sides", () => {
    expect(perpOrderProblem(market, { collateralUsd: 50, leverage: 5, side: "long", takeProfit: 90 }, 100)).toMatch(/Take-profit/);
    expect(perpOrderProblem(market, { collateralUsd: 50, leverage: 5, side: "long", stopLoss: 110 }, 100)).toMatch(/Stop-loss/);
    expect(perpOrderProblem(market, { collateralUsd: 50, leverage: 5, side: "short", takeProfit: 90, stopLoss: 110 }, 100)).toBeNull();
  });

  it("rounds sizes down to the lot and never up", () => {
    expect(roundToLot(0.123456, "0.001")).toBe("0.123");
    expect(roundToLot("0.3", "0.1")).toBe("0.3");
    expect(roundToLot(0.0009, "0.001")).toBe("0");
    expect(roundToLot(1234.9, "1")).toBe("1234");
  });

  it("rounds prices to the tick in the asked direction", () => {
    expect(roundToTick(100.127, "0.01", "down")).toBe("100.12");
    expect(roundToTick(100.121, "0.01", "up")).toBe("100.13");
    expect(roundToTick(48805.6, "1")).toBe("48806");
  });

  it("sorts Pacifica symbols into asset classes", () => {
    expect(pacificaAssetClass("NVDA")).toBe("equity");
    expect(pacificaAssetClass("XAU")).toBe("metal");
    expect(pacificaAssetClass("EURUSD")).toBe("fx");
    expect(pacificaAssetClass("SP500")).toBe("index");
    expect(pacificaAssetClass("kPEPE")).toBe("crypto");
  });

  it("takes whole-number leverage and a plain symbol only", () => {
    expect(perpOpenSchema.safeParse({ symbol: "BTC", side: "long", collateralUsd: 20, leverage: 5 }).success).toBe(true);
    expect(perpOpenSchema.safeParse({ symbol: "BTC", side: "long", collateralUsd: 20, leverage: 2.5 }).success).toBe(false);
    expect(perpOpenSchema.safeParse({ symbol: "../x", side: "long", collateralUsd: 20, leverage: 5 }).success).toBe(false);
  });
});

describe("perp logos", () => {
  it("has a logo for every market the app has seen, from a host the app trusts", () => {
    expect(Object.keys(PERP_ICONS).length).toBeGreaterThanOrEqual(80);
    for (const [symbol, url] of Object.entries(PERP_ICONS)) expect(url, symbol).toMatch(/^(https:\/\/|\/brand\/assets\/)/);
  });

  it("files pre-IPO and memory-chip markets under stocks", () => {
    expect(pacificaAssetClass("ANT")).toBe("equity");
    expect(pacificaAssetClass("DRAM")).toBe("equity");
  });
});

describe("perps Max collateral", () => {
  const base = { leverage: 10, openFeePct: 0.04, minDepositUsd: 10 };
  it("leaves room for the opening fee and cushion, so the server's margin check passes", () => {
    const max = perpMaxCollateral({ ...base, walletUsd: 10.6, inPerpsUsd: 0 });
    const need = max + (max * base.leverage * base.openFeePct) / 100 + max * PERP_MARGIN_CUSHION;
    expect(need).toBeLessThanOrEqual(10.6);
    expect(max).toBeGreaterThan(10.4);
  });
  it("counts the perps account too", () => {
    expect(perpMaxCollateral({ ...base, walletUsd: 20, inPerpsUsd: 5 })).toBeGreaterThan(perpMaxCollateral({ ...base, walletUsd: 20, inPerpsUsd: 0 }));
  });
  it("leaves the wallet out when it's below the smallest deposit", () => {
    expect(perpMaxCollateral({ ...base, walletUsd: 8, inPerpsUsd: 5 })).toBe(perpMaxCollateral({ ...base, walletUsd: 0, inPerpsUsd: 5 }));
    expect(perpMaxCollateral({ ...base, walletUsd: 8, inPerpsUsd: 0 })).toBe(0);
  });
});
