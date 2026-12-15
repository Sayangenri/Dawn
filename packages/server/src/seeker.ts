/**
 * The backend for Dawn Scan, the native Seeker app in /seeker. The app never holds the CoinGecko key: every
 * CoinGecko call goes through here, is cached in Redis, and comes back as the small shapes the app draws.
 *
 * CoinGecko API endpoints used:
 *   /onchain/networks/solana/trending_pools            Discover: trending Solana tokens
 *   /simple/price                                      Discover: SOL, SKR, JUP, BONK
 *   /coins/markets?category=xstocks-ecosystem          Discover: tokenized stocks
 *   /coins/list?include_platform=true                  Solana mints for those stocks, so they can be traded
 *   /onchain/networks/solana/tokens/{mint}             Token: price, FDV, liquidity, top pools
 *   /onchain/networks/solana/tokens/{mint}/info        Token: GT score, mint and freeze authority, honeypot, holders
 *   /onchain/networks/solana/tokens/{mint}/top_holders Token: who holds it
 *   /onchain/networks/solana/pools/{pool}/ohlcv/hour   Token: the price chart
 *   /onchain/simple/networks/solana/token_price/{...}  Wallet: values every token the connected wallet holds
 *
 * Swaps are built by Jupiter for the phone's own wallet, signed on the phone through Mobile Wallet Adapter, and
 * handed back here only to be passed to Jupiter's execute endpoint. The server never signs for the phone.
 */
import { env } from "./env";
import { AppError, badRequest } from "./errors";
import { fetchJson, HttpError } from "./http";
import { jupiterHeaders, jupiterLimiter } from "./jupiter-api";
import { logger } from "./logger";
import { redis } from "./redis";
import { lamportsOf, tokenAccountsOf } from "./solana";

export const SEEKER_ATTRIBUTION = "Data by CoinGecko";

const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const QUOTE_MINTS = new Set([WSOL, USDC, USDT]);

