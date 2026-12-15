"use client";

import {
  LENDING_MIN_HEALTH,
  formatUsd,
  lendingHealthFactor,
  timeAgo,
  type CollateralOption,
  type LendingAction,
  type LendingActionView,
  type LendingMarketView,
  type LendingPositionView,
  type LendingSummaryView,
} from "@dawn/core";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { api, errorMessage } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { compactUsd } from "./perps";
import { AssetIcon } from "./asset-icon";
import { Button, Segmented, Sheet } from "./ui";

export function apy(v: number | null): string {
  return v === null ? "-" : `${v.toFixed(2)}%`;
}

export function HealthBadge({ value }: { value: number | null }) {
  if (value === null) return null;
  const tone = value < 1.1 ? "text-down" : value < LENDING_MIN_HEALTH + 0.25 ? "text-warn" : "text-up";
  return <span className={`num text-xs font-medium ${tone}`}>Health {value >= 100 ? "99+" : value.toFixed(2)}</span>;
}

/** Stocks, perps and lending sit side by side, so each page links to the others. */
export function DesksSwitch({ current }: { current: "stocks" | "perps" | "lend" }) {
  return (
    <div className="mb-4 flex gap-1" role="navigation" aria-label="Desks">
      {(
        [
          ["stocks", "/stocks", "Stocks"],
          ["perps", "/perps", "Perps"],
          ["lend", "/lend", "Lend & borrow"],
        ] as const
      ).map(([key, href, label]) => (
        <Link
          key={key}
          href={href}
          aria-current={current === key ? "page" : undefined}
          className={`rounded-full px-3.5 py-1.5 text-sm font-medium ${current === key ? "bg-ink text-bg" : "text-muted hover:text-ink"}`}
        >
          {label}
        </Link>
      ))}
    </div>
  );
}

const VENUE_LABEL: Record<LendingMarketView["venue"], string> = {
  kamino_earn: "Kamino",
  jupiter_earn: "Jupiter Lend",
  kamino_borrow: "Kamino xStocks",
};

const qtyText = (v: string | number) => Number(v).toLocaleString(undefined, { maximumFractionDigits: 6 });

export function MarketRow({ m, side, onOpen }: { m: LendingMarketView; side: "earn" | "borrow"; onOpen(): void }) {
  const collateral = m.collateral ?? [];
  return (
    <button type="button" onClick={onOpen} className="grid w-full grid-cols-[1fr_auto_auto] items-center gap-3 py-3 text-left hover:bg-surface">
      <div className="flex min-w-0 items-center gap-3">
        <AssetIcon base={side === "borrow" && collateral[0] ? collateral[0].ticker : "USDC"} assetClass={side === "borrow" ? "stock" : "usdc"} size={30} />
        <div className="min-w-0">
          <p className="truncate font-medium">{m.name}</p>
          <p className="truncate text-xs text-muted">
            {side === "borrow"
              ? `Against ${collateral.length ? collateral.map((c) => c.ticker).join(", ") : "tokenized stocks"}`
              : m.venue === "kamino_earn"
                ? `Kamino${m.utilization !== null ? ` · ${Math.round(m.utilization * 100)}% lent out` : ""}`
                : `Jupiter Lend${m.utilization !== null ? ` · ${Math.round(m.utilization * 100)}% lent out` : ""}`}
          </p>
        </div>
      </div>
      <span className={`num w-20 text-right text-sm ${side === "earn" ? "text-up" : ""}`}>{apy(side === "earn" ? m.supplyApy : m.borrowApy)}</span>
      <span className="num w-20 text-right text-sm text-muted">{side === "borrow" ? (m.liquidityUsd !== null ? compactUsd(m.liquidityUsd) : "-") : m.totalSupplyUsd !== null ? compactUsd(m.totalSupplyUsd) : "-"}</span>
    </button>
  );
}

const ACTION_LABELS: Record<LendingAction, string> = {
  supply: "Lend",
  withdraw: "Withdraw",
  supply_collateral: "Post stock",
  withdraw_collateral: "Take back",
  borrow: "Borrow",
  repay: "Repay",
};

export function actionSentence(a: LendingActionView): string {
  const amount = a.asset === "USDC" ? formatUsd(a.amount) : `${qtyText(a.amount)} ${a.asset}`;
  const verb = { supply: "Lent", withdraw: "Withdrew", supply_collateral: "Posted", withdraw_collateral: "Took back", borrow: "Borrowed", repay: "Repaid" }[a.action];
  return `${verb} ${amount} ${a.action === "borrow" || a.action === "withdraw" || a.action === "withdraw_collateral" ? "from" : "in"} ${a.marketName}`;
}

/**
 * Kamino's liquidation limit is each posted stock's value times its liquidation LTV, summed. This rebuilds it from
 * what's posted, so the health figure moves as you type. The server checks the real numbers before anything goes.
 */
