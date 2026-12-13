import {
  D,
  HOME_CHAIN,
  PACIFICA,
  STOCK_ORACLE_MAX_AGE_MS,
  STOCK_TOKENS,
  sharePriceFromRawPrice,
  stockMarketStatus,
  stockToken,
  type StockMarketStatus,
  type StockToken,
  type StockView,
  type StocksView,
} from "@firstlight/core";
import { env } from "./env";
import { fetchJson } from "./http";
import { logger } from "./logger";
import { getSnapshot } from "./market/service";
import { cachedJson } from "./redis";
import { mintInfo } from "./solana";

/**
 * Tokenized stocks on Solana are xStocks: Token-2022 mints whose ScaledUiAmount multiplier grows as dividends
 * are reinvested, so one raw token unit is worth `multiplier` shares. The app counts raw units everywhere (that's
 * what swaps move), and converts to per-share prices only to compare against the share price and to show it.
 *
 * Share prices come from Pyth when the deployment has a Pyth key, otherwise from Pacifica's oracle, which is
 * public and covers the same US equities. Market hours (holidays included) come from Pyth's public feed metadata.
 */

export interface SharePrice {
  /** Per share. */
  priceUsd: string;
  /** Per raw token unit (share price times multiplier): directly comparable to the token's on-chain price. */
  rawPriceUsd: string;
  updatedAt: string;
  source: "pyth" | "pacifica";
  /** False when the price is too old to hold a trade to. */
  fresh: boolean;
  multiplier: number;
}

interface PacificaPrice {
  symbol: string;
  oracle: string;
  mark: string;
  timestamp: number;
}

async function pacificaPrices(): Promise<Record<string, { price: string; at: number }>> {
  return cachedJson("stocks:pacifica-prices", 15, async () => {
    const res = await fetchJson<{ success: boolean; data: PacificaPrice[] }>(`${PACIFICA.api}/info/prices`, { timeoutMs: 5_000, retries: 1 });
    const out: Record<string, { price: string; at: number }> = {};
    for (const row of res.data ?? []) if (D(row.oracle || 0).gt(0)) out[row.symbol] = { price: row.oracle, at: row.timestamp };
    return out;
  });
}

/** Pyth feed ids appear with and without 0x, in either case. */
function feedKey(id: string): string {
  return id.replace(/^0x/, "").toLowerCase();
}

interface PythParsed {
  id: string;
  price: { price: string; expo: number; publish_time: number };
}

async function pythPrices(): Promise<Record<string, { price: string; at: number }>> {
  const e = env();
  if (!e.PYTH_API_KEY) return {};
  return cachedJson("stocks:pyth-prices", 10, async () => {
    const params = new URLSearchParams({ parsed: "true" });
    for (const t of STOCK_TOKENS) if (t.pythFeedId) params.append("ids[]", feedKey(t.pythFeedId));
    const res = await fetchJson<{ parsed?: PythParsed[] }>(`${e.PYTH_HERMES_URL}/v2/updates/price/latest?${params}`, {
      headers: { authorization: `Bearer ${e.PYTH_API_KEY}`, "x-api-key": e.PYTH_API_KEY! },
      timeoutMs: 5_000,
    });
    const out: Record<string, { price: string; at: number }> = {};
    for (const p of res.parsed ?? []) {
      const value = D(p.price.price).mul(D(10).pow(p.price.expo));
      if (value.gt(0)) out[feedKey(p.id)] = { price: value.toFixed(), at: p.price.publish_time * 1000 };
    }
    return out;
  });
}

async function multipliers(): Promise<Record<string, number>> {
  return cachedJson("stocks:multipliers", 300, async () => {
    const infos = await Promise.all(STOCK_TOKENS.map((t) => mintInfo(t.address).catch(() => null)));
    const out: Record<string, number> = {};
    STOCK_TOKENS.forEach((t, i) => (out[t.ticker] = infos[i]?.multiplier ?? 1));
    return out;
  });
}

