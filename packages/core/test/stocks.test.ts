import { describe, expect, it } from "vitest";
import { STOCK_TOKENS, effectiveMultiplier, evaluateGuardrails, sharePriceFromRawPrice, stockMarketStatus, stockPriceGap, stockToken } from "../src";

describe("stock market hours", () => {
  it("is open 9:30 to 16:00 New York time on weekdays", () => {
    // Friday 27 Nov 2026 is winter time (UTC-5): 9:30 is 14:30 UTC and 16:00 is 21:00 UTC.
    expect(stockMarketStatus(new Date("2026-11-27T14:29:00Z")).open).toBe(false);
    const open = stockMarketStatus(new Date("2026-11-27T15:00:00Z"));
    expect(open.open).toBe(true);
    expect(open.nextChange).toBe("2026-11-27T21:00:00.000Z");
    expect(stockMarketStatus(new Date("2026-11-27T21:00:00Z")).open).toBe(false);
  });

  it("is closed over the weekend and reopens Monday morning", () => {
    const sat = stockMarketStatus(new Date("2026-11-28T15:00:00Z"));
    expect(sat.open).toBe(false);
    expect(sat.nextChange).toBe("2026-11-30T14:30:00.000Z");
    const fridayNight = stockMarketStatus(new Date("2026-11-27T23:00:00Z"));
    expect(fridayNight.nextChange).toBe("2026-11-30T14:30:00.000Z");
  });

  it("opens later the same day when it's before 9:30", () => {
    expect(stockMarketStatus(new Date("2026-11-30T12:00:00Z")).nextChange).toBe("2026-11-30T14:30:00.000Z");
  });

  it("follows summer time", () => {
    // Thursday 2 July 2026, New York is UTC-4, so 16:00 is 20:00 UTC.
    expect(stockMarketStatus(new Date("2026-07-02T19:59:00Z")).open).toBe(true);
    expect(stockMarketStatus(new Date("2026-07-02T20:01:00Z")).open).toBe(false);
  });

  it("uses the new offset when the clocks change before it reopens", () => {
    // Summer time starts on Sunday 14 March 2027, so Monday's 9:30 open is 13:30 UTC.
    expect(stockMarketStatus(new Date("2027-03-13T12:00:00Z")).nextChange).toBe("2027-03-15T13:30:00.000Z");
  });
});

describe("xStocks multiplier", () => {
  it("switches to the scheduled multiplier once its time has come", () => {
    const cfg = { multiplier: "1.0017", newMultiplier: "1.0028", newMultiplierEffectiveTimestamp: 1000 };
    expect(effectiveMultiplier(cfg, 999)).toBeCloseTo(1.0017);
    expect(effectiveMultiplier(cfg, 1000)).toBeCloseTo(1.0028);
  });

  it("falls back to 1 on nonsense, so prices are never divided by zero", () => {
    expect(effectiveMultiplier({ multiplier: "0" })).toBe(1);
    expect(effectiveMultiplier({ multiplier: "abc" })).toBe(1);
  });

  it("turns a per-raw-unit price into a per-share price", () => {
    expect(Number(sharePriceFromRawPrice("100.5", 1.005))).toBeCloseTo(100);
  });

  it("finds stocks by mint exactly and by ticker in any case", () => {
    expect(stockToken("nvda")?.symbol).toBe("NVDAx");
    expect(stockToken("Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh")?.ticker).toBe("NVDA");
    expect(stockToken("xsc9qvgr1efvdfglrvsmkzv3qi45ltbjeukspmx9qeh")).toBeUndefined();
  });
});

describe("share price check", () => {
  const base = { side: "buy" as const, notionalUsd: "100", priceImpact: 0.001, poolLiquidityUsd: "1000000", riskFlagged: false, denylisted: false };

  it("measures the gap as worse for the trader", () => {
    expect(stockPriceGap("buy", "103", "100")).toBeCloseTo(0.03);
    expect(stockPriceGap("sell", "97", "100")).toBeCloseTo(0.03);
    expect(stockPriceGap("buy", "99", "100")).toBeCloseTo(-0.01);
  });

  it("refuses a buy far above the share price and lets a sale go with a confirm", () => {
    const buy = evaluateGuardrails({ ...base, stock: { sharePriceUsd: "100", tradePriceUsd: "104", marketOpen: true } });
    expect(buy.blocked.map((b) => b.code)).toContain("stock_price_gap");
    const sell = evaluateGuardrails({ ...base, side: "sell", stock: { sharePriceUsd: "100", tradePriceUsd: "96", marketOpen: true } });
    expect(sell.blocked).toHaveLength(0);
    expect(sell.confirm.map((b) => b.code)).toContain("stock_price_gap");
  });

  it("only warns about a big gap while the market is closed or the share price is stale", () => {
    const closed = evaluateGuardrails({ ...base, stock: { sharePriceUsd: "100", tradePriceUsd: "105", marketOpen: false } });
    expect(closed.blocked).toHaveLength(0);
    expect(closed.warnings.map((w) => w.code)).toEqual(["stock_price_gap_warn", "stock_market_closed"]);
    const stale = evaluateGuardrails({ ...base, stock: { sharePriceUsd: "100", tradePriceUsd: "105", marketOpen: true, oracleFresh: false } });
    expect(stale.blocked).toHaveLength(0);
  });

  it("warns on a small gap and when the market is closed", () => {
    const r = evaluateGuardrails({ ...base, stock: { sharePriceUsd: "100", tradePriceUsd: "101.5", marketOpen: false } });
    expect(r.blocked).toHaveLength(0);
    expect(r.warnings.map((w) => w.code)).toEqual(["stock_price_gap_warn", "stock_market_closed"]);
  });

  it("passes a buy at the share price with nothing to say", () => {
    const r = evaluateGuardrails({ ...base, stock: { sharePriceUsd: "155.73", tradePriceUsd: "155.65", marketOpen: true } });
    expect([...r.blocked, ...r.confirm, ...r.warnings]).toHaveLength(0);
  });
});

describe("stock list", () => {
  it("lists each ticker and mint once, every one with a logo and sane decimals", () => {
    const tickers = new Set(STOCK_TOKENS.map((t) => t.ticker));
    const mints = new Set(STOCK_TOKENS.map((t) => t.address));
    expect(tickers.size).toBe(STOCK_TOKENS.length);
    expect(mints.size).toBe(STOCK_TOKENS.length);
    for (const t of STOCK_TOKENS) {
      expect(t.imageUrl, t.ticker).toMatch(/^https:\/\//);
      expect(t.address, t.ticker).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
      expect([6, 8], t.ticker).toContain(t.decimals);
      // Only xStocks can be posted on Kamino, and only stocks with a share price can use Pacifica's oracle for it.
      if (t.kaminoReserve) expect(t.issuer, t.ticker).toBe("xstocks");
      if (t.pacificaSymbol) expect(t.pythFeedId, t.ticker).not.toBeNull();
    }
  });

  it("keeps the stocks Kamino lends against", () => {
    for (const ticker of ["NVDA", "TSLA", "AAPL", "GOOGL", "META", "MSTR", "HOOD", "CRCL", "SPY", "QQQ"]) {
      expect(stockToken(ticker)?.kaminoReserve, ticker).toBeTruthy();
    }
  });

  it("finds Backpack stocks by ticker and class shares with their dot", () => {
    expect(stockToken("amd")?.issuer).toBe("backpack");
    expect(stockToken("BRK.B")?.symbol).toBe("BRK.Bx");
  });
});
