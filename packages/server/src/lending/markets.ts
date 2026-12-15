import { env } from "../env";
import { jupiterHeaders, jupiterLimiter } from "../jupiter-api";
import {
  JUPITER_LEND,
  KAMINO,
  LENDING_MARKETS,
  LENDING_USDC_MINT,
  collateralStocks,
  lendingMarketDef,
  type CollateralOption,
  type LendingMarketDef,
  type LendingMarketView,
} from "@dawn/core";
import { fetchJson } from "../http";
import { logger } from "../logger";
import { cachedJson } from "../redis";

/**
 * Lending rates and sizes, all from Solana venues: Kamino's reserves (its public API) and Jupiter Lend's vaults.
 * Read-only and cached briefly; nothing here signs anything.
 */

export interface KaminoReserveMetrics {
  reserve: string;
  liquidityToken: string;
  liquidityTokenMint: string;
  maxLtv: string;
  borrowApy: string;
  supplyApy: string;
  totalSupply: string;
  totalBorrow: string;
  totalBorrowUsd: string;
  totalSupplyUsd: string;
}

export interface JupiterLendToken {
  address: string;
  symbol: string;
  decimals: number;
  assetAddress: string;
  totalAssets: string;
  totalSupply: string;
  convertToAssets: string;
  /** Basis points a year. */
  supplyRate: string;
  rewardsRate: string;
  totalRate?: string;
}

interface CollateralTerms {
  maxLtv: number;
  liquidationLtv: number;
}

export async function kaminoReserves(market: string): Promise<KaminoReserveMetrics[]> {
  return cachedJson(`lending:kamino:reserves:${market}`, 60, () => fetchJson<KaminoReserveMetrics[]>(`${KAMINO.api}/kamino-market/${market}/reserves/metrics?env=mainnet-beta`, { timeoutMs: 8_000, retries: 1 }));
}

export async function kaminoReserve(market: string, reserve: string): Promise<KaminoReserveMetrics | undefined> {
  return (await kaminoReserves(market)).find((r) => r.reserve === reserve);
}

/** A reserve's token price in USD per whole token, from its supply and supply value. */
export function reservePriceUsd(r: KaminoReserveMetrics | undefined): number | null {
  if (!r) return null;
  const supply = Number(r.totalSupply);
  const usd = Number(r.totalSupplyUsd);
  return supply > 0 && usd > 0 ? usd / supply : null;
}

/** Each stock's LTVs when borrowing USDC against it in the xStocks market, as Kamino publishes them per pair. */
export async function collateralTerms(): Promise<Record<string, CollateralTerms>> {
  return cachedJson("lending:kamino:terms:v1", 300, async () => {
    const res = await fetchJson<{ collateralReserves: Array<{ collateralReserve: string; borrowReserves: string[]; borrowReserveTerms?: Array<{ reserve: string; maxLtv: string; liquidationLtv: string }> }> }>(
      `${KAMINO.api}/markets/collateral-reserves?market=${KAMINO.xStocksMarket}`,
      { timeoutMs: 8_000, retries: 1 },
    );
    const out: Record<string, CollateralTerms> = {};
    for (const row of res.collateralReserves ?? []) {
      const t = row.borrowReserveTerms?.find((x) => x.reserve === KAMINO.xStocksUsdcReserve);
      if (t) out[row.collateralReserve] = { maxLtv: Number(t.maxLtv), liquidationLtv: Number(t.liquidationLtv) };
    }
    return out;
  });
}

/**
 * Jupiter Lend's API, with the app's Jupiter key when there is one. The keyless host allows only a few requests a
 * minute for the whole server, which real traffic runs past.
 */
export function jupiterLendApi(): { base: string; headers: Record<string, string> } {
  return { base: env().JUPITER_API_KEY ? JUPITER_LEND.apiKeyed : JUPITER_LEND.api, headers: jupiterHeaders() };
}

