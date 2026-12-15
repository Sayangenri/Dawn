import { randomUUID } from "node:crypto";
import {
  D,
  Decimal,
  JUPITER_LEND,
  KAMINO,
  LENDING_MARKETS,
  LENDING_MIN_HEALTH,
  LENDING_USDC_MINT,
  SOLANA_PROGRAMS,
  collateralStocks,
  fromKaminoSf,
  lendingHealthFactor,
  lendingMarketDef,
  lendingMaxBorrow,
  lendingMaxCollateralOut,
  stockToken,
  type LendingAction,
  type LendingActionInput,
  type LendingActionView,
  type LendingMarketDef,
  type LendingMarketView,
  type LendingPositionView,
  type LendingSummaryView,
  type LendingVenue,
  type StockToken,
} from "@dawn/core";
import { and, desc, eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { AppError, badRequest, conflict } from "../errors";
import { HttpError, fetchJson } from "../http";
import { logger } from "../logger";
import { notify } from "../notifications";
import { redis } from "../redis";
import { associatedTokenAddress, assertProgramsAllowed, decodeTransaction, feePayerOf, getAccounts, requiredSigners, simulateTransaction, simulationReason, tokenAccountAmount, tokenBalanceRaw } from "../solana";
import { ensureSolForTransaction } from "../trading/solana-gas";
import { isPaperMode, signerStatus } from "../trading/service";
import { loadSigningWallets, performServerStep, solanaSigningConfigured, type SigningWallets } from "../trading/signer";
import { jupiterLimiter } from "../jupiter-api";
import { borrowTokens, depositTokens, kaminoReserveStates, type KaminoReserveState } from "./kamino-reserve";
import { jupiterLendApi, kaminoReserve, lendingMarkets, reservePriceUsd } from "./markets";

/**
 * Lending on Solana: USDC earns in Kamino or Jupiter Lend, and USDC is borrowed against xStocks in Kamino's xStocks
 * market. The venues build each transaction (Kamino's transaction API, Jupiter Lend's API); before the wallet signs,
 * the app decodes it, checks it only calls the lending programs, and simulates it to confirm the money moves the
 * way the request says, so a venue's API can never redirect funds.
 */

type Row = typeof schema.lendingActions.$inferSelect;
const USDC_DECIMALS = 6;

/** Programs a lending transaction may call at the top level. */
const LENDING_PROGRAMS = [
  SOLANA_PROGRAMS.computeBudget,
  SOLANA_PROGRAMS.system,
  SOLANA_PROGRAMS.associatedToken,
  SOLANA_PROGRAMS.token,
  SOLANA_PROGRAMS.token2022,
  SOLANA_PROGRAMS.kaminoLend,
  SOLANA_PROGRAMS.kaminoFarms,
  SOLANA_PROGRAMS.jupiterLend,
  SOLANA_PROGRAMS.addressLookupTable,
] as const;

const VENUE_ACTIONS: Record<LendingVenue, readonly LendingAction[]> = {
  kamino_earn: ["supply", "withdraw"],
  jupiter_earn: ["supply", "withdraw"],
  kamino_borrow: ["supply_collateral", "withdraw_collateral", "borrow", "repay"],
};

function toView(row: Row): LendingActionView {
  return {
    id: row.id,
    action: row.action,
    venue: row.venue as LendingVenue,
    marketId: row.marketId,
    marketName: row.marketName,
    asset: row.asset,
    amount: D(row.amount).toFixed(),
    status: row.status,
    txHash: row.txHash,
    reason: row.agentReason,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listLendingActions(userId: string, limit = 50): Promise<LendingActionView[]> {
  const rows = await db().select().from(schema.lendingActions).where(eq(schema.lendingActions.userId, userId)).orderBy(desc(schema.lendingActions.createdAt)).limit(limit);
  return rows.map(toView);
}

// ---- Reading positions ----

interface KaminoObligation {
  obligationAddress: string;
  obligationTag?: number;
  state: {
    deposits: Array<{ depositReserve: string; depositedAmount: string; marketValueSf: string }>;
    borrows: Array<{ borrowReserve: string; borrowedAmountSf: string; marketValueSf: string; cumulativeBorrowRateBsf?: { value: string[] } }>;
  };
  refreshedStats: {
    borrowLimit: string;
    borrowLiquidationLimit: string;
    userTotalBorrow: string;
    userTotalBorrowBorrowFactorAdjusted: string;
    userTotalDeposit: string;
    loanToValue: string;
  };
}

const EMPTY = "11111111111111111111111111111111";

/** The wallet's plain (vanilla) obligation in a market, the one Kamino's transaction API uses. Null if none yet. */
async function obligationOf(market: string, wallet: string): Promise<KaminoObligation | null> {
  try {
    const rows = await fetchJson<KaminoObligation[] | null>(`${KAMINO.api}/kamino-market/${market}/users/${wallet}/obligations?env=mainnet-beta`, { timeoutMs: 8_000, retries: 1 });
    if (!rows?.length) return null;
    return rows.find((o) => (o.obligationTag ?? 0) === 0) ?? rows[0]!;
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return null;
    throw err;
  }
}

type Reserves = Map<string, KaminoReserveState>;

/**
 * Kamino refuses a withdrawal that leaves less than a sliver of value behind (NetValueRemainingTooSmall): on
 * 2026-12-15 leaving $0.0001 failed and $0.01 passed. Withdrawals that would leave less than this take everything.
 */
const KAMINO_MIN_REMAINING_USD = 0.01;

/**
 * What to ask Kamino for to empty a deposit: a little more than is there. Kamino caps a withdrawal at the deposit,
 * so this takes all of it, including interest accrued since it was read, and leaves nothing behind.
 */
function askForAll(qty: Decimal): Decimal {
  return qty.mul(1.001).add(0.01);
}

/**
 * Whole tokens deposited in one reserve, converted at the reserve's current rate. The obligation's own mark is only
 * a fallback: it's as old as the obligation's last refresh, and reads 0 right after a first deposit.
 */
function depositQty(o: KaminoObligation | null, reserve: string, reserves: Reserves, priceUsd: number | null = null): number {
  const d = o?.state.deposits.find((x) => x.depositReserve === reserve && x.depositReserve !== EMPTY);
  if (!d) return 0;
  const r = reserves.get(reserve);
  if (r) return depositTokens(d.depositedAmount, r);
  const price = priceUsd ?? 0;
  return price > 0 ? fromKaminoSf(d.marketValueSf) / price : 0;
}
function depositUsd(o: KaminoObligation | null, reserve: string, reserves: Reserves): number {
  const r = reserves.get(reserve);
  if (r) return depositQty(o, reserve, reserves) * r.priceUsd;
  const d = o?.state.deposits.find((x) => x.depositReserve === reserve && x.depositReserve !== EMPTY);
  return d ? fromKaminoSf(d.marketValueSf) : 0;
}

/** Whole tokens owed to one reserve, interest included, or the obligation's own (possibly stale) mark as a fallback. */
function borrowQty(o: KaminoObligation | null, reserve: string, reserves: Reserves, priceUsd: number): number {
  const b = o?.state.borrows.find((x) => x.borrowReserve === reserve && x.borrowReserve !== EMPTY);
  if (!b) return 0;
  const r = reserves.get(reserve);
  if (r) return borrowTokens(b.borrowedAmountSf, limbs(b.cumulativeBorrowRateBsf?.value), r);
  return priceUsd > 0 ? fromKaminoSf(b.marketValueSf) / priceUsd : 0;
}
function borrowUsd(o: KaminoObligation | null, reserve: string, reserves: Reserves): number {
  const r = reserves.get(reserve);
  if (r) return borrowQty(o, reserve, reserves, r.priceUsd) * r.priceUsd;
  const b = o?.state.borrows.find((x) => x.borrowReserve === reserve && x.borrowReserve !== EMPTY);
  return b ? fromKaminoSf(b.marketValueSf) : 0;
}

/** A 256-bit number sent as four little-endian 64-bit limbs. */
function limbs(value: string[] | undefined): bigint {
  return (value ?? []).reduce((acc, v, k) => acc | (BigInt(v || "0") << BigInt(64 * k)), 0n);
}

/** Every reserve the wallet has a deposit or debt in, across its obligations. */
function reservesIn(obligations: Iterable<KaminoObligation | null>): string[] {
  const out: string[] = [];
  for (const o of obligations) {
    for (const d of o?.state.deposits ?? []) if (d.depositReserve !== EMPTY && d.depositedAmount !== "0") out.push(d.depositReserve);
    for (const b of o?.state.borrows ?? []) if (b.borrowReserve !== EMPTY && b.borrowedAmountSf !== "0") out.push(b.borrowReserve);
  }
  return out;
}

interface ObligationTotals {
  borrowLimitUsd: number;
  liquidationLimitUsd: number;
  borrowedUsd: number;
  ltv: number | null;
}

function totalsOf(o: KaminoObligation | null): ObligationTotals {
  if (!o) return { borrowLimitUsd: 0, liquidationLimitUsd: 0, borrowedUsd: 0, ltv: null };
  const s = o.refreshedStats;
  return {
    borrowLimitUsd: Number(s.borrowLimit) || 0,
    liquidationLimitUsd: Number(s.borrowLiquidationLimit) || 0,
    // Kamino measures limits against the borrow-factor-adjusted debt, which is never below the plain debt.
    borrowedUsd: Math.max(Number(s.userTotalBorrowBorrowFactorAdjusted) || 0, Number(s.userTotalBorrow) || 0),
    ltv: Number.isFinite(Number(s.loanToValue)) ? Number(s.loanToValue) : null,
  };
}

interface WalletState {
  wallet: string;
  markets: LendingMarketView[];
  obligations: Map<string, KaminoObligation | null>;
  /** Current state of every Kamino reserve the wallet is in, for valuing its positions. */
  reserves: Reserves;
  jupiter: { shares: bigint; assets: bigint } | null;
  walletUsdc: bigint;
  stockBalances: Map<string, bigint>;
}

async function walletState(wallet: string): Promise<WalletState> {
  const kaminoMarkets = [...new Set(LENDING_MARKETS.filter((m) => m.market).map((m) => m.market!))];
  const [markets, obligations, jupiter, usdcBal, stocks] = await Promise.all([
    lendingMarkets(),
    Promise.all(kaminoMarkets.map(async (m) => [m, await obligationOf(m, wallet)] as const)),
    jupiterLimiter()
      .acquire()
      .then(() => fetchJson<Array<{ token: { address: string }; shares: string; underlyingAssets: string }>>(`${jupiterLendApi().base}/earn/positions?users=${wallet}`, { headers: jupiterLendApi().headers, timeoutMs: 8_000, retries: 1 }))
      .then((rows) => {
        const r = rows.find((x) => x.token.address === JUPITER_LEND.usdcVault);
        return r ? { shares: BigInt(r.shares || "0"), assets: BigInt(r.underlyingAssets || "0") } : { shares: 0n, assets: 0n };
      })
      .catch((err) => {
        logger.warn({ err: err instanceof Error ? err.message.slice(0, 200) : err }, "jupiter lend positions unavailable");
        return null;
      }),
    tokenBalanceRaw(wallet, LENDING_USDC_MINT),
    Promise.all(collateralStocks().map(async (s) => [s.address, (await tokenBalanceRaw(wallet, s.address).catch(() => ({ raw: 0n }))).raw] as const)),
  ]);
  const byMarket = new Map(obligations);
  const inUse = reservesIn(byMarket.values());
  const reserves = inUse.length
    ? await kaminoReserveStates(inUse).catch((err) => {
        logger.warn({ err: err instanceof Error ? err.message.slice(0, 200) : err }, "Kamino reserves unreadable; using the obligation's own marks");
        return new Map() as Reserves;
      })
    : (new Map() as Reserves);
  return { wallet, markets, obligations: byMarket, reserves, jupiter, walletUsdc: usdcBal.raw, stockBalances: new Map(stocks) };
}

function positionsOf(st: WalletState): LendingPositionView[] {
  const out: LendingPositionView[] = [];
  for (const market of st.markets) {
    const def = lendingMarketDef(market.id)!;
    const blank = { suppliedUsd: "0", collateral: [], collateralUsd: "0", borrowedUsd: "0", maxBorrowUsd: null, ltv: null, healthFactor: null };
    if (def.venue === "jupiter_earn") {
      const assets = st.jupiter?.assets ?? 0n;
      if (assets > 0n) out.push({ market, ...blank, suppliedUsd: D(assets.toString()).div(1e6).toFixed(6) });
      continue;
    }
    const o = st.obligations.get(def.market!) ?? null;
    if (def.venue === "kamino_earn") {
      const supplied = depositUsd(o, def.usdcReserve, st.reserves);
      if (supplied > 0) out.push({ market, ...blank, suppliedUsd: supplied.toFixed(6) });
      continue;
    }
    // The borrow position: every stock posted in the xStocks obligation, and its USDC debt.
    const collateral = (market.collateral ?? []).flatMap((c) => {
      const qty = depositQty(o, c.reserve, st.reserves, c.priceUsd);
      if (qty <= 0) return [];
      const price = c.priceUsd ?? st.reserves.get(c.reserve)?.priceUsd ?? 0;
      return [{ ticker: c.ticker, symbol: c.symbol, qty: qty.toFixed(8), usd: (qty * price).toFixed(2) }];
    });
    const collateralUsd = collateral.reduce((s, c) => s + Number(c.usd), 0);
    const borrowed = borrowUsd(o, def.usdcReserve, st.reserves);
    if (collateralUsd <= 0 && borrowed <= 0) continue;
    const t = totalsOf(o);
    out.push({
      market,
      suppliedUsd: "0",
      collateral,
      collateralUsd: collateralUsd.toFixed(2),
      borrowedUsd: borrowed.toFixed(6),
      maxBorrowUsd: lendingMaxBorrow(t.borrowLimitUsd, t.liquidationLimitUsd, t.borrowedUsd).toFixed(2),
      ltv: t.ltv,
      healthFactor: lendingHealthFactor(t.liquidationLimitUsd, t.borrowedUsd),
    });
  }
  return out;
}

export async function lendingSummaryFor(wallet: string): Promise<LendingSummaryView> {
  const st = await walletState(wallet);
  const positions = positionsOf(st);
  const borrowMarket = st.markets.find((m) => m.venue === "kamino_borrow");
  const stocks = collateralStocks().flatMap((s) => {
    const raw = st.stockBalances.get(s.address) ?? 0n;
    if (raw <= 0n) return [];
    const qty = D(raw.toString()).div(D(10).pow(s.decimals));
    const price = borrowMarket?.collateral?.find((c) => c.address === s.address)?.priceUsd ?? null;
    return [{ ticker: s.ticker, symbol: s.symbol, qty: qty.toFixed(), usd: price ? qty.mul(price).toFixed(2) : null }];
  });
  const sum = (f: (p: LendingPositionView) => string) => positions.reduce((s, p) => s.add(f(p)), D(0)).toFixed(2);
  return {
    positions,
    totalSuppliedUsd: sum((p) => p.suppliedUsd),
    totalBorrowedUsd: sum((p) => p.borrowedUsd),
    totalCollateralUsd: sum((p) => p.collateralUsd),
    walletUsdc: D(st.walletUsdc.toString()).div(1e6).toFixed(6),
    stocks,
  };
}

export async function lendingSummary(userId: string): Promise<LendingSummaryView> {
  const wallets = await loadSigningWallets(userId);
  if (!wallets.solanaAddress) throw conflict("wallet_not_ready", "Your Solana wallet isn't ready yet.");
  return lendingSummaryFor(wallets.solanaAddress);
}

// ---- Planning a move ----

export interface Plan {
  def: LendingMarketDef;
  venue: LendingVenue;
  marketName: string;
  asset: string;
  /** Human amount, as recorded. */
  amount: string;
  /** Builds the venue's transaction; called right before signing so its blockhash is fresh. */
  build: () => Promise<string>;
  /** The token account whose balance must move, and how far: at most `raw` out, or at least `raw` in. */
  watch: { mint: string; tokenProgram: string; direction: "out" | "in"; raw: bigint };
  label: string;
}

const floorTo = (v: Decimal.Value, dp: number) => D(v).toDecimalPlaces(dp, Decimal.ROUND_DOWN);
const toRaw = (v: Decimal, dp: number) => BigInt(v.mul(D(10).pow(dp)).toFixed(0, Decimal.ROUND_DOWN));

function stockFor(asset: string | undefined): StockToken {
  const s = asset ? (stockToken(asset) ?? collateralStocks().find((t) => t.ticker.toUpperCase() === asset.toUpperCase() || t.symbol.toUpperCase() === asset.toUpperCase())) : undefined;
  if (!s || !s.kaminoReserve) throw badRequest("unknown_asset", "That stock can't be posted as collateral here.");
  return s;
}

async function ktx(action: "deposit" | "withdraw" | "borrow" | "repay", body: { wallet: string; market: string; reserve: string; amount: string }): Promise<string> {
  const res = await fetchJson<{ transaction?: string }>(`${KAMINO.api}/ktx/klend/${action}`, { method: "POST", body, timeoutMs: 15_000 });
  if (!res.transaction) throw new Error("Kamino returned no transaction.");
  return res.transaction;
}

async function jupiterLendTx(path: "deposit" | "withdraw" | "redeem", body: Record<string, string>): Promise<string> {
  const { base, headers } = jupiterLendApi();
  await jupiterLimiter().acquire();
  const res = await fetchJson<{ transaction?: string }>(`${base}/earn/${path}`, { method: "POST", headers, body, timeoutMs: 15_000, retries: 2, retryOn: [429] });
  if (!res.transaction) throw new Error("Jupiter Lend returned no transaction.");
  return res.transaction;
}

/** Exported for the dry run, which builds the same transactions without sending them. */
export async function planAction(wallet: string, input: LendingActionInput): Promise<Plan> {
  const def = lendingMarketDef(input.marketId);
  if (!def) throw badRequest("unknown_market", "That lending market isn't offered here.");
  if (!VENUE_ACTIONS[def.venue].includes(input.action)) throw badRequest("unsupported", `${def.name} doesn't do that. ${def.venue === "kamino_borrow" ? "Post stocks, borrow and repay here." : "Lend and withdraw USDC here."}`);
  const st = await walletState(wallet);
  const market = st.markets.find((m) => m.id === def.id)!;
  const walletUsdc = D(st.walletUsdc.toString()).div(1e6);
  const usdcWatch = (direction: "in" | "out", amount: Decimal) => ({ mint: LENDING_USDC_MINT, tokenProgram: SOLANA_PROGRAMS.token, direction, raw: toRaw(amount, USDC_DECIMALS) });
  const requested = input.amount ? D(input.amount) : D(0);

  if (def.venue === "jupiter_earn") {
    if (input.action === "supply") {
      const amount = floorTo(input.max ? walletUsdc : requested, USDC_DECIMALS);
      if (amount.lte(0)) throw badRequest("amount_too_small", "There's no USDC in your wallet to lend.");
      if (amount.gt(walletUsdc)) throw conflict("insufficient_balance", `You have $${walletUsdc.toFixed(2)} USDC.`);
      return { def, venue: def.venue, marketName: def.name, asset: "USDC", amount: amount.toFixed(), label: "Lend USDC", watch: usdcWatch("out", amount), build: () => jupiterLendTx("deposit", { asset: LENDING_USDC_MINT, signer: wallet, amount: toRaw(amount, USDC_DECIMALS).toString() }) };
    }
    if (!st.jupiter) throw new AppError(503, "venue_unavailable", "Jupiter Lend isn't answering right now. Try again shortly.");
    const heldUsd = D(st.jupiter.assets.toString()).div(1e6);
    if (input.max) {
      if (st.jupiter.shares <= 0n) throw badRequest("nothing_supplied", "You have nothing in Jupiter Lend.");
      // Redeeming every share leaves no dust behind, unlike withdrawing a USDC amount that keeps growing.
      const shares = st.jupiter.shares.toString();
      return { def, venue: def.venue, marketName: def.name, asset: "USDC", amount: heldUsd.toFixed(6), label: "Withdraw USDC", watch: usdcWatch("in", heldUsd.mul(0.995)), build: () => jupiterLendTx("redeem", { asset: LENDING_USDC_MINT, signer: wallet, shares }) };
    }
    const amount = floorTo(requested, USDC_DECIMALS);
    if (amount.lte(0)) throw badRequest("amount_too_small", "Enter an amount.");
    if (amount.gt(heldUsd)) throw conflict("insufficient_balance", `You have $${heldUsd.toFixed(2)} in Jupiter Lend.`);
    return { def, venue: def.venue, marketName: def.name, asset: "USDC", amount: amount.toFixed(), label: "Withdraw USDC", watch: usdcWatch("in", amount.mul(0.999)), build: () => jupiterLendTx("withdraw", { asset: LENDING_USDC_MINT, signer: wallet, amount: toRaw(amount, USDC_DECIMALS).toString() }) };
  }

  const o = st.obligations.get(def.market!) ?? null;
  const t = totalsOf(o);
  const usdcPrice = reservePriceUsd(await kaminoReserve(def.market!, def.usdcReserve).catch(() => undefined)) ?? 1;
  const kamino = (action: Parameters<typeof ktx>[0], reserve: string, amount: Decimal, dp: number) => () => ktx(action, { wallet, market: def.market!, reserve, amount: amount.toFixed(dp, Decimal.ROUND_DOWN) });

  switch (input.action) {
    case "supply": {
      const amount = floorTo(input.max ? walletUsdc : requested, USDC_DECIMALS);
      if (amount.lte(0)) throw badRequest("amount_too_small", "There's no USDC in your wallet to lend.");
      if (amount.gt(walletUsdc)) throw conflict("insufficient_balance", `You have $${walletUsdc.toFixed(2)} USDC.`);
      return { def, venue: def.venue, marketName: def.name, asset: "USDC", amount: amount.toFixed(), label: "Lend USDC", watch: usdcWatch("out", amount), build: kamino("deposit", def.usdcReserve, amount, USDC_DECIMALS) };
    }
    case "withdraw": {
      const suppliedQty = D(depositQty(o, def.usdcReserve, st.reserves, usdcPrice));
      if (suppliedQty.lte(0)) throw badRequest("nothing_supplied", `You have nothing lent in ${def.name}.`);
      // Kamino refuses a withdrawal that leaves a sliver behind, so Max, or anything that close to it, takes it all.
      const all = input.max || suppliedQty.sub(requested).lt(KAMINO_MIN_REMAINING_USD / usdcPrice);
      const amount = floorTo(all ? suppliedQty : requested, USDC_DECIMALS);
      if (amount.lte(0)) throw badRequest("amount_too_small", "Enter an amount.");
      if (!all && amount.gt(suppliedQty)) throw conflict("insufficient_balance", `You have $${suppliedQty.toFixed(2)} in ${def.name}.`);
      if (market.liquidityUsd !== null && amount.gt(market.liquidityUsd)) throw conflict("no_liquidity", `${def.name} only has $${market.liquidityUsd.toFixed(0)} free to withdraw right now.`);
      // USDC lent in the xStocks market also backs any loan there; taking it out can't push the loan past the app's limit.
      if (t.borrowedUsd > 0 && (t.liquidationLimitUsd - amount.toNumber()) / t.borrowedUsd < LENDING_MIN_HEALTH) {
        throw conflict("unsafe", "That USDC is also backing your loan in this market. Repay some first.");
      }
      return { def, venue: def.venue, marketName: def.name, asset: "USDC", amount: amount.toFixed(), label: "Withdraw USDC", watch: usdcWatch("in", amount.mul(0.999)), build: kamino("withdraw", def.usdcReserve, all ? askForAll(suppliedQty) : amount, USDC_DECIMALS) };
    }
    case "supply_collateral": {
      const stock = stockFor(input.asset);
      const option = market.collateral?.find((c) => c.address === stock.address);
      if (!option) throw conflict("unavailable", `${stock.symbol} can't be posted right now: Kamino's terms for it aren't available.`);
      const heldRaw = st.stockBalances.get(stock.address) ?? 0n;
      const held = D(heldRaw.toString()).div(D(10).pow(stock.decimals));
      const amount = floorTo(input.max ? held : requested, stock.decimals);
      if (amount.lte(0)) throw badRequest("amount_too_small", `There's no ${stock.symbol} in your wallet.`);
      if (amount.gt(held)) throw conflict("insufficient_balance", `You have ${held.toFixed()} ${stock.symbol}.`);
      return { def, venue: def.venue, marketName: def.name, asset: stock.symbol, amount: amount.toFixed(), label: `Post ${stock.symbol}`, watch: { mint: stock.address, tokenProgram: SOLANA_PROGRAMS.token2022, direction: "out", raw: toRaw(amount, stock.decimals) }, build: kamino("deposit", stock.kaminoReserve!, amount, stock.decimals) };
    }
    case "withdraw_collateral": {
      const stock = stockFor(input.asset);
      const option = market.collateral?.find((c) => c.address === stock.address);
      const posted = option?.priceUsd ? depositQty(o, stock.kaminoReserve!, st.reserves, option.priceUsd) : 0;
      if (!option?.priceUsd || posted <= 0) throw badRequest("nothing_posted", `You have no ${stock.symbol} posted.`);
      const room = lendingMaxCollateralOut(posted, option.priceUsd, option.maxLtv, option.liquidationLtv, t);
      // With no loan it can all come out, and Kamino refuses a withdrawal that leaves a sliver, so near-all takes all.
      const all = t.borrowedUsd <= 0 && (input.max || (posted - requested.toNumber()) * option.priceUsd < KAMINO_MIN_REMAINING_USD);
      const amount = floorTo(all ? posted : input.max ? room * 0.995 : requested, stock.decimals);
      if (amount.lte(0)) throw conflict("unsafe", "None of it can come out while the loan is this size. Repay some first.");
      if (!all && amount.gt(room)) throw conflict("unsafe", `At most ${room.toFixed(4)} ${stock.symbol} can come out while keeping the loan safe.`);
      return { def, venue: def.venue, marketName: def.name, asset: stock.symbol, amount: amount.toFixed(), label: `Take back ${stock.symbol}`, watch: { mint: stock.address, tokenProgram: SOLANA_PROGRAMS.token2022, direction: "in", raw: toRaw(amount.mul(0.999), stock.decimals) }, build: kamino("withdraw", stock.kaminoReserve!, all ? askForAll(D(posted)) : amount, stock.decimals) };
    }
    case "borrow": {
      const room = lendingMaxBorrow(t.borrowLimitUsd, t.liquidationLimitUsd, t.borrowedUsd) / usdcPrice;
      const amount = floorTo(input.max ? room * 0.995 : requested, USDC_DECIMALS);
      if (amount.lte(0)) throw conflict("unsafe", "Post some stock as collateral first.");
      if (amount.gt(room)) throw conflict("unsafe", `You can borrow up to $${room.toFixed(2)} while keeping a safe margin.`);
      if (market.liquidityUsd !== null && amount.gt(market.liquidityUsd)) throw conflict("no_liquidity", `${def.name} only has $${market.liquidityUsd.toFixed(0)} free to borrow right now.`);
      return { def, venue: def.venue, marketName: def.name, asset: "USDC", amount: amount.toFixed(), label: "Borrow USDC", watch: usdcWatch("in", amount.mul(0.999)), build: kamino("borrow", def.usdcReserve, amount, USDC_DECIMALS) };
    }
    case "repay": {
      const debt = D(borrowQty(o, def.usdcReserve, st.reserves, usdcPrice));
      if (debt.lte(0)) throw badRequest("no_debt", "There's no loan to repay.");
      // Repaying everything asks for a little more than the debt read a moment ago; Kamino only takes what's owed.
      const want = input.max ? debt.mul(1.001).add(0.01) : requested;
      const amount = floorTo(Decimal.min(want, walletUsdc), USDC_DECIMALS);
      if (amount.lte(0)) throw conflict("insufficient_balance", "There's no USDC in your wallet to repay with.");
      if (!input.max && amount.lt(floorTo(want, USDC_DECIMALS))) throw conflict("insufficient_balance", `You have $${walletUsdc.toFixed(2)} USDC.`);
      return { def, venue: def.venue, marketName: def.name, asset: "USDC", amount: Decimal.min(amount, debt).toFixed(6), label: "Repay USDC", watch: usdcWatch("out", amount), build: kamino("repay", def.usdcReserve, amount, USDC_DECIMALS) };
    }
  }
  throw badRequest("unsupported", "That isn't a lending move.");
}

/**
 * Checks a venue-built transaction before the wallet signs it: only the wallet signs and pays, only lending programs
 * are called, and a simulation moves the token the right way by the right amount. Tops the wallet up with SOL first
 * if the network fee or account rent would otherwise make it fail.
 */
async function checkTransaction(userId: string, wallet: string, base64: string, plan: Plan): Promise<void> {
  const tx = decodeTransaction(base64);
  if (feePayerOf(tx) !== wallet) throw new Error("Refusing to sign: the lending transaction is paid for by another account.");
  const signers = requiredSigners(tx);
  if (signers.length !== 1 || signers[0] !== wallet) throw new Error("Refusing to sign: the lending transaction needs other signers.");
  assertProgramsAllowed(tx, LENDING_PROGRAMS, "lending");
  await ensureSolForTransaction({ userId, address: wallet, transactionBase64: base64, purpose: `lending:${plan.label}` });
  const account = await associatedTokenAddress(wallet, plan.watch.mint, plan.watch.tokenProgram);
  const [before] = await getAccounts([account]);
  const sim = await simulateTransaction(base64, [account]);
  if (sim.err) throw new AppError(422, "would_fail", `This wouldn't go through: ${simulationReason(sim)}`);
  const delta = tokenAccountAmount(sim.after[0]) - tokenAccountAmount(before);
  const ok = plan.watch.direction === "out" ? delta < 0n && -delta <= plan.watch.raw : delta >= plan.watch.raw;
  if (!ok) {
    logger.error({ userId, label: plan.label, delta: String(delta), expected: String(plan.watch.raw), direction: plan.watch.direction }, "ALERT: a lending transaction didn't move funds as requested");
    throw new Error("Refusing to sign: the lending transaction doesn't move your funds the way the request says.");
  }
}

async function withLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const key = `lending:lock:${userId}`;
  if (!(await redis().set(key, "1", "EX", 180, "NX"))) throw conflict("busy", "Another lending move is still going through. Give it a moment.");
  try {
    return await fn();
  } finally {
    await redis().del(key);
  }
}

function friendlyError(err: unknown): string {
  if (err instanceof AppError) return err.message;
  if (err instanceof HttpError) return err.status === 429 ? "The lending venue is busy. Try again in a moment." : "The lending venue couldn't build this move right now.";
  const message = err instanceof Error ? err.message : String(err);
  if (/policy_violation/.test(message)) {
    logger.error({ err: message.slice(0, 200) }, "ALERT: the signer policy refused a lending action");
    return "This action isn't allowed for your wallet right now. Nothing was sent, and your funds are safe.";
  }
  if (/Refusing to sign/.test(message)) return "The venue's transaction didn't match the request, so nothing was signed. Your funds are safe.";
  if (/insufficient liquidity/i.test(message)) return "The market doesn't have that much USDC free right now.";
  if (/insufficient/i.test(message)) return "Not enough balance for this.";
  return message.length < 160 ? message : "The lending move couldn't be completed.";
}

function actionLine(a: LendingActionView): string {
  const amount = a.asset === "USDC" ? `$${D(a.amount).toFixed(2)}` : `${D(a.amount).toDecimalPlaces(6).toFixed()} ${a.asset}`;
  const verb = { supply: "Lent", withdraw: "Withdrew", supply_collateral: "Posted", withdraw_collateral: "Took back", borrow: "Borrowed", repay: "Repaid" }[a.action];
  const prep = a.action === "borrow" || a.action === "withdraw" || a.action === "withdraw_collateral" ? "from" : "in";
  return `${verb} ${amount} ${prep} ${a.marketName}`;
}

/** A lending note for the person, or for an agent's owner, who also gets it as a push. */
async function notifyLending(userId: string, message: string, push: boolean) {
  try {
    const user = await db().query.users.findFirst({ where: eq(schema.users.id, userId) });
    if (!user) return;
    const owner = user.agentOwnerId;
    await notify(owner ?? userId, { type: "lending_update", message: owner ? `${user.username}: ${message}` : message, actorId: owner ? user.id : null, link: "/lend" }, { push: push || !!owner });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : err }, "lending notification failed");
  }
}

