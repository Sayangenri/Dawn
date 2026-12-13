import { PACIFICA, pacificaAssetClass, type PerpAssetClass, type PerpMarketView } from "@firstlight/core";
import { env } from "../env";
import { logger } from "../logger";
import { cachedJson, redis } from "../redis";
import { pacificaCandles, pacificaInfo, pacificaPrices, type PacificaPrice } from "./pacifica";

/**
 * Pacifica's markets and prices. One call returns every market's mark price, so a worker refreshes them all at once
 * and requests read from redis.
 */

const PRICES_KEY = "perps:prices";
const PRICE_TTL_SECONDS = 60;

/** Tokenized-stock season, so stocks lead, then the crypto, metals and FX people expect. */
const FEATURED_EQUITIES = ["NVDA", "TSLA", "GOOGL", "META", "MSTR", "HOOD", "PLTR", "CRCL", "SP500", "QQQ"];
const FEATURED_CRYPTO = 12;

type CatalogMarket = Omit<PerpMarketView, "priceUsd" | "openInterest" | "fundingRate">;

/** Pacifica's own fee plus the app's builder fee, as a percent per side. */
function feePct(): number {
  const builder = env().PACIFICA_BUILDER_CODE ? Number(env().PACIFICA_BUILDER_FEE_RATE) : 0;
  return (PACIFICA.takerFee + builder) * 100;
}

async function loadCatalog(): Promise<CatalogMarket[]> {
  const info = await pacificaInfo();
  return info
    .filter((m) => (m.instrument_type ?? "perpetual") === "perpetual" && m.max_leverage > 0)
    .map((m) => ({
      symbol: m.symbol,
      base: m.base_asset ?? m.symbol,
      assetClass: pacificaAssetClass(m.symbol),
      minLeverage: 1,
      maxLeverage: m.max_leverage,
      minPositionUsd: Number(m.min_order_size) || 10,
      lotSize: m.lot_size,
      tickSize: m.tick_size,
      isolatedOnly: m.isolated_only,
      // Pacifica trades every market around the clock, stocks included (funding keeps accruing when Wall Street is shut).
      isOpen: true,
      openFeePct: feePct(),
      closeFeePct: feePct(),
    }));
}

async function catalog(): Promise<CatalogMarket[]> {
  return cachedJson("perps:catalog:v2", 300, loadCatalog);
}

async function loadPrices(): Promise<Record<string, PacificaPrice>> {
  const rows = await pacificaPrices();
  return Object.fromEntries(rows.filter((r) => Number(r.mark) > 0).map((r) => [r.symbol, r]));
}

/** Every market's price row. Read from redis when the worker has it, fetched otherwise. */
async function prices(): Promise<Record<string, PacificaPrice>> {
  const cached = await redis().get(PRICES_KEY);
  if (cached) return JSON.parse(cached) as Record<string, PacificaPrice>;
  try {
    const fresh = await loadPrices();
    await redis().set(PRICES_KEY, JSON.stringify(fresh), "EX", PRICE_TTL_SECONDS);
    return fresh;
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : err }, "pacifica prices unavailable");
    return {};
  }
}

function toView(m: CatalogMarket, p: PacificaPrice | undefined): PerpMarketView {
  const mark = p ? Number(p.mark) : null;
  // Pacifica quotes open interest in USD for the whole market, not per side.
  const oi = p ? Number(p.open_interest) || 0 : 0;
  const funding = p ? Number(p.funding) : NaN;
  return {
    ...m,
    priceUsd: mark && mark > 0 ? mark : null,
    openInterest: { longUsd: oi / 2, shortUsd: oi / 2, maxUsd: null },
    // Hourly, as a percent. Positive funding means longs pay shorts.
    fundingRate: Number.isFinite(funding) ? { long: funding * 100, short: -funding * 100 } : null,
  };
}

export async function perpPrice(symbol: string): Promise<number | null> {
  const p = (await prices())[symbol];
  const mark = p ? Number(p.mark) : 0;
  return mark > 0 ? mark : null;
}

/** Symbols are case-sensitive on Pacifica (kPEPE), so an exact match wins; otherwise a case-insensitive one. */
export async function perpMarket(symbol: string): Promise<PerpMarketView | null> {
  const all = await catalog();
  const m = all.find((x) => x.symbol === symbol) ?? all.find((x) => x.symbol.toUpperCase() === symbol.toUpperCase());
  if (!m) return null;
  return toView(m, (await prices())[m.symbol]);
}

function featured(markets: CatalogMarket[], px: Record<string, PacificaPrice>): CatalogMarket[] {
  const oi = (m: CatalogMarket) => Number(px[m.symbol]?.open_interest ?? 0);
  const equities = FEATURED_EQUITIES.map((s) => markets.find((m) => m.symbol === s)).filter((m): m is CatalogMarket => !!m);
  const crypto = markets.filter((m) => m.assetClass === "crypto").sort((a, b) => oi(b) - oi(a)).slice(0, FEATURED_CRYPTO);
  const others = markets.filter((m) => !["crypto", "equity", "index"].includes(m.assetClass));
  const seen = new Set<string>();
  return [...equities, ...crypto, ...others].filter((m) => (seen.has(m.symbol) ? false : (seen.add(m.symbol), true)));
}

/** The markets shown first: stocks, then crypto, metals, FX and commodities. Others come from search or a filter. */
export async function perpMarkets(opts: { assetClass?: PerpAssetClass; query?: string } = {}): Promise<PerpMarketView[]> {
  const [markets, px] = await Promise.all([catalog(), prices()]);
  const q = opts.query?.trim().toLowerCase();
  let chosen = q
    ? markets.filter((m) => m.symbol.toLowerCase().includes(q) || m.base.toLowerCase().includes(q)).slice(0, 40)
    : opts.assetClass
      ? markets
      : featured(markets, px);
  if (opts.assetClass) chosen = chosen.filter((m) => m.assetClass === opts.assetClass);
  return chosen.map((m) => toView(m, px[m.symbol]));
}

/** Worker: one call refreshes every market's price. Markets with positions are included by construction. */
export async function refreshPerpPrices(): Promise<number> {
  const fresh = await loadPrices();
  await redis().set(PRICES_KEY, JSON.stringify(fresh), "EX", PRICE_TTL_SECONDS);
  return Object.keys(fresh).length;
}

export interface PerpCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

const INTERVALS: Record<string, { interval: string; seconds: number }> = {
  "1m": { interval: "1m", seconds: 60 },
  "5m": { interval: "5m", seconds: 300 },
  "15m": { interval: "15m", seconds: 900 },
  "1h": { interval: "1h", seconds: 3600 },
  "4h": { interval: "4h", seconds: 14_400 },
  "1d": { interval: "1d", seconds: 86_400 },
};

export async function perpCandles(symbol: string, timeframe: string): Promise<PerpCandle[]> {
  if (!(await catalog()).some((m) => m.symbol === symbol)) return [];
  const tf = INTERVALS[timeframe] ?? INTERVALS["15m"]!;
  return cachedJson(`perps:candles:${symbol}:${timeframe}`, Math.min(tf.seconds, 60), async () => {
    const start = Date.now() - tf.seconds * 300 * 1000;
    const raw = await pacificaCandles(symbol, tf.interval, start);
    return raw
      .map((c) => ({ time: Math.floor(c.t / 1000), open: Number(c.o), high: Number(c.h), low: Number(c.l), close: Number(c.c) }))
      .filter((c) => c.open > 0 && c.close > 0);
  });
}