export async function jupiterLendUsdc(): Promise<JupiterLendToken | undefined> {
  const { base, headers } = jupiterLendApi();
  const tokens = await cachedJson("lending:jupiter:tokens", 60, () =>
    jupiterLimiter()
      .acquire()
      .then(() => fetchJson<JupiterLendToken[]>(`${base}/earn/tokens`, { headers, timeoutMs: 8_000, retries: 1 })),
  );
  return tokens.find((t) => t.address === JUPITER_LEND.usdcVault || t.assetAddress === LENDING_USDC_MINT);
}

async function kaminoView(def: LendingMarketDef): Promise<LendingMarketView> {
  const r = await kaminoReserve(def.market!, def.usdcReserve);
  const supplyUsd = r ? Number(r.totalSupplyUsd) : null;
  const borrowUsd = r ? Number(r.totalBorrowUsd) : null;
  const base: LendingMarketView = {
    id: def.id,
    venue: def.venue,
    name: def.name,
    curator: def.curator,
    supplyApy: r ? Number(r.supplyApy) * 100 : null,
    borrowApy: r ? Number(r.borrowApy) * 100 : null,
    totalSupplyUsd: supplyUsd,
    totalBorrowUsd: borrowUsd,
    liquidityUsd: supplyUsd !== null && borrowUsd !== null ? Math.max(0, supplyUsd - borrowUsd) : null,
    utilization: supplyUsd && borrowUsd !== null ? borrowUsd / supplyUsd : null,
    collateral: null,
  };
  if (def.venue !== "kamino_borrow") return base;
  const [reserves, terms] = await Promise.all([kaminoReserves(def.market!), collateralTerms().catch(() => ({}) as Record<string, CollateralTerms>)]);
  const collateral: CollateralOption[] = collateralStocks().flatMap((s) => {
    const reserve = reserves.find((x) => x.reserve === s.kaminoReserve);
    const t = (terms as Record<string, CollateralTerms>)[s.kaminoReserve!];
    // Without Kamino's published terms for the pair, a stock isn't offered: the app won't guess an LTV.
    if (!reserve || !t || !(t.maxLtv > 0)) return [];
    return [{ ticker: s.ticker, symbol: s.symbol, name: s.name, address: s.address, decimals: s.decimals, reserve: s.kaminoReserve!, priceUsd: reservePriceUsd(reserve), maxLtv: t.maxLtv, liquidationLtv: t.liquidationLtv, depositRoomQty: null }];
  });
  return { ...base, collateral };
}

async function jupiterView(def: LendingMarketDef): Promise<LendingMarketView> {
  const t = await jupiterLendUsdc();
  const total = t ? Number(t.totalAssets) / 10 ** (t.decimals ?? 6) : null;
  const rate = t ? Number(t.totalRate ?? Number(t.supplyRate) + Number(t.rewardsRate)) : null;
  return {
    id: def.id,
    venue: def.venue,
    name: def.name,
    curator: def.curator,
    supplyApy: rate === null ? null : rate / 100,
    borrowApy: null,
    totalSupplyUsd: total,
    totalBorrowUsd: null,
    liquidityUsd: null,
    utilization: null,
    collateral: null,
  };
}

function emptyView(def: LendingMarketDef): LendingMarketView {
  return { id: def.id, venue: def.venue, name: def.name, curator: def.curator, supplyApy: null, borrowApy: null, totalSupplyUsd: null, totalBorrowUsd: null, liquidityUsd: null, utilization: null, collateral: def.venue === "kamino_borrow" ? [] : null };
}

/** Every market the app offers. One venue being down shows that market without numbers rather than failing the list. */
export async function lendingMarkets(): Promise<LendingMarketView[]> {
  return Promise.all(
    LENDING_MARKETS.map(async (def) => {
      try {
        return def.venue === "jupiter_earn" ? await jupiterView(def) : await kaminoView(def);
      } catch (err) {
        logger.warn({ market: def.id, err: err instanceof Error ? err.message.slice(0, 200) : err }, "lending market unavailable");
        return emptyView(def);
      }
    }),
  );
}

export async function lendingMarket(id: string): Promise<LendingMarketView | undefined> {
  const def = lendingMarketDef(id);
  if (!def) return undefined;
  return def.venue === "jupiter_earn" ? jupiterView(def) : kaminoView(def);
}