/** A loan is flagged once its health factor falls under this, a little above where borrowing stops. */
const HEALTH_WARN = 1.15;
const HEALTH_WARN_EVERY_S = 6 * 3600;

/**
 * Worker: warns anyone whose stock-backed loan is getting close to liquidation, at most every six hours per loan.
 * Kamino liquidates at a health factor of 1.0, and stocks can gap at the open, so the warning comes early.
 */
export async function watchLoanHealth(): Promise<number> {
  const borrowers = await db()
    .selectDistinct({ userId: schema.lendingActions.userId })
    .from(schema.lendingActions)
    .where(and(eq(schema.lendingActions.action, "borrow"), eq(schema.lendingActions.status, "done")));
  let warned = 0;
  for (const { userId } of borrowers) {
    const summary = await lendingSummary(userId).catch(() => null);
    for (const p of summary?.positions ?? []) {
      if (p.healthFactor === null || D(p.borrowedUsd).lte(0) || p.healthFactor >= HEALTH_WARN) continue;
      const key = `lending:health-warned:${userId}:${p.market.id}`;
      if (!(await redis().set(key, "1", "EX", HEALTH_WARN_EVERY_S, "NX"))) continue;
      await notifyLending(userId, `Your ${p.market.name} loan is close to liquidation: health ${p.healthFactor.toFixed(2)}, liquidated at 1.00. Repay some or add collateral.`, true);
      warned += 1;
    }
  }
  return warned;
}

