/**
 * Rebuilds packages/core/src/perp-icons.ts: a logo for every Pacifica market. Only reads from Pacifica, Jupiter and
 * CoinGecko; the one thing it writes is that file. Run it with `pnpm perps:icons` when Pacifica lists new markets,
 * then review the names it prints.
 *
 * - Stocks and indexes: the tokenized stock's logo (the listed one first, else any xStock or Backpack token).
 * - Coins: CoinGecko's image for the biggest coin with that ticker. Thousand-unit markets (kPEPE) use the coin's.
 * - Metals, oil and gas: icons the app ships in apps/web/public/brand/assets.
 * - Currency pairs: the flag of the currency that isn't the dollar.
 * A market without a logo here still shows its initials, and the script says which.
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PACIFICA, STOCK_TOKENS, pacificaAssetClass } from "@dawn/core";
import { env } from "../src/env";
import { fetchJson } from "../src/http";

const OUT = fileURLToPath(new URL("../../core/src/perp-icons.ts", import.meta.url));

/** Pacifica names a few stocks and indexes differently from their tokens. */
const TICKER_ALIASES: Record<string, string> = { SP500: "SPY", SKHYNIX: "SKHY", SAMSUNG: "SMSNG" };
/** Pacifica files PAX Gold under metals, but it's a coin with a CoinGecko logo. */
const COIN_METALS = new Set(["PAXG"]);
/** Icons the app ships, by market. */
const SHIPPED: Record<string, string> = {
  XAU: "/brand/assets/xau.svg",
  XAG: "/brand/assets/xag.svg",
  PLATINUM: "/brand/assets/platinum.svg",
  COPPER: "/brand/assets/copper.svg",
  CL: "/brand/assets/cl.svg",
  NATGAS: "/brand/assets/natgas.svg",
};
const FLAGS: Record<string, string> = { EUR: "eu", GBP: "gb", JPY: "jp", AUD: "au", CAD: "ca", CHF: "ch", NZD: "nz", CNH: "cn", CNY: "cn", MXN: "mx", SGD: "sg", HKD: "hk", INR: "in", KRW: "kr", ZAR: "za", TRY: "tr", BRL: "br", SEK: "se", NOK: "no" };

interface JupToken {
  symbol: string;
  name: string;
  icon?: string | null;
  tags?: string[] | null;
  liquidity?: number | null;
}

/** Every tokenized stock's logo by ticker, the most liquid token's when several share one. */
async function stockLogos(): Promise<Map<string, string>> {
  const key = env().JUPITER_API_KEY;
  const url = key ? "https://api.jup.ag/tokens/v2/tag?query=verified" : "https://lite-api.jup.ag/tokens/v2/tag?query=verified";
  const tokens = await fetchJson<JupToken[]>(url, { headers: key ? { "x-api-key": key } : {}, timeoutMs: 60_000 });
  const best = new Map<string, { icon: string; liquidity: number }>();
  for (const t of tokens) {
    const tags = (t.tags ?? []).map((x) => x.toLowerCase());
    if (!t.icon || !(tags.includes("xstocks") || tags.includes("backpack"))) continue;
    const ticker = tags.includes("xstocks") ? t.symbol.replace(/x$/, "") : t.symbol;
    const held = best.get(ticker);
    if (!held || (t.liquidity ?? 0) > held.liquidity) best.set(ticker, { icon: t.icon, liquidity: t.liquidity ?? 0 });
  }
  const out = new Map([...best].map(([ticker, v]) => [ticker, v.icon]));
  // The listed stocks win, so the perp and the stock always show the same logo.
  for (const t of STOCK_TOKENS) out.set(t.ticker, t.imageUrl);
  return out;
}

/** CoinGecko's logo for the biggest coin with each ticker. Its markets endpoint takes about 25 tickers at a time. */
async function coinLogos(tickers: string[]): Promise<Map<string, { image: string; name: string }>> {
  const e = env();
  const pro = e.COINGECKO_PLAN === "pro" && e.COINGECKO_API_KEY;
  const base = pro ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const headers: Record<string, string> = e.COINGECKO_API_KEY ? { [pro ? "x-cg-pro-api-key" : "x-cg-demo-api-key"]: e.COINGECKO_API_KEY } : {};
  const out = new Map<string, { image: string; name: string }>();
  for (let i = 0; i < tickers.length; i += 25) {
    const chunk = tickers.slice(i, i + 25);
    const params = new URLSearchParams({ vs_currency: "usd", symbols: chunk.join(",").toLowerCase(), include_tokens: "top", per_page: "250" });
    const rows = await fetchJson<Array<{ symbol: string; name: string; image?: string | null; market_cap?: number | null }>>(`${base}/coins/markets?${params}`, {
      headers,
      timeoutMs: 20_000,
    });
    for (const r of rows) {
      const ticker = r.symbol.toUpperCase();
      if (!r.image || r.image.includes("missing")) continue;
      if (!out.has(ticker)) out.set(ticker, { image: r.image, name: r.name });
    }
  }
  return out;
}

async function main() {
  const info = await fetchJson<{ data: Array<{ symbol: string; instrument_type?: string }> }>(`${PACIFICA.api}/info`, { timeoutMs: 15_000 });
  // Perps only, as the app lists them. Pacifica's spot pairs (SOL-USDC) aren't traded here.
  const symbols = info.data.filter((m) => (m.instrument_type ?? "perpetual") === "perpetual").map((m) => m.symbol);
  const coinTicker = (symbol: string) => symbol.replace(/^k(?=[A-Z])/, "");
  const coinSymbols = symbols.filter((s) => pacificaAssetClass(s) === "crypto" || COIN_METALS.has(s));
  const [stocks, coins] = await Promise.all([stockLogos(), coinLogos([...new Set(coinSymbols.map(coinTicker))])]);

  const icons: Record<string, string> = {};
  const missing: string[] = [];
  for (const symbol of symbols) {
    const cls = pacificaAssetClass(symbol);
    let url: string | undefined;
    if (cls === "equity" || cls === "index") url = stocks.get(TICKER_ALIASES[symbol] ?? symbol) ?? stocks.get(symbol);
    else if (cls === "crypto" || COIN_METALS.has(symbol)) {
      const coin = coins.get(coinTicker(symbol));
      if (coin) console.log(`${symbol.padEnd(10)} ${coin.name}`);
      url = coin?.image;
    } else if (cls === "fx") {
      const leg = symbol.startsWith("USD") ? symbol.slice(3) : symbol.slice(0, 3);
      url = FLAGS[leg] ? `https://flagcdn.com/w80/${FLAGS[leg]}.png` : undefined;
    } else url = SHIPPED[symbol];
    if (url) icons[symbol] = url;
    else missing.push(symbol);
  }

  const body = Object.keys(icons)
    .sort()
    .map((s) => `  ${/^[A-Za-z_$][\w$]*$/.test(s) ? s : JSON.stringify(s)}: ${JSON.stringify(icons[s])},`)
    .join("\n");
  writeFileSync(
    OUT,
    `/** Generated by \`pnpm perps:icons\` (packages/server/scripts/refresh-perp-icons.ts). Edit that script, not this file. */\n` +
      `export const PERP_ICONS: Readonly<Record<string, string>> = {\n${body}\n};\n`,
  );
  console.log(`${Object.keys(icons).length} of ${symbols.length} markets have a logo.${missing.length ? ` None for: ${missing.join(", ")}` : ""}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
