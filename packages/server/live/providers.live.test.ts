/**
 * Read-only checks against the real providers. Nothing is signed or sent, and no funds move.
 * Run on demand, since they depend on the network and on third-party limits:
 *   pnpm test:live
 * Flash checks need FLASH_API_KEY in the environment and are skipped without it.
 */
import { CHAIN_KEYS, D, HOME_USDC, KAMINO, LENDING_MARKETS, PACIFICA, STOCK_TOKENS, SOLANA_PROGRAMS } from "@firstlight/core";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgres://localhost:5433/firstlight_dev";
  process.env.REDIS_URL ??= "redis://localhost:6380/14";
});

import { fetchTokens, searchPairs, fetchBoosts } from "../src/market/dexscreener";
import { redis } from "../src/redis";
import { fetchCandles, fetchTape, trendingPools } from "../src/market/geckoterminal";
import { flashAsset, flashProvider, type FlashQuoteRaw } from "../src/providers/flash";
import { jupiterProvider } from "../src/providers/jupiter";
import { lifiProvider } from "../src/providers/lifi";
import type { RouteRequest } from "../src/providers/types";
import { mintInfo, solanaRpc } from "../src/solana";
import { pacificaCandles, pacificaInfo, pacificaPrices } from "../src/perps/pacifica";
import { jupiterLendUsdc, kaminoReserves } from "../src/lending/markets";

const BURN = "0x000000000000000000000000000000000000dEaD";
const SOLANA_BURN = "1nc1nerator11111111111111111111111111111111";
const WETH_BASE = "0x4200000000000000000000000000000000000006";
const WSOL = "So11111111111111111111111111111111111111112";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

const request = (over: Partial<RouteRequest>): RouteRequest => ({
  side: "buy",
  chain: "base",
  address: WETH_BASE,
  decimals: 18,
  usdcIn: "5",
  evmAddress: BURN,
  solanaAddress: SOLANA_BURN,
  priceUsd: "2400",
  notionalUsd: "5",
  ...over,
});

describe("Solana RPC", () => {
  it("is mainnet, and USDC and xStocks are the mints we build on", async () => {
    expect(await solanaRpc<string>("getGenesisHash", [])).toBe(MAINNET_GENESIS);
    const usdc = await mintInfo(HOME_USDC);
    expect(usdc).toMatchObject({ decimals: 6, program: SOLANA_PROGRAMS.token });
    const nvda = await mintInfo(STOCK_TOKENS.find((t) => t.ticker === "NVDA")!.address);
    expect(nvda?.program).toBe(SOLANA_PROGRAMS.token2022);
    expect(nvda?.decimals).toBe(8);
    expect(nvda?.multiplier).toBeGreaterThan(0);
  });
});

describe("DexScreener", () => {
  it("returns snapshots for tokens on the chains we use", async () => {
    const snaps = await fetchTokens("solana", [WSOL]);
    const sol = snaps.get(WSOL) ?? snaps.get(WSOL.toLowerCase());
    expect(Number(sol?.priceUsd)).toBeGreaterThan(1);
    expect(Number(sol?.liquidityUsd)).toBeGreaterThan(1000);
  });

  it("searches", async () => {
    const results = await searchPairs("USDC");
    expect(results.length).toBeGreaterThan(0);
    expect(CHAIN_KEYS).toContain(results[0]!.chain);
  });

  it("lists boosts", async () => {
    expect(Array.isArray(await fetchBoosts())).toBe(true);
  });
});

describe("GeckoTerminal", () => {
  beforeEach(() => redis().flushdb());

  it("lists trending Solana tokens, with candles oldest-first and a trade tape", async () => {
    const list = await trendingPools("solana");
    const token = list.find((t) => D(t.liquidityUsd ?? 0).gt(50_000) && t.pairAddress);
    if (!token) throw new Error("no liquid Solana token to test with");
    expect(Number(token.priceUsd)).toBeGreaterThan(0);
    const candles = await fetchCandles("solana", token.pairAddress!, "15m", 50);
    expect(candles.length).toBeGreaterThan(0);
    for (let i = 1; i < candles.length; i++) expect(candles[i]!.time).toBeGreaterThan(candles[i - 1]!.time);
    const tape = await fetchTape("solana", token.pairAddress!);
    expect(tape.length).toBeGreaterThan(0);
  }, 90_000);
});