/** Share prices for every stock token, keyed by ticker. */
export async function sharePrices(): Promise<Record<string, SharePrice>> {
  const [pyth, pacifica, mult] = await Promise.all([
    pythPrices().catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : err }, "Pyth share prices failed; using Pacifica's oracle");
      return {} as Record<string, { price: string; at: number }>;
    }),
    pacificaPrices().catch((err) => {
      logger.warn({ err: err instanceof Error ? err.message : err }, "couldn't read Pacifica's oracle prices");
      return {} as Record<string, { price: string; at: number }>;
    }),
    multipliers().catch(() => ({}) as Record<string, number>),
  ]);
  const now = Date.now();
  const out: Record<string, SharePrice> = {};
  for (const t of STOCK_TOKENS) {
    const fromPyth = t.pythFeedId ? pyth[feedKey(t.pythFeedId)] : undefined;
    const fromPacifica = t.pacificaSymbol ? pacifica[t.pacificaSymbol] : undefined;
    const pick = fromPyth ? { ...fromPyth, source: "pyth" as const } : fromPacifica ? { ...fromPacifica, source: "pacifica" as const } : null;
    if (!pick) continue;
    const multiplier = mult[t.ticker] ?? 1;
    out[t.ticker] = {
      priceUsd: pick.price,
      rawPriceUsd: D(pick.price).mul(multiplier).toFixed(),
      updatedAt: new Date(pick.at).toISOString(),
      source: pick.source,
      fresh: now - pick.at <= STOCK_ORACLE_MAX_AGE_MS,
      multiplier,
    };
  }
  return out;
}

/** The share price for a stock token on Solana, or null for anything else (or when no oracle has it). */
export async function sharePriceFor(chain: string, address: string): Promise<SharePrice | null> {
  if (chain !== HOME_CHAIN) return null;
  const token = stockToken(address);
  if (!token) return null;
  const prices = await sharePrices().catch(() => ({}) as Record<string, SharePrice>);
  return prices[token.ticker] ?? null;
}

interface PythFeedMeta {
  id: string;
  market_hours?: { is_open?: boolean; next_open?: string | number | null; next_close?: string | number | null };
  attributes?: { market_hours?: PythFeedMeta["market_hours"] };
}

function toIso(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  const date = Number.isFinite(n) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Whether the US market is open, from Pyth's feed metadata (which knows holidays and half days). Falls back to the
 * weekday 9:30 to 4:00 Eastern schedule when Pyth can't be reached.
 */
export async function marketStatus(): Promise<StockMarketStatus> {
  try {
    return await cachedJson("stocks:market-hours", 60, async () => {
      const spyFeed = STOCK_TOKENS.find((t) => t.ticker === "SPY")?.pythFeedId;
      const feeds = await fetchJson<PythFeedMeta[]>(`${env().PYTH_HERMES_URL}/v2/price_feeds?query=SPY&asset_type=equity`, { timeoutMs: 4_000 });
      const feed = (spyFeed ? feeds.find((f) => feedKey(f.id) === feedKey(spyFeed)) : undefined) ?? feeds[0];
      const hours = feed?.market_hours ?? feed?.attributes?.market_hours;
      if (!hours || typeof hours.is_open !== "boolean") throw new Error("no market hours in Pyth's metadata");
      const next = toIso(hours.is_open ? hours.next_close : hours.next_open) ?? stockMarketStatus().nextChange;
      return { open: hours.is_open, nextChange: next, source: "pyth" as const } satisfies StockMarketStatus;
    });
  } catch (err) {
    logger.debug({ err: err instanceof Error ? err.message : err }, "Pyth market hours unavailable; using the schedule");
    return stockMarketStatus();
  }
}

/** Every xStock: share price, on-chain price per share and liquidity, and whether the market is open. */
export async function stocksView(): Promise<StocksView> {
  const [prices, market, snaps] = await Promise.all([
    sharePrices().catch(() => ({}) as Record<string, SharePrice>),
    marketStatus(),
    Promise.all(STOCK_TOKENS.map((t) => getSnapshot(HOME_CHAIN, t.address, { allowStale: true }).catch(() => null))),
  ]);
  const stocks: StockView[] = STOCK_TOKENS.map((t: StockToken, i) => {
    const snap = snaps[i];
    const share = prices[t.ticker];
    const multiplier = share?.multiplier ?? 1;
    return {
      ticker: t.ticker,
      symbol: t.symbol,
      name: t.name,
      address: t.address,
      decimals: t.decimals,
      imageUrl: snap?.imageUrl ?? null,
      sharePriceUsd: share?.priceUsd ?? null,
      sharePriceUpdatedAt: share?.updatedAt ?? null,
      sharePriceSource: share?.source ?? null,
      // DexScreener prices the raw unit; one share is worth `multiplier` fewer of them.
      priceUsd: snap?.priceUsd ? sharePriceFromRawPrice(snap.priceUsd, multiplier) : null,
      priceChange24hPct: snap?.priceChangePct?.h24 ?? null,
      liquidityUsd: snap?.liquidityUsd ?? null,
      volume24hUsd: snap?.volumeUsd?.h24 ?? null,
      multiplier,
      lendable: !!t.kaminoReserve,
    };
  });
  // Deepest pools first: that's where a buy gets the best price.
  stocks.sort((a, b) => Number(b.liquidityUsd ?? 0) - Number(a.liquidityUsd ?? 0));
  return { market, stocks };
}