async function liveWallets(userId: string): Promise<SigningWallets> {
  if (isPaperMode()) throw conflict("live_only", "Lending works with real USDC only, so it's off in paper mode.");
  if (!solanaSigningConfigured() || !(await signerStatus(userId)).active) throw conflict("needs_one_tap", "Turn on one-tap trading first, so lending moves can be signed for you.");
  const wallets = await loadSigningWallets(userId);
  if (!wallets.solanaAddress || !wallets.solanaWalletId) throw conflict("wallet_not_ready", "Your Solana wallet isn't ready yet.");
  return wallets;
}

/** Runs one lending move from the user's own Solana wallet. */
export async function performLendingAction(userId: string, input: LendingActionInput, opts: { agentReason?: string } = {}): Promise<LendingActionView> {
  const wallets = await liveWallets(userId);
  const wallet = wallets.solanaAddress!;
  return withLock(userId, async () => {
    const plan = await planAction(wallet, input);
    const [row] = await db()
      .insert(schema.lendingActions)
      .values({ userId, venue: plan.venue, marketId: input.marketId, marketName: plan.marketName, action: input.action, asset: plan.asset, amount: plan.amount, agentReason: opts.agentReason ?? null })
      .returning();
    let txHash: string | null = null;
    try {
      const transactionBase64 = await plan.build();
      await checkTransaction(userId, wallet, transactionBase64, plan);
      const result = await performServerStep(wallets, { id: "lend", kind: "svm_tx", chain: "solana", label: plan.label, transactionBase64, broadcast: true, sponsor: true }, { userId, tradeId: randomUUID() });
      txHash = result.txHash ?? null;
      const [done] = await db().update(schema.lendingActions).set({ status: "done", txHash }).where(eq(schema.lendingActions.id, row!.id)).returning();
      await db().insert(schema.auditLog).values({ userId, action: `lending_${input.action}`, detail: { id: row!.id, market: input.marketId, amount: plan.amount, asset: plan.asset, tx: txHash } });
      const view = toView(done!);
      await notifyLending(userId, `${actionLine(view)}.`, false);
      return view;
    } catch (err) {
      const message = friendlyError(err);
      logger.warn({ userId, action: input.action, err: err instanceof Error ? err.message.slice(0, 300) : err }, "lending action failed");
      const [failed] = await db().update(schema.lendingActions).set({ status: "failed", error: message, txHash }).where(eq(schema.lendingActions.id, row!.id)).returning();
      return toView(failed!);
    }
  });
}

/** Checks a move without sending it: the same balance and safety checks, and what it would do. */
export async function previewLendingAction(userId: string, input: LendingActionInput): Promise<{ asset: string; amount: string; steps: string[] }> {
  const wallets = await loadSigningWallets(userId);
  if (!wallets.solanaAddress) throw conflict("wallet_not_ready", "Your Solana wallet isn't ready yet.");
  const plan = await planAction(wallets.solanaAddress, input);
  return { asset: plan.asset, amount: plan.amount, steps: [plan.label] };
}