describe("Jupiter", () => {
  it("quotes $1 of USDC into SOL with sane amounts", async () => {
    const quote = await jupiterProvider.quote(request({ chain: "solana", address: WSOL, decimals: 9, priceUsd: "150", usdcIn: "1", notionalUsd: "1" }));
    expect(quote.provider).toBe("jupiter");
    expect(Number(quote.expectedOut)).toBeGreaterThan(0);
    // $1 in, so a sane net output lands near $1. A decimals mix-up would miss by orders of magnitude.
    expect(Number(quote.netOutputUsd)).toBeGreaterThan(0.5);
    expect(Number(quote.netOutputUsd)).toBeLessThan(1.5);
  });

  it("quotes an xStock, which is a Token-2022 mint", async () => {
    const nvda = STOCK_TOKENS.find((t) => t.ticker === "NVDA")!;
    const quote = await jupiterProvider.quote(request({ chain: "solana", address: nvda.address, decimals: nvda.decimals, priceUsd: "180", usdcIn: "5", notionalUsd: "5" }));
    expect(Number(quote.expectedOut)).toBeGreaterThan(0);
  });
});

describe("Pacifica", () => {
  it("lists markets with the fields orders are rounded to, and live prices", async () => {
    const [info, prices] = await Promise.all([pacificaInfo(), pacificaPrices()]);
    expect(info.length).toBeGreaterThan(5);
    const btc = info.find((m) => m.symbol === "BTC");
    expect(btc).toBeTruthy();
    expect(Number(btc!.tick_size)).toBeGreaterThan(0);
    expect(Number(btc!.lot_size)).toBeGreaterThan(0);
    expect(btc!.max_leverage).toBeGreaterThanOrEqual(2);
    const price = prices.find((p) => p.symbol === "BTC");
    expect(Number(price?.mark)).toBeGreaterThan(1000);
    // Every stock this app maps to a Pacifica symbol has to exist there.
    for (const t of STOCK_TOKENS.filter((s) => s.pacificaSymbol)) expect(info.map((m) => m.symbol)).toContain(t.pacificaSymbol);
  });

  it("returns candles", async () => {
    const candles = await pacificaCandles("BTC", "1h", Date.now() - 24 * 3_600_000);
    expect(candles.length).toBeGreaterThan(5);
  });

  it("points at the program and API we expect", () => {
    expect(PACIFICA.api).toBe("https://api.pacifica.fi/api/v1");
  });
});

describe("Kamino and Jupiter Lend", () => {
  it("has a USDC reserve in each market we offer, and terms for xStocks collateral", async () => {
    for (const m of LENDING_MARKETS.filter((x) => x.venue !== "jupiter_earn")) {
      const reserves = await kaminoReserves(m.market!);
      expect(reserves.map((r) => r.reserve)).toContain(m.usdcReserve);
    }
    const xstocks = await kaminoReserves(KAMINO.xStocksMarket);
    const listed = new Set(xstocks.map((r) => r.reserve));
    for (const t of STOCK_TOKENS.filter((s) => s.kaminoReserve)) expect(listed.has(t.kaminoReserve!)).toBe(true);
  });

  it("finds Jupiter Lend's USDC vault", async () => {
    const usdc = await jupiterLendUsdc();
    expect(usdc).toBeTruthy();
  });
});

describe("LI.FI", () => {
  it("quotes Solana USDC to Base WETH with sane amounts", async () => {
    const quote = await lifiProvider.quote(request({}));
    expect(Number(quote.expectedOut)).toBeGreaterThan(0);
    expect(Number(quote.netOutputUsd)).toBeGreaterThan(2.5);
    expect(Number(quote.netOutputUsd)).toBeLessThan(5.5);
  });
});

const flashKey = process.env.FLASH_API_KEY;

describe.skipIf(!flashKey)("Flash", () => {
  it("quotes a Base buy paid from Solana USDC, with a Solana order to sign", async () => {
    const quote = await flashProvider.quote(request({}));
    const raw = quote.raw as FlashQuoteRaw;
    expect(Number(quote.netOutputUsd)).toBeGreaterThan(2.5);
    expect(raw.svm?.orderMessage).toBeTruthy();
  });

  it("quotes a sell back to Solana USDC, signed on Base", async () => {
    const quote = await flashProvider.quote(request({ side: "sell", usdcIn: undefined, qtyIn: "0.002", notionalUsd: "5" }));
    const raw = quote.raw as FlashQuoteRaw;
    const typed = JSON.parse(raw.evm!.orderTypedData!);
    expect(typed.primaryType).toBe("FlashOrder");
    expect(typed.domain.name).toBe("DefinitiveFlashAllowance");
  });

  it("looks a token up with its risk flag and decimals", async () => {
    const asset = await flashAsset("base", WETH_BASE);
    expect(asset?.decimals).toBe(18);
    expect(asset?.riskFlagged).toBe(false);
  });
});
