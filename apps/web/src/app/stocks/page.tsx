"use client";

import { D, STOCK_ORACLE_GAP, formatUsd, stockToken } from "@dawn/core";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { DesksSwitch } from "@/components/lending";
import { StockRow, useStocks } from "@/components/stocks";
import { PageTitle, RowSkeletons, Stat } from "@/components/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";

export default function StocksPage() {
  const { status } = useAuth();
  const stocks = useStocks();
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = (stocks.data?.stocks ?? []).filter((s) => !q || s.ticker.toLowerCase().includes(q) || s.name.toLowerCase().includes(q));
  const portfolio = useQuery({ queryKey: ["portfolio"], queryFn: () => api.portfolio(), enabled: status === "in", refetchInterval: 30_000 });

  const holdings = (portfolio.data?.open ?? []).filter((p) => p.token.chain === "solana" && stockToken(p.token.address));
  // Solana mints are case-sensitive, so they're matched exactly.
  const heldBy = new Map(holdings.map((p) => [p.token.address, p]));
  const value = holdings.reduce((a, p) => a.add(p.valueUsd ?? 0), D(0));
  const unrealized = holdings.reduce((a, p) => a.add(p.unrealizedPnlUsd ?? 0), D(0));

  return (
    <div>
      <PageTitle>Stocks</PageTitle>
      <div className="px-4 pb-8">
        <DesksSwitch current="stocks" />
        <p className="mb-4 text-sm text-muted">
          Tokenized shares on Solana from xStocks and Backpack Securities, each backed one-for-one by a real share. Buy with USDC from your own wallet through Jupiter, hold them like any token, or borrow USDC against xStocks on{" "}
          <Link href="/lend" className="font-medium text-signal">
            Lend
          </Link>
          .
        </p>

        {holdings.length > 0 && (
          <div className="mb-5 grid grid-cols-2 gap-3">
            <Stat label="Your stocks" value={formatUsd(value.toFixed(2))} sub={`${holdings.length} ${holdings.length === 1 ? "stock" : "stocks"}`} />
            <Stat label="Unrealized" value={<span className={unrealized.lt(0) ? "text-down" : "text-up"}>{formatUsd(unrealized.toFixed(2), { sign: true })}</span>} />
          </div>
        )}

        {stocks.isLoading ? (
          <RowSkeletons count={8} />
        ) : stocks.isError || !stocks.data ? (
          <p className="py-8 text-center text-sm text-muted">Couldn&apos;t load stocks. Try again in a moment.</p>
        ) : (
          <>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${stocks.data.stocks.length} stocks, like AMD or Netflix`}
              aria-label="Search stocks"
              className="mb-3 w-full rounded-xl border border-line bg-surface px-3 py-2 text-sm"
            />
            {shown.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted">No stocks match.</p>
            ) : (
              <div className="divide-y divide-line">
                <div className="grid grid-cols-[1fr_auto_auto] gap-3 pb-2 text-xs text-faint">
                  <span>Stock</span>
                  <span className="w-28 text-right">Price</span>
                  <span className="w-16 text-right">24h</span>
                </div>
                {shown.map((s) => {
                  const p = heldBy.get(s.address);
                  return <StockRow key={s.ticker} s={s} held={p ? { qty: p.qty, valueUsd: p.valueUsd } : undefined} />;
                })}
              </div>
            )}
          </>
        )}

        <p className="mt-5 text-xs leading-snug text-faint">
          Price is what the token trades at on Solana right now, from Jupiter&apos;s routes across its pools. Share is the stock&apos;s own price, from Pyth or Pacifica&apos;s oracle, for the stocks they cover. While the stock market is open, a buy more than {STOCK_ORACLE_GAP.block * 100}% above the share price is refused. The tokens trade around the clock, but the shares don&apos;t, so a token can drift from the share price on nights and weekends. The issuers can pause or freeze their tokens. Not for US persons.
        </p>
      </div>
    </div>
  );
}
