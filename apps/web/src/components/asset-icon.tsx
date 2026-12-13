"use client";

import type { PerpAssetClass } from "@firstlight/core";
import { useStocks } from "./stocks";
import { TokenIcon } from "./ui";

/** Logos the app ships itself, so they never depend on another host. */
const LOCAL = new Set(["btc", "eth", "sol", "aapl", "nvda", "tsla", "eurc", "bonk", "pepe", "wif", "usdc"]);
const localUrl = (sym: string) => `/brand/tokens/${sym}.${sym === "usdc" ? "svg" : "png"}`;

/** Currency to the flag of where it's issued. */
const FLAG: Record<string, string> = { EUR: "eu", GBP: "gb", JPY: "jp", AUD: "au", CAD: "ca", CHF: "ch", NZD: "nz", CNH: "cn", CNY: "cn", MXN: "mx", SGD: "sg", HKD: "hk", INR: "in", KRW: "kr", ZAR: "za", TRY: "tr", BRL: "br", SEK: "se", NOK: "no" };

/**
 * An image for a market's asset. Stocks use the xStocks token images, as the Stocks page does; common crypto uses
 * the app's own logos, then a public icon set; currencies use flags. Anything else, or a broken link, shows initials.
 * Pacifica's thousand-unit markets ("kPEPE") and xStock symbols ("NVDAx") fold to the plain asset.
 */
export function useAssetImage(): (base: string, assetClass?: PerpAssetClass | "stock" | "usdc") => string | null {
  const stocks = useStocks();
  const stockImages = new Map((stocks.data?.stocks ?? []).map((s) => [s.ticker.toUpperCase(), s.imageUrl]));
  return (base, assetClass) => {
    const sym = base.replace(/^k(?=[A-Z])/, "").replace(/[cx]$/, "").toUpperCase();
    const lower = sym.toLowerCase();
    if (assetClass === "usdc" || sym === "USDC") return localUrl("usdc");
    const stock = stockImages.get(sym) ?? stockImages.get(base.toUpperCase());
    if (stock) return stock;
    if (LOCAL.has(lower)) return localUrl(lower);
    if (assetClass === "fx" && FLAG[sym]) return `https://flagcdn.com/w80/${FLAG[sym]}.png`;
    if (assetClass === "crypto") return `https://assets.coincap.io/assets/icons/${lower}@2x.png`;
    return null;
  };
}

export function AssetIcon({ base, assetClass, size = 32 }: { base: string; assetClass?: PerpAssetClass | "stock" | "usdc"; size?: number }) {
  const image = useAssetImage();
  return <TokenIcon symbol={base} imageUrl={image(base, assetClass)} size={size} />;
}

/** A stock market's pair: the collateral with a small USDC coin tucked behind it. */
export function PairIcon({ base, size = 32 }: { base: string; size?: number }) {
  const image = useAssetImage();
  const small = Math.round(size * 0.55);
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size + small * 0.45, height: size }}>
      <TokenIcon symbol={base} imageUrl={image(base, "stock")} size={size} />
      <span className="absolute right-0 bottom-0 rounded-full ring-2 ring-bg">
        <TokenIcon symbol="USDC" imageUrl={image("USDC", "usdc")} size={small} />
      </span>
    </span>
  );
}
