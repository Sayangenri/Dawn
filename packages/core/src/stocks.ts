import { D } from "./money";

/**
 * Tokenized stocks on Solana: Backed Finance's xStocks. Each is a Token-2022 mint with 8 decimals, backed
 * one-for-one by the share, and trades around the clock on Solana DEXes (routed through Jupiter).
 *
 * Two details matter for anyone touching amounts:
 * - Every mint carries the ScaledUiAmount extension. Dividends and splits change a multiplier instead of
 *   minting, so one *displayed* token is one share, while the raw amount on-chain doesn't move. Swaps, transfers
 *   and balances here all work in raw units (raw / 10^decimals); multiply by the multiplier for shares.
 * - The issuer keeps a permanent delegate and a pause switch on every mint. That's disclosed on the stock page.
 *
 * Mints were read from Jupiter's token list (tags: xstocks, verified) and Kamino's xStocks market on 2026-12-09.
 */
export interface StockToken {
  ticker: string;
  symbol: string;
  name: string;
  /** Solana mint. */
  address: string;
  decimals: number;
  /** Pyth's "Equity.US.<TICKER>/USD" feed id, for the share price when a Pyth key is configured. */
  pythFeedId: string | null;
  /** The symbol Pacifica lists this share under as a perp, whose oracle doubles as a public share price. */
  pacificaSymbol: string | null;
  /** Kamino's xStocks market reserve, when the token can be borrowed against. */
  kaminoReserve: string | null;
}

export const STOCK_TOKENS: readonly StockToken[] = [
  { ticker: "NVDA", symbol: "NVDAx", name: "NVIDIA", address: "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh", decimals: 8, pythFeedId: "b1073854ed24cbc755dc527418f52b7d271f6cc967bbf8d8129112b18860a593", pacificaSymbol: "NVDA", kaminoReserve: "7B66Az3tJhAo4bLkX8PzTixQ9ZGyHkkjxfVLhF26sP5q" },
  { ticker: "TSLA", symbol: "TSLAx", name: "Tesla", address: "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB", decimals: 8, pythFeedId: "16dad506d7db8da01c87581c87ca897a012a153557d4d578c3b9c9e1bc0632f1", pacificaSymbol: "TSLA", kaminoReserve: "5iTiczqgUegqA3PpoNpotizMbY9n1sRWr3oL6igKvWuf" },
  { ticker: "AAPL", symbol: "AAPLx", name: "Apple", address: "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp", decimals: 8, pythFeedId: "49f6b65cb1de6b10eaf75e7c03ca029c306d0357e91b5311b175084a5ad55688", pacificaSymbol: null, kaminoReserve: "CKJbqakbPGyhziowm19LPYz636UszuezfkitmpRtcLSH" },
  { ticker: "GOOGL", symbol: "GOOGLx", name: "Alphabet", address: "XsCPL9dNWBMvFtTmwcCA5v3xWPSMEBCszbQdiLLq6aN", decimals: 8, pythFeedId: "5a48c03e9b9cb337801073ed9d166817473697efff0d138874e0f6a33d6d5aa6", pacificaSymbol: "GOOGL", kaminoReserve: "4wg6rEkGgHaEuxMduP46C1xFZ24Lnp5YgdNkZAHxFzsN" },
  { ticker: "META", symbol: "METAx", name: "Meta", address: "Xsa62P5mvPszXL1krVUnU5ar38bBSVcWAB6fmPCo5Zu", decimals: 8, pythFeedId: "78a3e3b8e676a8f73c439f5d749737034b139bbbe899ba5775216fba596607fe", pacificaSymbol: "META", kaminoReserve: "AJPrye7NZGex2rUZhRwiAPJYxai1Ptb7DNWR3yYjtk3G" },
  { ticker: "MSTR", symbol: "MSTRx", name: "Strategy", address: "XsP7xzNPvEHS1m6qfanPUGjNmdnmsLKEoNAnHjdxxyZ", decimals: 8, pythFeedId: "e1e80251e5f5184f2195008382538e847fafc36f751896889dd3d1b1f6111f09", pacificaSymbol: "MSTR", kaminoReserve: "Cwy2WJoswCMyfPtWTrmiaDLXC3phz3qwr1TaT4kaSAyD" },
  { ticker: "HOOD", symbol: "HOODx", name: "Robinhood", address: "XsvNBAYkrDRNhA7wPHQfX3ZUXZyZLdnCQDfHZ56bzpg", decimals: 8, pythFeedId: "306736a4035846ba15a3496eed57225b64cc19230a50d14f3ed20fd7219b7849", pacificaSymbol: "HOOD", kaminoReserve: "4UBJu5Xp1aziV9frBQBhc1RnKrgXHAWHYejQytkYr8gq" },
  { ticker: "CRCL", symbol: "CRCLx", name: "Circle", address: "XsueG8BtpquVJX9LVLLEGuViXUungE6WmK5YZ3p3bd1", decimals: 8, pythFeedId: "92b8527aabe59ea2b12230f7b532769b133ffb118dfbd48ff676f14b273f1365", pacificaSymbol: "CRCL", kaminoReserve: "57qagnQFuWw1seEqi6Z5JBvkm5xH5svdmq9dtqxG1rYy" },
  { ticker: "SPY", symbol: "SPYx", name: "S&P 500 ETF", address: "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W", decimals: 8, pythFeedId: "19e09bb805456ada3979a7d1cbb4b6d63babc3a0f8e8a9509f68afa5c4c11cd5", pacificaSymbol: null, kaminoReserve: "UvXjBuC7YZYaGB9Rn1PpBD1GySmjzunXgE8Zev9ua8d" },
  { ticker: "QQQ", symbol: "QQQx", name: "Nasdaq 100 ETF", address: "Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ", decimals: 8, pythFeedId: "9695e2b96ea7b3859da9ed25b7a46a920a776e2fdae19a7bcfdf2b219230452d", pacificaSymbol: "QQQ", kaminoReserve: "2jerdAXR8r2B6z3P7P6VgSiePQX7wqcpbEqdDbm8mgeB" },
];

