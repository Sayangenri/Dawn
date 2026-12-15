import { z } from "zod";
import { SOLANA_USDC } from "./chains";
import { STOCK_TOKENS, type StockToken } from "./stocks";

/**
 * Lending on Solana only. Earn on USDC through Kamino and Jupiter Lend, and borrow USDC against tokenized stocks
 * (xStocks) in Kamino's xStocks market. Every address here was read from mainnet on 2026-12-09.
 *
 * Kamino markets are pooled: one obligation per wallet per market holds every collateral and every debt, so a
 * borrow position is the whole obligation, with one health factor across all its collateral.
 */

export const KAMINO = {
  api: "https://api.kamino.finance",
  program: "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD",
  /** The main market (Kamino labels it "SOL/BTC Market"), where most USDC is supplied. */
  mainMarket: "7u3HeHxYDLhnCoErrtycNokbQYbWGzLs6JSDqGAv5PfF",
  mainUsdcReserve: "D6q6wuQSrifJKZYpR1M8R4YawnLDtDsMmWM1NbBmgJ59",
  /** Kamino's xStocks market: USDC lent against tokenized stocks. */
  xStocksMarket: "5wJeMrUYECGq41fxRESKALVcHnNX26TAWy4W98yULsua",
  xStocksUsdcReserve: "97zoywd8mPZsGTg8q1wdD2Wgkdrs2tqusp1Qqcxbyj7E",
} as const;

export const JUPITER_LEND = {
  /** Keyless, and rate-limited hard. The server uses `apiKeyed` with its Jupiter key when it has one. */
  api: "https://lite-api.jup.ag/lend/v1",
  apiKeyed: "https://api.jup.ag/lend/v1",
  program: "jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9",
  /** jlUSDC, the share token for USDC deposits. */
  usdcVault: "9BEcn9aPEmhSPbPQeFGjidRiEKki46fVQDyPpSQXPA2D",
} as const;

export type LendingVenue = "kamino_earn" | "jupiter_earn" | "kamino_borrow";
export const LENDING_VENUES: readonly LendingVenue[] = ["kamino_earn", "jupiter_earn", "kamino_borrow"];

/** One place to put USDC to work, or to borrow it. */
export interface LendingMarketDef {
  id: string;
  venue: LendingVenue;
  name: string;
  curator: string;
  /** The Kamino market, for Kamino venues. */
  market: string | null;
  /** The USDC reserve (Kamino) or vault (Jupiter Lend). */
  usdcReserve: string;
}

export const LENDING_MARKETS: readonly LendingMarketDef[] = [
  { id: "kamino-main-usdc", venue: "kamino_earn", name: "Kamino Main · USDC", curator: "Kamino", market: KAMINO.mainMarket, usdcReserve: KAMINO.mainUsdcReserve },
  { id: "kamino-xstocks-usdc", venue: "kamino_earn", name: "Kamino xStocks · USDC", curator: "Kamino", market: KAMINO.xStocksMarket, usdcReserve: KAMINO.xStocksUsdcReserve },
  { id: "jupiter-usdc", venue: "jupiter_earn", name: "Jupiter Lend · USDC", curator: "Jupiter", market: null, usdcReserve: JUPITER_LEND.usdcVault },
  { id: "kamino-xstocks-borrow", venue: "kamino_borrow", name: "Kamino xStocks · Borrow USDC", curator: "Kamino", market: KAMINO.xStocksMarket, usdcReserve: KAMINO.xStocksUsdcReserve },
];

export const BORROW_MARKET_ID = "kamino-xstocks-borrow";
export const LENDING_USDC_MINT = SOLANA_USDC;

export function lendingMarketDef(id: string): LendingMarketDef | undefined {
  return LENDING_MARKETS.find((m) => m.id === id);
}

/** Stocks that can be posted as collateral in the borrow market. */
export function collateralStocks(): StockToken[] {
  return STOCK_TOKENS.filter((t) => t.kaminoReserve !== null);
}

export interface CollateralOption {
  ticker: string;
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  reserve: string;
  /** USD per whole token, from Kamino's reserve. */
  priceUsd: number | null;
  /** Borrowing stops at this loan-to-value. */
  maxLtv: number;
  /** Liquidation starts at this loan-to-value. */
  liquidationLtv: number;
  /** More can be deposited until the reserve's cap is reached. */
  depositRoomQty: number | null;
}

export interface LendingMarketView {
  id: string;
  venue: LendingVenue;
  name: string;
  curator: string;
  /** Yearly rates, in percent. */
  supplyApy: number | null;
  borrowApy: number | null;
  totalSupplyUsd: number | null;
  totalBorrowUsd: number | null;
  /** What can be borrowed or withdrawn right now. */
  liquidityUsd: number | null;
  utilization: number | null;
  /** For the borrow market: what can be posted, with each one's limits. */
  collateral: CollateralOption[] | null;
}

export interface CollateralHolding {
  ticker: string;
  symbol: string;
  qty: string;
  usd: string | null;
}