function liquidationLimit(position: LendingPositionView | undefined, terms: CollateralOption[], change?: { ticker: string; usd: number }): number {
  const ltvOf = (ticker: string) => terms.find((t) => t.ticker === ticker)?.liquidationLtv ?? 0;
  let total = (position?.collateral ?? []).reduce((sum, c) => sum + Number(c.usd ?? 0) * ltvOf(c.ticker), 0);
  if (change) total += change.usd * ltvOf(change.ticker);
  return Math.max(0, total);
}

/** The sheet for every move in one market. Earn markets lend and withdraw USDC; the borrow market posts stocks, borrows and repays. */
export function LendingSheet({
  market,
  position,
  summary,
  initial,
  onClose,
}: {
  market: LendingMarketView;
  position: LendingPositionView | undefined;
  summary: LendingSummaryView | undefined;
  initial: LendingAction;
  onClose(): void;
}) {
  const { status, login } = useAuth();
  const queryClient = useQueryClient();
  const borrowMarket = market.venue === "kamino_borrow";
  const terms = market.collateral ?? [];
  const actions: LendingAction[] = borrowMarket ? ["supply_collateral", "borrow", "repay", "withdraw_collateral"] : ["supply", "withdraw"];
  const [action, setAction] = useState<LendingAction>(actions.includes(initial) ? initial : actions[0]!);
  // The stock a collateral move is about: one in the wallet to post, or one posted to take back.
  const walletStocks = (summary?.stocks ?? []).filter((s) => terms.some((t) => t.ticker === s.ticker));
  const posted = position?.collateral ?? [];
  const [ticker, setTicker] = useState<string>(walletStocks[0]?.ticker ?? posted[0]?.ticker ?? terms[0]?.ticker ?? "");
  const [amount, setAmount] = useState("");
  const [max, setMax] = useState(false);
  const [done, setDone] = useState<LendingActionView | null>(null);
  const isToken = action === "supply_collateral" || action === "withdraw_collateral";
  const term = terms.find((t) => t.ticker === ticker);
  const run = useMutation({
    mutationFn: () => api.lend({ marketId: market.id, action, ...(isToken ? { asset: ticker } : {}), amount: max ? undefined : amount, max: max || undefined }),
    onSuccess: (r) => {
      setDone(r);
      setAmount("");
      setMax(false);
      void queryClient.invalidateQueries({ queryKey: ["lending-me"] });
      void queryClient.invalidateQueries({ queryKey: ["lending-actions"] });
      void queryClient.invalidateQueries({ queryKey: ["lending-markets"] });
      void queryClient.invalidateQueries({ queryKey: ["balance"] });
    },
  });

  const walletStock = walletStocks.find((s) => s.ticker === ticker);
  const postedStock = posted.find((c) => c.ticker === ticker);
  const available: { value: string; label: string } | null = (() => {
    switch (action) {
      case "supply":
        return summary ? { value: summary.walletUsdc, label: `${formatUsd(summary.walletUsdc)} USDC in your wallet` } : null;
      case "withdraw":
        return position ? { value: position.suppliedUsd, label: `${formatUsd(position.suppliedUsd)} lent, interest included` } : { value: "0", label: "Nothing lent here yet" };
      case "supply_collateral":
        return { value: walletStock?.qty ?? "0", label: `${qtyText(walletStock?.qty ?? 0)} ${term?.symbol ?? ticker} in your wallet` };
      case "withdraw_collateral":
        return postedStock ? { value: postedStock.qty, label: `${qtyText(postedStock.qty)} ${postedStock.symbol} posted. Max takes back what keeps the loan safe.` } : { value: "0", label: `No ${term?.symbol ?? ticker} posted` };
      case "borrow":
        return position?.maxBorrowUsd && Number(position.maxBorrowUsd) > 0 ? { value: position.maxBorrowUsd, label: `Up to ${formatUsd(position.maxBorrowUsd)} more, keeping health above ${LENDING_MIN_HEALTH}` } : { value: "0", label: "Post a stock first" };
      case "repay":
        return position && Number(position.borrowedUsd) > 0 ? { value: position.borrowedUsd, label: `${formatUsd(position.borrowedUsd)} owed. Max repays all of it, interest included.` } : { value: "0", label: "No loan" };
    }
  })();

  // What Max stands for, shown in the box: rounded down, so it never reads more than there is.
  const maxText = maxShown(available?.value ?? "0", isToken ? 6 : 2);

  // Health after the move, an estimate that follows the input. Max on a withdrawal is sized by the server.
  const n = max && action !== "withdraw_collateral" ? Number(available?.value ?? 0) : Number(amount) || 0;
  const borrowed = Number(position?.borrowedUsd ?? 0);
  let after: number | null = null;
  if (borrowMarket && n > 0) {
    const price = term?.priceUsd ?? 0;
    const change = action === "supply_collateral" ? { ticker, usd: n * price } : action === "withdraw_collateral" ? { ticker, usd: -n * price } : undefined;
    const debt = Math.max(0, borrowed + (action === "borrow" ? n : action === "repay" ? -n : 0));
    after = lendingHealthFactor(liquidationLimit(position, terms, change), debt);
  }
  const tooRisky = (action === "borrow" || action === "withdraw_collateral") && after !== null && after < LENDING_MIN_HEALTH;
  const tokenChoices = action === "supply_collateral" ? walletStocks.map((s) => ({ ticker: s.ticker, label: s.symbol })) : posted.map((c) => ({ ticker: c.ticker, label: c.symbol }));

  return (
    <Sheet open onClose={onClose} title={market.name}>
      <p className="text-sm text-muted">
        {market.venue === "kamino_earn"
          ? `Lend USDC on Kamino and earn what its borrowers pay. ${market.id.includes("xstocks") ? "This market lends to people borrowing against tokenized stocks. " : ""}Withdraw any time there's free liquidity.`
          : market.venue === "jupiter_earn"
            ? "Lend USDC through Jupiter Lend, which earns from Jupiter's borrowers. Withdraw any time there's free liquidity."
            : "Borrow USDC against xStocks, tokenized shares, without selling them. Post one or several: they count together, each at its own limit."}
      </p>
      <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
        <div>
          <dt className="text-muted">{borrowMarket ? "Borrow APY" : "Lend APY"}</dt>
          <dd className={`num ${borrowMarket ? "" : "text-up"}`}>{apy(borrowMarket ? market.borrowApy : market.supplyApy)}</dd>
        </div>
        <div>
          <dt className="text-muted">{borrowMarket ? "Free to borrow" : "Deposits"}</dt>
          <dd className="num">{borrowMarket ? compactUsd(market.liquidityUsd ?? 0) : market.totalSupplyUsd !== null ? compactUsd(market.totalSupplyUsd) : "-"}</dd>
        </div>
        <div>
          <dt className="text-muted">{borrowMarket ? "Max LTV" : "Lent out"}</dt>
          <dd className="num">{borrowMarket ? (term ? `${(term.maxLtv * 100).toFixed(0)}% ${term.ticker}` : "-") : market.utilization !== null ? `${Math.round(market.utilization * 100)}%` : "-"}</dd>
        </div>
      </dl>
      {position && (
        <div className="mt-3 rounded-xl bg-bg p-3 text-xs">
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {Number(position.suppliedUsd) > 0 && <span>Lent {formatUsd(position.suppliedUsd)}</span>}
            {posted.map((c) => (
              <span key={c.ticker}>
                {qtyText(c.qty)} {c.symbol}
                {c.usd ? ` (${formatUsd(c.usd)})` : ""}
              </span>
            ))}
            {Number(position.borrowedUsd) > 0 && <span>Owed {formatUsd(position.borrowedUsd)}</span>}
            <HealthBadge value={position.healthFactor} />
          </div>
        </div>
      )}
      <Segmented
        className="mt-4"
        options={actions.map((a) => ({ value: a, label: ACTION_LABELS[a] }))}
        value={action}
        onChange={(a) => {
          setAction(a);
          setAmount("");
          setMax(false);
          setDone(null);
          const list = a === "supply_collateral" ? walletStocks.map((s) => s.ticker) : a === "withdraw_collateral" ? posted.map((c) => c.ticker) : [];
          if (list.length && !list.includes(ticker)) setTicker(list[0]!);
        }}
      />
      {isToken && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {tokenChoices.length ? (
            tokenChoices.map((c) => (
              <button
                key={c.ticker}
                type="button"
                onClick={() => {
                  setTicker(c.ticker);
                  setAmount("");
                  setMax(false);
                }}
                className={`rounded-full px-3 py-1 text-xs font-medium ${ticker === c.ticker ? "bg-ink text-bg" : "bg-raised text-muted"}`}
              >
                {c.label}
              </button>
            ))
          ) : (
            <p className="text-xs text-muted">
              {action === "supply_collateral" ? (
                <>
                  No xStocks in your wallet that Kamino takes.{" "}
                  <Link href="/stocks" className="text-signal">
                    Buy some
                  </Link>
                </>
              ) : (
                "Nothing posted."
              )}
            </p>
          )}
        </div>
      )}
      <label className="mt-4 block text-xs text-muted" htmlFor="lend-amount">
        Amount ({isToken ? (term?.symbol ?? ticker) : "USDC"})
      </label>
      <div className="mt-1 flex gap-2">
        <input
          id="lend-amount"
          inputMode="decimal"
          value={max ? maxText : amount}
          onChange={(e) => {
            setMax(false);
            setAmount(e.target.value.replace(/[^0-9.]/g, ""));
          }}
          className="num w-full rounded-xl border border-line bg-bg px-3 py-2"
        />
        <Button variant="secondary" type="button" onClick={() => setMax(true)}>
          Max
        </Button>
      </div>
      {available && <p className="mt-1 text-xs text-muted">{available.label}</p>}
      {after !== null && (action === "borrow" || action === "withdraw_collateral" || action === "repay" || action === "supply_collateral") && (
        <p className="mt-2 text-xs">
          Health after, about: <HealthBadge value={after} />
        </p>
      )}
      {status !== "in" ? (
        <Button className="mt-4 w-full" onClick={login}>
          Sign in to {borrowMarket ? "borrow" : "lend"}
        </Button>
      ) : (
        <Button className="mt-4 w-full" disabled={run.isPending || tooRisky || (isToken && !ticker) || (!max && !(Number(amount) > 0))} onClick={() => run.mutate()}>
          {run.isPending ? "Sending…" : `${ACTION_LABELS[action]}${max ? " max" : ""}`}
        </Button>
      )}
      {tooRisky && <p className="mt-2 text-xs text-down">That would take health below {LENDING_MIN_HEALTH}. Borrow less or post more.</p>}
      {run.isError && <p className="mt-2 text-sm text-down">{errorMessage(run.error)}</p>}
      {done && <p className={`mt-2 text-sm ${done.status === "failed" ? "text-down" : "text-up"}`}>{done.status === "failed" ? done.error : `Done. ${actionSentence(done)}.`}</p>}
      <p className="mt-3 text-[11px] leading-snug text-faint">
        From your own wallet on Solana; the app covers network fees and account rent when it can.{" "}
        {borrowMarket
          ? "A loan is liquidated if its health falls to 1: part of the collateral is sold to repay it, with a penalty. xStocks trade around the clock, but the shares don't, so prices can gap when the stock market opens. The issuer can freeze or pause xStocks."
          : "Lending carries smart-contract risk, and withdrawals wait if every dollar is lent out."}
      </p>
    </Sheet>
  );
}