export function stockToken(tickerOrAddress: string): StockToken | undefined {
  const k = tickerOrAddress.trim();
  const lower = k.toLowerCase();
  // Solana mints are case-sensitive, so match those exactly and only fold case for tickers and symbols.
  return STOCK_TOKENS.find((t) => t.address === k || t.ticker.toLowerCase() === lower || t.symbol.toLowerCase() === lower);
}

/** How far a trade's price may sit from the share price before a buy is refused (while the market is open). */
export const STOCK_ORACLE_GAP = { block: 0.03, warn: 0.01 } as const;
/** A share price older than this, while the market is open, is too stale to refuse a trade over. */
export const STOCK_ORACLE_MAX_AGE_MS = 5 * 60_000;

export interface StockMarketStatus {
  open: boolean;
  /** When it next opens or closes, as an ISO time. */
  nextChange: string;
  /** Where the hours came from: Pyth's published schedule (holidays included), or the plain weekday model. */
  source: "pyth" | "schedule";
}

const HOUR = 3_600_000;

/** New York's offset from UTC at that moment, in hours (-4 in summer time, -5 in winter). */
function newYorkOffsetHours(at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "shortOffset" }).formatToParts(at);
  const name = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT-5";
  const m = /GMT([+-]\d+)/.exec(name);
  return m ? Number(m[1]) : -5;
}

const OPEN_H = 9.5;
const CLOSE_H = 16;

/**
 * The US regular session, 9:30 to 16:00 New York time on weekdays. This is the fallback: holidays and half days
 * aren't in it, so the server prefers Pyth's schedule (which has them) and only uses this when Pyth can't be read.
 */
export function stockMarketStatus(now: Date = new Date()): StockMarketStatus {
  const offset = newYorkOffsetHours(now);
  const local = new Date(now.getTime() + offset * HOUR);
  const day = local.getUTCDay();
  const hour = local.getUTCHours() + local.getUTCMinutes() / 60;
  const startOfDay = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const at = (daysAhead: number, h: number) => {
    const wall = startOfDay + daysAhead * 24 * HOUR + h * HOUR;
    // The clocks may change before then, so use the offset in force at that time.
    return new Date(wall - newYorkOffsetHours(new Date(wall - offset * HOUR)) * HOUR).toISOString();
  };
  const weekday = day >= 1 && day <= 5;
  if (weekday && hour >= OPEN_H && hour < CLOSE_H) return { open: true, nextChange: at(0, CLOSE_H), source: "schedule" };
  // Closed: the next weekday open, which may be later today.
  let ahead = weekday && hour < OPEN_H ? 0 : 1;
  while (((day + ahead) % 7 === 0 || (day + ahead) % 7 === 6) && ahead < 7) ahead++;
  return { open: false, nextChange: at(ahead, OPEN_H), source: "schedule" };
}

/**
 * The price a quote pays (buy) or gets (sell) per share, against the share price. Positive means worse for the
 * trader: paying more than the share is worth, or getting less.
 */
export function stockPriceGap(side: "buy" | "sell", tradePriceUsd: string, oraclePriceUsd: string): number {
  const oracle = D(oraclePriceUsd);
  if (oracle.lte(0)) return 0;
  const diff = D(tradePriceUsd).sub(oracle).div(oracle).toNumber();
  return side === "buy" ? diff : -diff;
}

/**
 * The ScaledUiAmount multiplier in force at a moment. The mint stores the current one plus a scheduled next one
 * with the time it takes over, so a reader that ignores the schedule is off by a dividend after that time.
 */
export function effectiveMultiplier(cfg: { multiplier: string | number; newMultiplier?: string | number | null; newMultiplierEffectiveTimestamp?: string | number | null }, nowSec = Math.floor(Date.now() / 1000)): number {
  const current = Number(cfg.multiplier);
  const next = cfg.newMultiplier === undefined || cfg.newMultiplier === null ? NaN : Number(cfg.newMultiplier);
  const when = Number(cfg.newMultiplierEffectiveTimestamp ?? 0);
  const value = Number.isFinite(next) && next > 0 && when > 0 && nowSec >= when ? next : current;
  return Number.isFinite(value) && value > 0 ? value : 1;
}

/** Price per share from a price per raw token unit (raw / 10^decimals). One share is `multiplier` raw units' worth less. */
export function sharePriceFromRawPrice(rawPriceUsd: string, multiplier: number): string {
  return D(rawPriceUsd).div(multiplier > 0 ? multiplier : 1).toFixed();
}

export interface StockView {
  ticker: string;
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  imageUrl: string | null;
  /** The share price, from the oracle named in sharePriceSource. */
  sharePriceUsd: string | null;
  sharePriceUpdatedAt: string | null;
  sharePriceSource: "pyth" | "pacifica" | null;
  /** What one share's worth of the token trades at on-chain right now. */
  priceUsd: string | null;
  priceChange24hPct: number | null;
  liquidityUsd: string | null;
  volume24hUsd: number | null;
  /** Shares per raw token unit, from the mint's ScaledUiAmount extension. */
  multiplier: number;
  /** Can be borrowed against in Kamino's xStocks market on /lend. */
  lendable: boolean;
}

export interface StocksView {
  market: StockMarketStatus;
  stocks: StockView[];
}