/** The majors shown on top of Discover: CoinGecko id and Solana mint. */
const MAJORS = [
  { id: "solana", symbol: "SOL", name: "Solana", mint: WSOL },
  { id: "seeker", symbol: "SKR", name: "Seeker", mint: "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3" },
  { id: "jupiter-exchange-solana", symbol: "JUP", name: "Jupiter", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" },
  { id: "bonk", symbol: "BONK", name: "Bonk", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
];

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export function assertSolanaAddress(value: string, what = "address"): string {
  if (!BASE58.test(value)) throw badRequest("invalid_address", `That isn't a valid Solana ${what}.`);
  return value;
}

// ---------------------------------------------------------------------------------------------------------------
// CoinGecko

function cgConfig(): { base: string; headers: Record<string, string> } {
  const e = env();
  if (!e.COINGECKO_API_KEY) return { base: "https://api.coingecko.com/api/v3", headers: {} };
  return e.COINGECKO_PLAN === "pro"
    ? { base: "https://pro-api.coingecko.com/api/v3", headers: { "x-cg-pro-api-key": e.COINGECKO_API_KEY } }
    : { base: "https://api.coingecko.com/api/v3", headers: { "x-cg-demo-api-key": e.COINGECKO_API_KEY } };
}

/** One CoinGecko GET, cached in Redis for `ttl` seconds so many phones share one call. */
async function cg<T>(path: string, ttl: number): Promise<T> {
  const key = `seeker:cg:${path}`;
  const cached = await redis().get(key).catch(() => null);
  if (cached) return JSON.parse(cached) as T;
  const { base, headers } = cgConfig();
  try {
    const data = await fetchJson<T>(`${base}${path}`, { headers, timeoutMs: 12_000, retries: 1, retryOn: [429, 502, 503] });
    await redis().set(key, JSON.stringify(data), "EX", ttl).catch(() => undefined);
    return data;
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) throw new AppError(404, "not_found", "CoinGecko has no data for that token yet.");
    logger.warn({ err: (err as Error).message, path }, "coingecko call failed");
    throw new AppError(503, "data_unavailable", "Market data is busy right now. Pull to refresh in a moment.");
  }
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

interface OnchainPool {
  id: string;
  attributes: {
    address: string;
    name: string;
    pool_created_at?: string | null;
    base_token_price_usd?: string | null;
    fdv_usd?: string | null;
    market_cap_usd?: string | null;
    reserve_in_usd?: string | null;
    price_change_percentage?: Partial<Record<"m5" | "h1" | "h6" | "h24", string | null>>;
    volume_usd?: Partial<Record<"m5" | "h1" | "h6" | "h24", string | null>>;
    transactions?: Partial<Record<"h24", { buys?: number; sells?: number }>>;
  };
  relationships?: { base_token?: { data: { id: string } }; quote_token?: { data: { id: string } }; dex?: { data: { id: string } } };
}

interface OnchainToken {
  id: string;
  type: string;
  attributes: { address: string; name: string; symbol: string; image_url?: string | null; decimals?: number; price_usd?: string | null; fdv_usd?: string | null; market_cap_usd?: string | null; total_reserve_in_usd?: string | null; volume_usd?: { h24?: string | null } };
}

const mintOf = (id: string | undefined) => (id ?? "").replace(/^solana_/, "");
const image = (url: string | null | undefined) => (url && url !== "missing.png" && url.startsWith("http") ? url : null);

export interface SeekerListItem {
  mint: string;
  symbol: string;
  name: string;
  imageUrl: string | null;
  priceUsd: number | null;
  change24hPct: number | null;
  volume24hUsd?: number | null;
  liquidityUsd?: number | null;
  fdvUsd?: number | null;
  ageHours?: number | null;
}

async function trending(): Promise<SeekerListItem[]> {
  const res = await cg<{ data: OnchainPool[]; included?: OnchainToken[] }>("/onchain/networks/solana/trending_pools?include=base_token,quote_token&duration=24h&page=1", 60);
  const tokens = new Map((res.included ?? []).map((t) => [t.id, t]));
  const seen = new Set<string>();
  const out: SeekerListItem[] = [];
  for (const pool of res.data) {
    let tokenId = pool.relationships?.base_token?.data.id;
    if (QUOTE_MINTS.has(mintOf(tokenId))) tokenId = pool.relationships?.quote_token?.data.id;
    const mint = mintOf(tokenId);
    const token = tokenId ? tokens.get(tokenId) : undefined;
    if (!token || QUOTE_MINTS.has(mint) || seen.has(mint)) continue;
    seen.add(mint);
    const a = pool.attributes;
    out.push({
      mint,
      symbol: token.attributes.symbol,
      name: token.attributes.name,
      imageUrl: image(token.attributes.image_url),
      priceUsd: num(a.base_token_price_usd),
      change24hPct: num(a.price_change_percentage?.h24),
      volume24hUsd: num(a.volume_usd?.h24),
      liquidityUsd: num(a.reserve_in_usd),
      fdvUsd: num(a.market_cap_usd) ?? num(a.fdv_usd),
      ageHours: a.pool_created_at ? Math.max(0, (Date.now() - Date.parse(a.pool_created_at)) / 3_600_000) : null,
    });
  }
  return out;
}

async function majors(): Promise<SeekerListItem[]> {
  const ids = MAJORS.map((m) => m.id).join(",");
  const prices = await cg<Record<string, { usd?: number; usd_24h_change?: number; usd_24h_vol?: number }>>(`/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true`, 30);
  return MAJORS.map((m) => ({
    mint: m.mint,
    symbol: m.symbol,
    name: m.name,
    imageUrl: null,
    priceUsd: prices[m.id]?.usd ?? null,
    change24hPct: prices[m.id]?.usd_24h_change ?? null,
    volume24hUsd: prices[m.id]?.usd_24h_vol ?? null,
  }));
}

/** CoinGecko coin id to Solana mint, from the full coin list. About 5 MB, so it is kept in memory for a day. */
let solanaMints: { at: number; map: Map<string, string> } | null = null;
async function solanaMintsById(): Promise<Map<string, string>> {
  if (solanaMints && Date.now() - solanaMints.at < 24 * 3_600_000) return solanaMints.map;
  const { base, headers } = cgConfig();
  const list = await fetchJson<Array<{ id: string; platforms?: Record<string, string | null> }>>(`${base}/coins/list?include_platform=true`, { headers, timeoutMs: 30_000, retries: 1 });
  const map = new Map<string, string>();
  for (const c of list) {
    const mint = c.platforms?.solana;
    if (mint) map.set(c.id, mint);
  }
  solanaMints = { at: Date.now(), map };
  return map;
}

async function stocks(): Promise<SeekerListItem[]> {
  const [coins, mints] = await Promise.all([
    cg<Array<{ id: string; symbol: string; name: string; image?: string; current_price?: number | null; price_change_percentage_24h?: number | null; total_volume?: number | null; market_cap?: number | null }>>(
      "/coins/markets?vs_currency=usd&category=xstocks-ecosystem&order=market_cap_desc&per_page=40&page=1",
      120,
    ),
    solanaMintsById().catch((err) => {
      logger.warn({ err: (err as Error).message }, "coingecko coin list failed");
      return new Map<string, string>();
    }),
  ]);
  return coins
    .filter((c) => mints.has(c.id))
    .map((c) => ({
      mint: mints.get(c.id)!,
      symbol: c.symbol.toUpperCase().replace(/X$/, "x"),
      name: c.name.replace(/ xStock$/i, ""),
      imageUrl: image(c.image),
      priceUsd: c.current_price ?? null,
      change24hPct: c.price_change_percentage_24h ?? null,
      volume24hUsd: c.total_volume ?? null,
      fdvUsd: c.market_cap ?? null,
    }));
}

export async function seekerHome() {
  const [m, t, s] = await Promise.allSettled([majors(), trending(), stocks()]);
  if (m.status === "rejected" && t.status === "rejected" && s.status === "rejected") throw m.reason;
  return {
    majors: m.status === "fulfilled" ? m.value : [],
    trending: t.status === "fulfilled" ? t.value : [],
    stocks: s.status === "fulfilled" ? s.value : [],
    attribution: SEEKER_ATTRIBUTION,
    updatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// One token, and whether it is safe to buy

interface TokenInfo {
  attributes: {
    gt_score?: number | null;
    gt_score_details?: Record<string, number> | null;
    holders?: { count?: number | null; distribution_percentage?: { top_10?: string | null } | null } | null;
    mint_authority?: string | null;
    freeze_authority?: string | null;
    is_honeypot?: string | boolean | null;
    description?: string | null;
    websites?: string[] | null;
    twitter_handle?: string | null;
    categories?: string[] | null;
  };
}

export interface SafetyCheck {
  label: string;
  status: "good" | "warn" | "bad" | "unknown";
  detail: string;
}

const fmtUsd = (n: number) => (n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${n.toFixed(0)}`);

/** Plain-language checks from CoinGecko's token info and pool data. Exported for tests. */
export function safetyChecks(input: {
  info: TokenInfo["attributes"] | null;
  liquidityUsd: number | null;
  ageHours: number | null;
  isMajor: boolean;
}): { verdict: "looks_ok" | "caution" | "high_risk"; score: number | null; checks: SafetyCheck[] } {
  const { info, liquidityUsd, ageHours } = input;
  const checks: SafetyCheck[] = [];
  const yes = (v: unknown) => v === true || v === "yes";
  const no = (v: unknown) => v === false || v === "no";

  const mintAuth = info?.mint_authority;
  checks.push(
    no(mintAuth)
      ? { label: "Supply is fixed", status: "good", detail: "No one can mint more of it." }
      : yes(mintAuth)
        ? { label: "Supply can grow", status: input.isMajor ? "warn" : "bad", detail: "Someone still holds the mint authority and can print more." }
        : { label: "Mint authority", status: "unknown", detail: "CoinGecko hasn't checked this yet." },
  );
  const freezeAuth = info?.freeze_authority;
  checks.push(
    no(freezeAuth)
      ? { label: "Can't be frozen", status: "good", detail: "No one can freeze your tokens." }
      : yes(freezeAuth)
        ? { label: "Can be frozen", status: input.isMajor ? "warn" : "bad", detail: "The issuer can freeze holders' tokens." }
        : { label: "Freeze authority", status: "unknown", detail: "CoinGecko hasn't checked this yet." },
  );
  const honeypot = info?.is_honeypot;
  if (yes(honeypot)) checks.push({ label: "Honeypot", status: "bad", detail: "CoinGecko flags this as a honeypot: you may not be able to sell." });
  else if (no(honeypot)) checks.push({ label: "Not a honeypot", status: "good", detail: "Selling is possible." });

  const top10 = num(info?.holders?.distribution_percentage?.top_10);
  if (top10 !== null) {
    checks.push(
      top10 > 70
        ? { label: "Held by a few", status: "bad", detail: `The top 10 wallets hold ${top10.toFixed(0)}%.` }
        : top10 > 40
          ? { label: "Concentrated", status: "warn", detail: `The top 10 wallets hold ${top10.toFixed(0)}%.` }
          : { label: "Widely held", status: "good", detail: `The top 10 wallets hold ${top10.toFixed(0)}%.` },
    );
  }
  const holders = num(info?.holders?.count);
  if (holders !== null) {
    checks.push(holders < 500 ? { label: "Few holders", status: "warn", detail: `${holders.toLocaleString("en-US")} holders.` } : { label: "Holders", status: "good", detail: `${holders.toLocaleString("en-US")} holders.` });
  }
  if (liquidityUsd !== null) {
    checks.push(
      liquidityUsd < 10_000
        ? { label: "Thin liquidity", status: "bad", detail: `Only ${fmtUsd(liquidityUsd)} in its pools: big orders will move the price a lot.` }
        : liquidityUsd < 100_000
          ? { label: "Modest liquidity", status: "warn", detail: `${fmtUsd(liquidityUsd)} in its pools.` }
          : { label: "Deep liquidity", status: "good", detail: `${fmtUsd(liquidityUsd)} in its pools.` },
    );
  }
  if (ageHours !== null && !input.isMajor) {
    checks.push(
      ageHours < 24
        ? { label: "Brand new", status: "bad", detail: "Its main pool is less than a day old." }
        : ageHours < 24 * 7
          ? { label: "Young", status: "warn", detail: `Its main pool is ${Math.floor(ageHours / 24)} days old.` }
          : { label: "Established", status: "good", detail: `Its main pool is ${Math.floor(ageHours / 24)} days old.` },
    );
  }
  const score = num(info?.gt_score);
  if (score !== null) checks.unshift({ label: "CoinGecko trust score", status: score >= 60 ? "good" : score >= 35 ? "warn" : "bad", detail: `${score.toFixed(0)} out of 100.` });

  const bad = checks.filter((c) => c.status === "bad").length;
  const warn = checks.filter((c) => c.status === "warn").length;
  const verdict = bad > 0 ? "high_risk" : warn > 1 ? "caution" : "looks_ok";
  return { verdict, score, checks };
}

export async function seekerToken(mintIn: string) {
  const mint = assertSolanaAddress(mintIn, "token address");
  const tokenRes = await cg<{ data: OnchainToken; included?: OnchainPool[] }>(`/onchain/networks/solana/tokens/${mint}?include=top_pools`, 30);
  const [infoRes, holdersRes] = await Promise.allSettled([
    cg<{ data: TokenInfo }>(`/onchain/networks/solana/tokens/${mint}/info`, 600),
    cg<{ data: { attributes: { holders?: Array<{ rank: number; address: string; label?: string | null; percentage?: string | null; value?: string | null }> } } }>(`/onchain/networks/solana/tokens/${mint}/top_holders?holders=10`, 600),
  ]);
  const t = tokenRes.data.attributes;
  const pools = (tokenRes.included ?? []).filter((p) => p.id.startsWith("solana_"));
  const top = pools[0];
  const info = infoRes.status === "fulfilled" ? infoRes.value.data.attributes : null;
  const ageHours = top?.attributes.pool_created_at ? Math.max(0, (Date.now() - Date.parse(top.attributes.pool_created_at)) / 3_600_000) : null;
  const liquidityUsd = num(t.total_reserve_in_usd);
  const isMajor = MAJORS.some((m) => m.mint === mint) || QUOTE_MINTS.has(mint);

  let chart: Array<{ t: number; c: number }> = [];
  if (top) {
    try {
      const ohlcv = await cg<{ data: { attributes: { ohlcv_list: Array<[number, number, number, number, number, number]> } } }>(
        `/onchain/networks/solana/pools/${top.attributes.address}/ohlcv/hour?aggregate=1&limit=72&currency=usd&token=${mint}`,
        120,
      );
      chart = ohlcv.data.attributes.ohlcv_list.map(([ts, , , , close]) => ({ t: ts * 1000, c: close })).sort((a, b) => a.t - b.t);
    } catch {
      chart = [];
    }
  }

  return {
    mint,
    symbol: t.symbol,
    name: t.name,
    decimals: t.decimals ?? null,
    imageUrl: image(t.image_url),
    priceUsd: num(t.price_usd),
    change24hPct: num(top?.attributes.price_change_percentage?.h24),
    volume24hUsd: num(t.volume_usd?.h24),
    marketCapUsd: num(t.market_cap_usd),
    fdvUsd: num(t.fdv_usd),
    liquidityUsd,
    chart,
    pools: pools.slice(0, 3).map((p) => ({ address: p.attributes.address, name: p.attributes.name, dex: p.relationships?.dex?.data.id ?? null, liquidityUsd: num(p.attributes.reserve_in_usd), volume24hUsd: num(p.attributes.volume_usd?.h24) })),
    topHolders:
      holdersRes.status === "fulfilled"
        ? (holdersRes.value.data.attributes.holders ?? []).slice(0, 10).map((h) => ({ rank: h.rank, address: h.address, label: h.label ?? null, pct: num(h.percentage) }))
        : [],
    about: info ? { description: info.description ?? null, website: info.websites?.[0] ?? null, twitter: info.twitter_handle ?? null, categories: info.categories ?? [] } : null,
    safety: safetyChecks({ info, liquidityUsd, ageHours, isMajor }),
    attribution: SEEKER_ATTRIBUTION,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The connected wallet's holdings, valued by CoinGecko

export async function seekerPortfolio(walletIn: string) {
  const wallet = assertSolanaAddress(walletIn, "wallet address");
  const [lamports, accounts] = await Promise.all([lamportsOf(wallet), tokenAccountsOf(wallet)]);
  const byMint = new Map<string, bigint>();
  for (const a of accounts) if (a.raw > 0n) byMint.set(a.mint, (byMint.get(a.mint) ?? 0n) + a.raw);
  if (lamports > 0n) byMint.set(WSOL, (byMint.get(WSOL) ?? 0n) + lamports);
  const mints = [...byMint.keys()].slice(0, 60);

  const prices = new Map<string, number>();
  const changes = new Map<string, number>();
  const meta = new Map<string, { symbol: string; name: string; decimals: number; imageUrl: string | null }>();
  for (let i = 0; i < mints.length; i += 30) {
    const chunk = mints.slice(i, i + 30);
    const [priceRes, multiRes] = await Promise.allSettled([
      cg<{ data: { attributes: { token_prices: Record<string, string | null>; h24_price_change_percentage?: Record<string, string | null> } } }>(
        `/onchain/simple/networks/solana/token_price/${chunk.join(",")}?include_24hr_price_change=true`,
        30,
      ),
      cg<{ data: OnchainToken[] }>(`/onchain/networks/solana/tokens/multi/${chunk.join(",")}`, 300),
    ]);
    if (priceRes.status === "fulfilled") {
      for (const [m, p] of Object.entries(priceRes.value.data.attributes.token_prices)) if (num(p) !== null) prices.set(m, num(p)!);
      for (const [m, c] of Object.entries(priceRes.value.data.attributes.h24_price_change_percentage ?? {})) if (num(c) !== null) changes.set(m, num(c)!);
    }
    if (multiRes.status === "fulfilled") {
      for (const t of multiRes.value.data) meta.set(t.attributes.address, { symbol: t.attributes.symbol, name: t.attributes.name, decimals: t.attributes.decimals ?? 0, imageUrl: image(t.attributes.image_url) });
    }
  }

  const holdings = mints
    .map((mint) => {
      const m = mint === WSOL ? { symbol: "SOL", name: "Solana", decimals: 9, imageUrl: meta.get(WSOL)?.imageUrl ?? null } : meta.get(mint);
      const decimals = m?.decimals ?? 0;
      const amount = Number(byMint.get(mint)!) / 10 ** decimals;
      const priceUsd = prices.get(mint) ?? null;
      return {
        mint,
        symbol: m?.symbol ?? `${mint.slice(0, 4)}…`,
        name: m?.name ?? "Unknown token",
        imageUrl: m?.imageUrl ?? null,
        decimals,
        amount,
        raw: byMint.get(mint)!.toString(),
        priceUsd,
        valueUsd: priceUsd !== null ? amount * priceUsd : null,
        change24hPct: changes.get(mint) ?? null,
      };
    })
    .filter((h) => meta.has(h.mint) || h.mint === WSOL || h.priceUsd !== null)
    .sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));

  return {
    wallet,
    totalUsd: holdings.reduce((s, h) => s + (h.valueUsd ?? 0), 0),
    holdings,
    attribution: SEEKER_ATTRIBUTION,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Swaps for the phone's own wallet

const jupiterBase = () => (env().JUPITER_API_KEY ? "https://api.jup.ag/swap/v2" : "https://lite-api.jup.ag/swap/v2");

interface JupiterOrder {
  transaction?: string | null;
  requestId?: string;
  inAmount?: string;
  outAmount?: string;
  priceImpactPct?: string;
  inputMint?: string;
  outputMint?: string;
  router?: string;
  errorMessage?: string;
  error?: string;
}

export async function seekerSwapOrder(input: { wallet: string; inputMint: string; outputMint: string; amount: string }) {
  const wallet = assertSolanaAddress(input.wallet, "wallet address");
  const inputMint = assertSolanaAddress(input.inputMint, "token address");
  const outputMint = assertSolanaAddress(input.outputMint, "token address");
  if (inputMint === outputMint) throw badRequest("same_token", "Pick two different tokens.");
  if (!/^\d{1,20}$/.test(input.amount) || BigInt(input.amount) <= 0n) throw badRequest("amount_too_small", "Enter an amount.");
  const params = new URLSearchParams({ inputMint, outputMint, amount: input.amount, taker: wallet });
  await jupiterLimiter().acquire();
  const order = await fetchJson<JupiterOrder>(`${jupiterBase()}/order?${params}`, { headers: jupiterHeaders(), timeoutMs: 15_000, retries: 2, retryOn: [429] }).catch((err) => {
    logger.warn({ err: (err as Error).message }, "seeker swap order failed");
    throw new AppError(503, "quote_unavailable", "Couldn't get a price for that trade right now. Try again in a moment.");
  });
  if (!order.outAmount || order.outAmount === "0") throw new AppError(422, "no_route", order.errorMessage ?? order.error ?? "There's no route for this trade.");
  if (order.inputMint !== inputMint || order.outputMint !== outputMint || order.inAmount !== input.amount) {
    throw new AppError(502, "bad_quote", "The quote came back for a different trade. Nothing was signed.");
  }
  // Jupiter still prices a trade the wallet can't pay for; the app shows the price and says why it can't sign.
  let cannotSign: string | null = null;
  if (!order.transaction) {
    const insufficient = /insufficient/i.test(order.errorMessage ?? order.error ?? "");
    cannotSign = insufficient || !order.errorMessage ? "Your wallet doesn't hold enough for this trade, including a little SOL for the network fee." : order.errorMessage;
  }
  return {
    transaction: order.transaction ?? null,
    cannotSign,
    requestId: order.requestId!,
    inAmount: order.inAmount,
    outAmount: order.outAmount,
    priceImpactPct: num(order.priceImpactPct),
    router: order.router ?? null,
  };
}

export async function seekerSwapExecute(input: { signedTransaction: string; requestId: string }) {
  if (!/^[A-Za-z0-9+/=]{100,3000}$/.test(input.signedTransaction)) throw badRequest("invalid_transaction", "That isn't a signed transaction.");
  if (!/^[A-Za-z0-9-]{8,80}$/.test(input.requestId)) throw badRequest("invalid_request", "That trade has expired. Get a new price.");
  await jupiterLimiter().acquire();
  const res = await fetchJson<{ status?: string; signature?: string; error?: string; code?: number }>(`${jupiterBase()}/execute`, {
    method: "POST",
    headers: jupiterHeaders(),
    body: { signedTransaction: input.signedTransaction, requestId: input.requestId },
    timeoutMs: 60_000,
  }).catch((err) => {
    logger.warn({ err: (err as Error).message }, "seeker swap execute failed");
    throw new AppError(503, "not_landed", "The trade didn't go through. Nothing moved; try again.");
  });
  if (res.status !== "Success") return { ok: false as const, signature: res.signature ?? null, error: res.error ?? "The trade didn't go through. Nothing moved." };
  return { ok: true as const, signature: res.signature! };
}
