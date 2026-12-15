import { createHash } from "node:crypto";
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
  type TokenSnapshot,
} from "@dawn/core";
import { env } from "./env";
import { fetchJson, HttpError } from "./http";
import { logger } from "./logger";
import { getSnapshots } from "./market/service";
import { cachedJson } from "./redis";
import { jupiterHeaders, jupiterLimiter } from "./jupiter-api";
import { mintInfos } from "./solana";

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

/** Hermes takes a few dozen feeds per request before the URL gets too long. */
const PYTH_IDS_PER_CALL = 40;
/** After Pyth refuses (a key whose plan doesn't cover US equities gets a 403), wait this long before asking again. */
const PYTH_BACKOFF_MS = 10 * 60_000;
let pythRefusedUntil = 0;

async function pythPrices(): Promise<Record<string, { price: string; at: number }>> {
  const e = env();
  if (!e.PYTH_API_KEY || Date.now() < pythRefusedUntil) return {};
  return cachedJson("stocks:pyth-prices", 10, async () => {
    const ids = STOCK_TOKENS.flatMap((t) => (t.pythFeedId ? [feedKey(t.pythFeedId)] : []));
    const out: Record<string, { price: string; at: number }> = {};
    for (let i = 0; i < ids.length; i += PYTH_IDS_PER_CALL) {
      const params = new URLSearchParams({ parsed: "true" });
      for (const id of ids.slice(i, i + PYTH_IDS_PER_CALL)) params.append("ids[]", id);
      let res: { parsed?: PythParsed[] };
      try {
        res = await fetchJson<{ parsed?: PythParsed[] }>(`${e.PYTH_HERMES_URL}/v2/updates/price/latest?${params}`, {
          headers: { authorization: `Bearer ${e.PYTH_API_KEY}` },
          timeoutMs: 5_000,
        });
      } catch (err) {
        if (err instanceof HttpError && (err.status === 401 || err.status === 403)) pythRefusedUntil = Date.now() + PYTH_BACKOFF_MS;
        throw err;
      }
      for (const p of res.parsed ?? []) {
        const value = D(p.price.price).mul(D(10).pow(p.price.expo));
        if (value.gt(0)) out[feedKey(p.id)] = { price: value.toFixed(), at: p.price.publish_time * 1000 };
      }
    }
    return out;
  });
}

async function multipliers(): Promise<Record<string, number>> {
  return cachedJson("stocks:multipliers", 300, async () => {
    const infos = await mintInfos(STOCK_TOKENS.map((t) => t.address));
    const out: Record<string, number> = {};
    for (const t of STOCK_TOKENS) out[t.ticker] = infos.get(t.address)?.multiplier ?? 1;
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
/**
 * Jupiter's USD price per share (it applies the dividend multiplier itself), for stocks whose pools DexScreener
 * doesn't index. Keyed by mint.
 */
async function jupiterPrices(mints: string[]): Promise<Record<string, { usdPrice: number; change24h: number | null }>> {
  if (!mints.length) return {};
  // Cached for a minute: these few stocks don't need second-by-second prices, and trades need the Jupiter allowance more.
  const sorted = [...mints].sort();
  const id = createHash("sha1").update(sorted.join(",")).digest("hex").slice(0, 16);
  return cachedJson(`stocks:jupiter-prices:${id}`, 60, () => fetchJupiterPrices(sorted));
}

async function fetchJupiterPrices(mints: string[]): Promise<Record<string, { usdPrice: number; change24h: number | null }>> {
  const out: Record<string, { usdPrice: number; change24h: number | null }> = {};
  const base = env().JUPITER_API_KEY ? "https://api.jup.ag/price/v3" : "https://lite-api.jup.ag/price/v3";
  for (let i = 0; i < mints.length; i += 50) {
    await jupiterLimiter().acquire();
    const res = await fetchJson<Record<string, { usdPrice?: number; priceChange24h?: number | null } | null>>(`${base}?ids=${mints.slice(i, i + 50).join(",")}`, {
      headers: jupiterHeaders(),
      timeoutMs: 5_000,
      retries: 1,
    });
    for (const [mint, p] of Object.entries(res ?? {})) {
      if (p?.usdPrice && Number.isFinite(p.usdPrice) && p.usdPrice > 0) out[mint] = { usdPrice: p.usdPrice, change24h: p.priceChange24h ?? null };
    }
  }
  return out;
}

/** Twelve significant digits is more than any price needs, and keeps the payload small. */
function trimPrice(value: string): string {
  return D(value).toSignificantDigits(12).toFixed();
}

/** The Stocks page's data. Everyone sees the same, so it's built at most every few seconds. */
export async function stocksView(): Promise<StocksView> {
  return cachedJson("stocks:view", 5, loadStocksView);
}

async function loadStocksView(): Promise<StocksView> {
  const [prices, market, snaps] = await Promise.all([
    sharePrices().catch(() => ({}) as Record<string, SharePrice>),
    marketStatus(),
    getSnapshots(
      HOME_CHAIN,
      STOCK_TOKENS.map((t) => t.address),
    ).catch(() => new Map<string, TokenSnapshot>()),
  ]);
  const unpriced = STOCK_TOKENS.filter((t) => !snaps.get(t.address)?.priceUsd).map((t) => t.address);
  const jupiter = await jupiterPrices(unpriced).catch((err) => {
    logger.warn({ err: err instanceof Error ? err.message : err }, "Jupiter stock prices failed");
    return {} as Awaited<ReturnType<typeof jupiterPrices>>;
  });
  const stocks: StockView[] = STOCK_TOKENS.map((t: StockToken) => {
    const snap = snaps.get(t.address);
    const jup = jupiter[t.address];
    const share = prices[t.ticker];
    const multiplier = share?.multiplier ?? 1;
    return {
      ticker: t.ticker,
      symbol: t.symbol,
      name: t.name,
      address: t.address,
      decimals: t.decimals,
      imageUrl: t.imageUrl || snap?.imageUrl || null,
      sharePriceUsd: share?.priceUsd ?? null,
      sharePriceUpdatedAt: share?.updatedAt ?? null,
      sharePriceSource: share?.source ?? null,
      // DexScreener prices the raw unit; one share is worth `multiplier` fewer of them. Jupiter prices the share.
      priceUsd: snap?.priceUsd ? trimPrice(sharePriceFromRawPrice(snap.priceUsd, multiplier)) : jup ? trimPrice(String(jup.usdPrice)) : null,
      priceChange24hPct: snap?.priceChangePct?.h24 ?? jup?.change24h ?? null,
      liquidityUsd: snap?.liquidityUsd ?? null,
      volume24hUsd: snap?.volumeUsd?.h24 ?? null,
      multiplier,
      lendable: !!t.kaminoReserve,
      issuer: t.issuer,
    };
  });
  // Deepest pools first: that's where a buy gets the best price.
  stocks.sort((a, b) => Number(b.liquidityUsd ?? 0) - Number(a.liquidityUsd ?? 0));
  return { market, stocks };
}
