"use client";

import { STOCK_ORACLE_GAP, formatPrice, formatUsd, stockPriceGap, stockToken, type StockView } from "@dawn/core";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { api } from "@/lib/api";
import { compactUsd } from "./perps";
import { Pct, TokenIcon } from "./ui";

export function useStocks(enabled = true) {
  return useQuery({ queryKey: ["stocks"], queryFn: () => api.stocks(), refetchInterval: 30_000, enabled });
}

function gapPct(s: StockView): number | null {
  if (!s.priceUsd || !s.sharePriceUsd) return null;
  return stockPriceGap("buy", s.priceUsd, s.sharePriceUsd) * 100;
}

export function StockRow({ s, held }: { s: StockView; held?: { qty: string; valueUsd: string | null } }) {
  const gap = gapPct(s);
  return (
    <Link href={`/token/solana/${s.address}`} className="grid grid-cols-[1fr_auto_auto] items-center gap-3 py-3 hover:bg-surface">
      <div className="flex min-w-0 items-center gap-3">
        <TokenIcon symbol={s.symbol} imageUrl={s.imageUrl} size={36} />
        <div className="min-w-0">
          <p className="truncate font-medium">{s.name}</p>
          <p className="truncate text-xs text-muted">
            {s.ticker}
            {held ? (
              ` · you hold ${held.valueUsd ? compactUsd(Number(held.valueUsd)) : Number(held.qty).toLocaleString("en-US", { maximumFractionDigits: 4 })}`
            ) : s.liquidityUsd ? (
              <span className="hidden sm:inline"> · {compactUsd(Number(s.liquidityUsd))} in pools</span>
            ) : null}
          </p>
        </div>
      </div>
      <div className="w-28 whitespace-nowrap text-right">
        <p className="num font-medium">{formatPrice(s.priceUsd)}</p>
        <p className={`num text-xs ${gap !== null && Math.abs(gap) > STOCK_ORACLE_GAP.warn * 100 ? "text-warn" : "text-faint"}`}>
          {s.sharePriceUsd ? `share ${formatUsd(s.sharePriceUsd)}` : "\u00a0"}
        </p>
      </div>
      <div className="w-16 text-right">
        <Pct value={s.priceChange24hPct} className="text-sm" />
      </div>
    </Link>
  );
}

/** On a stock token's own page: what it is, and the share price it should sit near. */
export function StockNote({ chain, address }: { chain: string; address: string }) {
  const def = chain === "solana" ? stockToken(address) : undefined;
  const stocks = useStocks(!!def);
  if (!def) return null;
  const s = stocks.data?.stocks.find((x) => x.ticker === def.ticker);
  const gap = s ? gapPct(s) : null;
  return (
    <section className="mx-4 my-2 rounded-2xl bg-surface p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium">Tokenized {def.name} stock</p>
      </div>
      <p className="mt-1.5 text-xs leading-snug text-muted">
        {def.symbol} is {def.issuer === "backpack" ? "issued by Backpack Securities" : "an xStock, issued by Backed"}: a Solana token backed one-for-one by a real {def.name} share{s && s.multiplier !== 1 ? `, adjusted for dividends and splits (one token is ${s.multiplier.toFixed(4)} shares)` : ""}.
        {s?.sharePriceUsd ? (
          <>
            {" "}
            The share price is <span className="num text-ink">{formatUsd(s.sharePriceUsd)}</span> on {s.sharePriceSource === "pyth" ? "Pyth" : "Pacifica's oracle"}
            {gap !== null ? `, and the token trades ${Math.abs(gap) < 0.05 ? "at it" : `${Math.abs(gap).toFixed(2)}% ${gap > 0 ? "above" : "below"} it`}` : ""}.
          </>
        ) : null}{" "}
        {s?.sharePriceUsd
          ? `While the market is open, a buy more than ${STOCK_ORACLE_GAP.block * 100}% above the share price is refused.`
          : "There's no share-price feed for it here, so compare the price with the stock's before you buy."}
        {s?.lendable ? (
          <>
            {" "}
            You can borrow USDC against it on{" "}
            <Link href="/lend" className="font-medium text-signal">
              Lend
            </Link>
            .
          </>
        ) : null}
      </p>
    </section>
  );
}