export function PositionCard({ p, onOpen }: { p: LendingPositionView; onOpen?: () => void }) {
  const m = p.market;
  const Tag = onOpen ? "button" : "div";
  return (
    <Tag {...(onOpen ? { type: "button" as const, onClick: onOpen } : {})} className={`block w-full rounded-xl border border-line p-3 text-left ${onOpen ? "hover:bg-surface" : ""}`}>
      <div className="flex items-center justify-between gap-2">
        <p className="truncate font-medium">{m.name}</p>
        <HealthBadge value={p.healthFactor} />
      </div>
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
        <span className="text-faint">{VENUE_LABEL[m.venue]}</span>
        {Number(p.suppliedUsd) > 0 && (
          <span>
            Lent <span className="num text-ink">{formatUsd(p.suppliedUsd)}</span> at <span className="text-up">{apy(m.supplyApy)}</span>
          </span>
        )}
        {Number(p.collateralUsd) > 0 && (
          <span>
            Collateral <span className="num text-ink">{formatUsd(p.collateralUsd)}</span> in {p.collateral.map((c) => c.ticker).join(", ")}
          </span>
        )}
        {Number(p.borrowedUsd) > 0 && (
          <span>
            Owed <span className="num text-ink">{formatUsd(p.borrowedUsd)}</span> at {apy(m.borrowApy)}
          </span>
        )}
      </div>
    </Tag>
  );
}