export interface LendingPositionView {
  market: LendingMarketView;
  /** USDC earning in this market (earn venues), interest included. */
  suppliedUsd: string;
  /** Posted collateral (borrow market). */
  collateral: CollateralHolding[];
  collateralUsd: string;
  borrowedUsd: string;
  /** How much more can be borrowed while staying above the app's safety margin. */
  maxBorrowUsd: string | null;
  /** Debt over collateral value, as Kamino computes it (0..1). */
  ltv: number | null;
  /** Kamino's liquidation limit over the debt. Below 1, the position can be liquidated. */
  healthFactor: number | null;
}

export interface LendingSummaryView {
  positions: LendingPositionView[];
  totalSuppliedUsd: string;
  totalBorrowedUsd: string;
  totalCollateralUsd: string;
  walletUsdc: string;
  /** Stock tokens in the wallet that could be posted as collateral. */
  stocks: Array<{ ticker: string; symbol: string; qty: string; usd: string | null }>;
}

export const LENDING_ACTIONS = ["supply", "withdraw", "supply_collateral", "withdraw_collateral", "borrow", "repay"] as const;
export type LendingAction = (typeof LENDING_ACTIONS)[number];

export interface LendingActionView {
  id: string;
  action: LendingAction;
  venue: LendingVenue;
  marketId: string;
  marketName: string;
  /** USDC, or the stock token's symbol for collateral moves. */
  asset: string;
  amount: string;
  status: "pending" | "done" | "failed";
  txHash: string | null;
  /** An agent's public reason for it. */
  reason: string | null;
  error: string | null;
  createdAt: string;
}

const decimalString = z.string().regex(/^\d+(\.\d+)?$/, "Enter an amount.");
export const lendingActionSchema = z
  .object({
    marketId: z.string().min(3).max(80),
    action: z.enum(LENDING_ACTIONS),
    /** For collateral moves: which stock, by ticker ("NVDA") or symbol ("NVDAx"). */
    asset: z.string().min(1).max(20).optional(),
    /** USDC for supply, withdraw, borrow and repay; the stock token for collateral moves. */
    amount: decimalString.optional(),
    /** Everything: the whole balance, deposit or debt. */
    max: z.boolean().optional(),
  })
  .refine((v) => v.max || (v.amount && Number(v.amount) > 0), { message: "Enter an amount." })
  .refine((v) => !(v.action === "supply_collateral" || v.action === "withdraw_collateral") || !!v.asset, { message: "Pick which stock." });
export type LendingActionInput = z.infer<typeof lendingActionSchema>;

/**
 * Borrows and collateral withdrawals stop at this health factor. Kamino liquidates at 1.0, and stocks can gap
 * when markets open, so the app keeps a cushion that a normal day's move won't eat through.
 */
export const LENDING_MIN_HEALTH = 1.25;

/** Kamino's health: the liquidation limit (collateral times liquidation LTV) over the debt. Null with no debt. */
export function lendingHealthFactor(liquidationLimitUsd: number, borrowedUsd: number): number | null {
  if (borrowedUsd <= 0) return null;
  return liquidationLimitUsd / borrowedUsd;
}

/**
 * More USDC that can be borrowed: no more than Kamino's own limit (collateral times max LTV), and no further than
 * keeps the health factor at or above the app's minimum.
 */
export function lendingMaxBorrow(borrowLimitUsd: number, liquidationLimitUsd: number, borrowedUsd: number, minHealth = LENDING_MIN_HEALTH): number {
  return Math.max(0, Math.min(borrowLimitUsd, liquidationLimitUsd / minHealth) - borrowedUsd);
}

/**
 * How much of one collateral can come out while the health factor stays at or above the minimum, and while the
 * debt stays within Kamino's borrow limit.
 */
export function lendingMaxCollateralOut(
  heldQty: number,
  priceUsd: number,
  maxLtv: number,
  liquidationLtv: number,
  totals: { borrowLimitUsd: number; liquidationLimitUsd: number; borrowedUsd: number },
  minHealth = LENDING_MIN_HEALTH,
): number {
  if (totals.borrowedUsd <= 0) return heldQty;
  if (priceUsd <= 0 || liquidationLtv <= 0) return 0;
  const spareLiq = totals.liquidationLimitUsd - totals.borrowedUsd * minHealth;
  const spareBorrow = maxLtv > 0 ? totals.borrowLimitUsd - totals.borrowedUsd : Infinity;
  const byHealth = spareLiq / (priceUsd * liquidationLtv);
  const byLimit = maxLtv > 0 ? spareBorrow / (priceUsd * maxLtv) : Infinity;
  return Math.max(0, Math.min(heldQty, byHealth, byLimit));
}

/** Kamino's "scaled fraction" numbers are fixed point with 60 fractional bits. */
export function fromKaminoSf(sf: string | bigint): number {
  const v = typeof sf === "bigint" ? sf : BigInt(sf || "0");
  // Split to keep precision: whole part as a bigint, the remainder as a fraction.
  const whole = v >> 60n;
  const frac = Number(v & ((1n << 60n) - 1n)) / 2 ** 60;
  return Number(whole) + frac;
}
