/**
 * Rebuilds packages/core/src/stock-list.ts: every tokenized stock on Solana with real liquidity, from Jupiter's
 * verified token list (xStocks and Backpack Securities), with its logo, its Pyth share-price feed and its Pacifica
 * market. Only reads from those services; the one thing it writes is that file. Run it with `pnpm stocks:refresh`,
 * then review the diff.
 *
 * Rules:
 * - A token needs at least MIN_LIQUIDITY_USD in its pools. Below that a $100 buy moves the price too far.
 * - One token per ticker. The xStock wins when it's liquid, since Kamino only lends against xStocks.
 * - Tokens already in the list stay (names, Kamino reserves and all), so lending never loses a collateral.
 * - The Pacifica oracle only stands in as a share price for listed US shares, ones Pyth also has a feed for.
 *   A pre-IPO token (SpaceX, Anthropic) has no public share price to hold a trade to.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PACIFICA, STOCK_TOKENS, pacificaAssetClass, type StockToken } from "@dawn/core";
import { env } from "../src/env";
import { fetchJson } from "../src/http";

const MIN_LIQUIDITY_USD = 10_000;
const OUT = fileURLToPath(new URL("../../core/src/stock-list.ts", import.meta.url));

interface JupToken {
  id: string;
  symbol: string;
  name: string;
  icon?: string | null;
  decimals: number;
  tags?: string[] | null;
  liquidity?: number | null;
}

interface Candidate {
  issuer: StockToken["issuer"];
  ticker: string;
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  imageUrl: string;
  liquidity: number;
}

function candidate(t: JupToken): Candidate | null {
  const tags = (t.tags ?? []).map((x) => x.toLowerCase());
  const issuer = tags.includes("xstocks") ? "xstocks" : tags.includes("backpack") ? "backpack" : null;
  // xStocks use 8 decimals and Backpack 6; amounts everywhere read the token's own.
  if (!issuer || !t.icon || !(t.decimals >= 0 && t.decimals <= 9)) return null;
  const ticker = issuer === "xstocks" ? t.symbol.replace(/x$/, "") : t.symbol;
  // US tickers only: letters, digits and a class suffix (BRK.B). Listings on other exchanges carry ".GB", ".FR" and the like.
  if (!/^[A-Z][A-Z0-9]{0,5}(\.[AB])?$/.test(ticker)) return null;
  const name = t.name
    .replace(/\s*xStock$/i, "")
    .replace(/\s*-\s*Backpack Securities$/i, "")
    .trim();
  return { issuer, ticker, symbol: t.symbol, name, address: t.id, decimals: t.decimals, imageUrl: t.icon, liquidity: t.liquidity ?? 0 };
}

async function jupiterStocks(): Promise<Candidate[]> {
  const key = env().JUPITER_API_KEY;
  const url = key ? "https://api.jup.ag/tokens/v2/tag?query=verified" : "https://lite-api.jup.ag/tokens/v2/tag?query=verified";
  const tokens = await fetchJson<JupToken[]>(url, { headers: key ? { "x-api-key": key } : {}, timeoutMs: 60_000 });
  return tokens.map(candidate).filter((c): c is Candidate => c !== null);
}

/** "Equity.US.<TICKER>/USD" to its feed id. Pyth writes class shares with a dash (BRK-B). */
async function pythFeeds(): Promise<Map<string, string>> {
  const feeds = await fetchJson<Array<{ id: string; attributes: { symbol?: string } }>>(`${env().PYTH_HERMES_URL}/v2/price_feeds?asset_type=equity`, {
    timeoutMs: 30_000,
  });
  const out = new Map<string, string>();
  for (const f of feeds) {
    const m = /^Equity\.US\.([A-Z0-9-]+)\/USD$/.exec(f.attributes.symbol ?? "");
    if (m) out.set(m[1]!, f.id.replace(/^0x/, "").toLowerCase());
  }
  return out;
}

async function pacificaSymbols(): Promise<Set<string>> {
  const res = await fetchJson<{ data: Array<{ symbol: string }> }>(`${PACIFICA.api}/info`, { timeoutMs: 15_000 });
  return new Set(res.data.map((m) => m.symbol));
}