export function LendingActionRow({ a }: { a: LendingActionView }) {
  return (
    <div className="py-3">
      <div className="flex items-start justify-between gap-3">
        <p className={`text-sm ${a.status === "failed" ? "text-muted line-through" : ""}`}>{actionSentence(a)}</p>
        <span className="shrink-0 text-xs text-faint">{timeAgo(a.createdAt)}</span>
      </div>
      {a.reason && <p className="mt-1.5 rounded-lg bg-surface px-2.5 py-1.5 text-xs break-words whitespace-pre-wrap text-muted">{a.reason}</p>}
      {a.error && <p className="mt-1 text-xs text-down">{a.error}</p>}
      {a.txHash && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(a.txHash) && (
        <a href={`https://solscan.io/tx/${a.txHash}`} target="_blank" rel="noreferrer" className="mt-1 inline-block text-xs text-faint underline">
          View on Solscan
        </a>
      )}
    </div>
  );
}

/** A Max amount for display, rounded down to `decimals` places with trailing zeros dropped (USDC keeps cents). */
function maxShown(value: string, decimals: number): string {
  const n = Number(value);
  if (!(n > 0)) return "0";
  const f = 10 ** decimals;
  const down = (Math.floor(n * f) / f).toFixed(decimals);
  return decimals === 2 ? down : down.replace(/\.?0+$/, "");
}