function line(t: StockToken): string {
  const q = (v: string | null) => (v === null ? "null" : JSON.stringify(v));
  return (
    `  { issuer: ${q(t.issuer)}, ticker: ${q(t.ticker)}, symbol: ${q(t.symbol)}, name: ${q(t.name)}, address: ${q(t.address)}, ` +
    `decimals: ${t.decimals}, pythFeedId: ${q(t.pythFeedId)}, pacificaSymbol: ${q(t.pacificaSymbol)}, kaminoReserve: ${q(t.kaminoReserve)}, imageUrl: ${q(t.imageUrl)} },`
  );
}

async function main() {
  const [candidates, pyth, pacifica] = await Promise.all([jupiterStocks(), pythFeeds(), pacificaSymbols()]);
  const byAddress = new Map(candidates.map((c) => [c.address, c]));
  const current = new Map(STOCK_TOKENS.map((t) => [t.ticker, t]));

  const chosen = new Map<string, Candidate>();
  for (const c of candidates) {
    if (c.liquidity < MIN_LIQUIDITY_USD) continue;
    const held = chosen.get(c.ticker);
    if (!held || (c.issuer === "xstocks" && held.issuer !== "xstocks") || (c.issuer === held.issuer && c.liquidity > held.liquidity)) chosen.set(c.ticker, c);
  }

  /** The share-price links are derived data, so every run works them out again. */
  const links = (ticker: string, previousFeed: string | null) => {
    const fetched = pyth.get(ticker.replace(".", "-")) ?? null;
    if (previousFeed && fetched && fetched !== previousFeed.replace(/^0x/, "").toLowerCase()) console.warn(`Pyth feed changed for ${ticker}`);
    const feed = fetched ?? previousFeed;
    const cls = pacificaAssetClass(ticker);
    return { pythFeedId: feed, pacificaSymbol: pacifica.has(ticker) && (cls === "equity" || cls === "index") && feed ? ticker : null };
  };

  const list: StockToken[] = [];
  const seen = new Set<string>();
  // Tokens already listed stay, with their names and Kamino reserves, refreshed from Jupiter where it still has them.
  for (const t of STOCK_TOKENS) {
    const fresh = byAddress.get(t.address);
    list.push({
      ...t,
      ...links(t.ticker, t.pythFeedId),
      imageUrl: fresh?.imageUrl ?? t.imageUrl,
      decimals: fresh?.decimals ?? t.decimals,
      symbol: fresh?.symbol ?? t.symbol,
    });
    seen.add(t.ticker);
  }
  for (const c of chosen.values()) {
    if (seen.has(c.ticker)) continue;
    list.push({
      issuer: c.issuer,
      ticker: c.ticker,
      symbol: c.symbol,
      name: c.name,
      address: c.address,
      decimals: c.decimals,
      ...links(c.ticker, null),
      kaminoReserve: null,
      imageUrl: c.imageUrl,
    });
    seen.add(c.ticker);
  }

  const missingImage = list.filter((t) => !t.imageUrl).map((t) => t.ticker);
  if (missingImage.length) throw new Error(`No logo for: ${missingImage.join(", ")}`);

  const kept = list.slice(0, current.size);
  const added = list.slice(current.size).sort((a, b) => a.ticker.localeCompare(b.ticker));
  const body = [...kept, ...added].map(line).join("\n");
  writeFileSync(
    OUT,
    `import type { StockToken } from "./stocks";\n\n` +
      `/** Generated by \`pnpm stocks:refresh\` (packages/server/scripts/refresh-stocks.ts). Edit that script, not this file. */\n` +
      `export const STOCK_LIST: readonly StockToken[] = [\n${body}\n];\n`,
  );
  const issuers = { xstocks: list.filter((t) => t.issuer === "xstocks").length, backpack: list.filter((t) => t.issuer === "backpack").length };
  console.log(
    `${list.length} stocks (${issuers.xstocks} xStocks, ${issuers.backpack} Backpack): ${added.length} added. ` +
      `${list.filter((t) => t.pythFeedId).length} have a Pyth feed, ${list.filter((t) => t.pacificaSymbol).length} a Pacifica market.`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
