import { randomUUID } from "node:crypto";
import {
  PERP_MARGIN_CUSHION,
  D,
  PACIFICA,
  perpLiquidationPrice,
  perpOrderProblem,
  perpPnlUsd,
  roundToLot,
  roundToTick,
  type PerpAccountView,
  type PerpMarketView,
  type PerpOpenInput,
  type PerpPositionView,
  type PerpSide,
} from "@dawn/core";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { db, schema } from "../db/client";
import { env } from "../env";
import { AppError, badRequest, conflict, notFound } from "../errors";
import { logger } from "../logger";
import { notify } from "../notifications";
import { redis } from "../redis";
import { isPaperMode, signerStatus, usdcBalance } from "../trading/service";
import { loadSigningWallets, performServerStep, solanaSigningConfigured, type SigningWallets } from "../trading/signer";
import { perpMarket, perpPrice } from "./markets";
import {
  PACIFICA_CODES,
  PacificaError,
  buildPacificaDeposit,
  pacificaAccount,
  pacificaFills,
  pacificaOpenOrders,
  pacificaPositions,
  pacificaSigned,
  type PacificaFill,
  type PacificaPosition,
} from "./pacifica";

/**
 * Perps on Pacifica. Each person's Pacifica account is their own Solana wallet: USDC is deposited into it on-chain
 * when a position needs margin, and orders are requests that wallet signs. Pacifica holds one position per market
 * per account, so the app keeps one live position per market too, and every position here is isolated margin, so a
 * bad trade can only lose the collateral put behind it.
 */

type Row = typeof schema.perpPositions.$inferSelect;
const LIVE_STATUSES = ["pending", "open", "closing"] as const;
type PerpEvent = "opened" | "closed" | "take_profit" | "stop_loss" | "liquidated";

/** Market orders may fill this far from the mark before Pacifica refuses them. */
const SLIPPAGE_PERCENT = "1";
/** Pacifica fills market orders after a ~200ms speed bump; this is how long a request waits to see the result. */
const FILL_WAIT_MS = 6_000;
const DEPOSIT_CREDIT_WAIT_MS = 45_000;
/** A pending order Pacifica still hasn't filled after this is written off. */
const PENDING_GIVE_UP_MS = 2 * 60_000;
/** A closed position's fills can lag a moment behind it disappearing; after this the result is estimated. */
const FILLS_GIVE_UP_MS = 30 * 60_000;

const venueSide = (side: PerpSide): "bid" | "ask" => (side === "long" ? "bid" : "ask");
const closingSide = (side: PerpSide): "bid" | "ask" => (side === "long" ? "ask" : "bid");
const sideOf = (p: PacificaPosition): PerpSide => (p.side === "bid" ? "long" : "short");

/**
 * Tells the trader, or an agent's owner, what happened to a perp. Anything Pacifica did on its own (a take-profit,
 * a stop-loss, a liquidation) also goes out as a push, since nobody was watching when it happened.
 */
async function notifyPerp(row: Pick<Row, "userId" | "symbol" | "side" | "leverage">, event: PerpEvent, opts: { price?: number | null; pnl?: number | null } = {}) {
  try {
    const user = await db().query.users.findFirst({ where: eq(schema.users.id, row.userId) });
    if (!user) return;
    const owner = user.agentOwnerId;
    const who = owner ? `${user.username}'s` : "Your";
    const what = `${row.leverage.toFixed(row.leverage % 1 ? 1 : 0)}x ${row.side} on ${row.symbol}`;
    const at = opts.price ? ` at $${opts.price.toLocaleString("en-US", { maximumFractionDigits: opts.price < 10 ? 4 : 2 })}` : "";
    const result = opts.pnl === null || opts.pnl === undefined ? "" : `: ${opts.pnl >= 0 ? "+" : "-"}$${Math.abs(opts.pnl).toFixed(2)}`;
    const message = {
      opened: `${who} ${what} is open${at}.`,
      closed: `${who} ${what} closed${at}${result}.`,
      take_profit: `${who} ${what} hit its take-profit${at}${result}.`,
      stop_loss: `${who} ${what} hit its stop-loss${at}${result}.`,
      liquidated: `${who} ${what} was liquidated${at}${result}.`,
    }[event];
    const push = event === "take_profit" || event === "stop_loss" || event === "liquidated" || !!owner;
    await notify(owner ?? row.userId, { type: "perp_update", message, actorId: owner ? user.id : null, link: `/perps/${encodeURIComponent(row.symbol)}` }, { push });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : err }, "perp notification failed");
  }
}

function num(v: string | null | undefined): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function feeUsd(sizeUsd: number, pct: number): number {
  return (sizeUsd * pct) / 100;
}

export function perpToView(row: Row, markPrice: number | null): PerpPositionView {
  const collateral = Number(row.collateralUsd);
  const entry = num(row.entryPrice);
  const qty = num(row.baseQty);
  const live = row.status === "open" || row.status === "closing";
  const dir = row.side === "long" ? 1 : -1;
  let pnl: number | null = null;
  if (row.realizedPnlUsd !== null) pnl = Number(row.realizedPnlUsd);
  else if (live && entry && markPrice) {
    // The venue's size, when known, beats collateral times leverage: margin added later changes the latter.
    const gross = qty ? (markPrice - entry) * qty * dir : perpPnlUsd({ side: row.side, collateralUsd: collateral, leverage: row.leverage, entryPrice: entry }, markPrice);
    pnl = gross - Number(row.feesUsd);
  }
  const sizeUsd = qty && entry ? qty * entry : collateral * row.leverage;
  return {
    id: row.id,
    market: { symbol: row.symbol, base: row.symbol, assetClass: row.assetClass as PerpPositionView["market"]["assetClass"] },
    side: row.side,
    status: row.status,
    collateralUsd: D(row.collateralUsd).toFixed(2),
    leverage: row.leverage,
    sizeUsd: sizeUsd.toFixed(2),
    entryPrice: row.entryPrice,
    markPrice: live && markPrice ? String(markPrice) : null,
    liquidationPrice: row.liquidationPrice,
    takeProfit: row.takeProfit,
    stopLoss: row.stopLoss,
    pnlUsd: pnl === null ? null : pnl.toFixed(2),
    pnlPct: pnl === null || collateral <= 0 ? null : (pnl / collateral) * 100,
    closePrice: row.closePrice,
    // Pacifica orders aren't transactions, so these hold "pacifica:<order id>", not a signature.
    openTx: row.openTx,
    closeTx: row.closeTx,
    isPaper: row.isPaper,
    error: row.error,
    reason: row.agentReason,
    createdAt: row.createdAt.toISOString(),
    openedAt: row.openedAt?.toISOString() ?? null,
    closedAt: row.closedAt?.toISOString() ?? null,
  };
}

export async function listPerps(userId: string, opts: { status?: "open" | "closed" } = {}): Promise<PerpPositionView[]> {
  const where =
    opts.status === "open"
      ? and(eq(schema.perpPositions.userId, userId), inArray(schema.perpPositions.status, [...LIVE_STATUSES]))
      : opts.status === "closed"
        ? and(eq(schema.perpPositions.userId, userId), inArray(schema.perpPositions.status, ["closed", "liquidated", "cancelled", "failed"]))
        : eq(schema.perpPositions.userId, userId);
  const rows = await db().select().from(schema.perpPositions).where(where).orderBy(desc(schema.perpPositions.createdAt)).limit(100);
  const prices = new Map<string, number | null>();
  for (const s of new Set(rows.filter((r) => LIVE_STATUSES.includes(r.status as (typeof LIVE_STATUSES)[number])).map((r) => r.symbol))) prices.set(s, await perpPrice(s));
  return rows.map((r) => perpToView(r, prices.get(r.symbol) ?? null));
}

async function ownRow(userId: string, id: string): Promise<Row> {
  const row = await db().query.perpPositions.findFirst({ where: and(eq(schema.perpPositions.id, id), eq(schema.perpPositions.userId, userId)) });
  if (!row) throw notFound("That position");
  return row;
}

function friendlyPerpError(err: unknown): string {
  if (err instanceof AppError) return err.message;
  if (err instanceof PacificaError) {
    if (err.status === 403) return "Pacifica doesn't accept orders from this region right now.";
    if (err.status === 429) return "Pacifica is busy. Try again in a moment.";
    if (err.code === PACIFICA_CODES.insufficientBalance) return "Not enough USDC in your perps balance for this.";
    if (err.code === PACIFICA_CODES.invalidLeverage) return "Pacifica doesn't allow that leverage on this market.";
    if (err.code === PACIFICA_CODES.tradingDisabled) return "Trading on this market is paused on Pacifica right now.";
    if (/signature|expired/i.test(String(err.code)) || /signature/i.test(err.message)) return "The signed order expired before Pacifica got it. Try again.";
    return err.message.length < 160 ? err.message : "Pacifica refused this order.";
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/policy_violation/.test(message)) {
    logger.error({ err: message.slice(0, 200) }, "ALERT: the signer policy refused a perp action");
    return "This action isn't allowed for your wallet right now. Nothing was sent, and your funds are safe.";
  }
  if (/insufficient/i.test(message)) return "Not enough USDC for this.";
  return message.length < 160 ? message : "The perp order couldn't be completed.";
}

/** One perp action at a time per person, so a double tap can't open two positions or close one twice. */
async function withLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const key = `perps:lock:${userId}`;
  const got = await redis().set(key, "1", "EX", 120, "NX");
  if (!got) throw conflict("busy", "Another perp action is still going through. Give it a moment.");
  try {
    return await fn();
  } finally {
    await redis().del(key);
  }
}

async function audit(userId: string, action: string, detail: Record<string, unknown>) {
  await db().insert(schema.auditLog).values({ userId, action, detail });
}

/** Live perps sign with the server key under the app's policy, so one-tap trading has to be on. */
async function liveWallets(userId: string): Promise<SigningWallets> {
  if (!solanaSigningConfigured() || !(await signerStatus(userId)).active) throw conflict("needs_one_tap", "Turn on one-tap trading first, so perp orders can be signed for you.");
  const wallets = await loadSigningWallets(userId);
  if (!wallets.solanaAddress || !wallets.solanaWalletId) throw conflict("wallet_not_ready", "Your Solana wallet isn't ready yet.");
  return wallets;
}

const ctxFor = (userId: string) => ({ userId, tradeId: randomUUID() });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Makes sure the Pacifica account has `needUsd` free to trade with, depositing the shortfall from the wallet
 * (at least Pacifica's minimum) and waiting for it to be credited.
 */
async function ensureMargin(wallets: SigningWallets, userId: string, needUsd: number): Promise<void> {
  const owner = wallets.solanaAddress!;
  const before = await pacificaAccount(owner);
  const available = before ? Number(before.available_to_spend) : 0;
  if (available >= needUsd) return;
  const deposit = Math.max(Math.ceil((needUsd - available) * 100) / 100, PACIFICA.minDepositUsd);
  const wallet = await usdcBalance(userId);
  if (D(wallet.spendable).lt(deposit)) {
    throw conflict(
      "insufficient_balance",
      `This needs $${needUsd.toFixed(2)} of margin. Your perps balance has $${available.toFixed(2)} and your wallet $${D(wallet.spendable).toFixed(2)}${deposit > needUsd - available ? ` (deposits are at least $${PACIFICA.minDepositUsd})` : ""}.`,
    );
  }
  const transactionBase64 = await buildPacificaDeposit(owner, BigInt(Math.round(deposit * 1e6)));
  const sent = await performServerStep(wallets, { id: "pacifica-deposit", kind: "svm_tx", chain: "solana", label: "Move USDC to perps", transactionBase64, broadcast: true, sponsor: true }, ctxFor(userId));
  await audit(userId, "perp_deposit", { amountUsd: deposit, tx: sent.txHash });
  const startBalance = before ? Number(before.balance) : 0;
  const deadline = Date.now() + DEPOSIT_CREDIT_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(2_500);
    const now = await pacificaAccount(owner).catch(() => null);
    if (now && Number(now.available_to_spend) >= needUsd) return;
    // Credited but still short means something else used it; pending means Pacifica is holding it.
    if (now && Number(now.balance) >= startBalance + deposit - 0.01 && Number(now.available_to_spend) < needUsd) break;
  }
  throw conflict("deposit_pending", `Your $${deposit.toFixed(2)} is on its way into your perps balance. Pacifica usually credits it within a minute; try again then.`);
}

/** Isolated margin and the leverage asked for, set on the market before an order. Pacifica keeps both per market. */
async function prepareMarket(wallets: SigningWallets, userId: string, market: PerpMarketView, leverage: number): Promise<void> {
  const key = `perps:mode:${userId}:${market.symbol}`;
  if ((await redis().get(key)) === `iso:${leverage}`) return;
  const ignorable = (err: unknown) => err instanceof PacificaError && /already|same|unchanged/i.test(err.message);
  if (!market.isolatedOnly) {
    await pacificaSigned(wallets, "/account/margin", "update_margin_mode", { symbol: market.symbol, is_isolated: true }, ctxFor(userId)).catch((err) => {
      if (!ignorable(err)) throw err;
    });
  }
  await pacificaSigned(wallets, "/account/leverage", "update_leverage", { symbol: market.symbol, leverage }, ctxFor(userId)).catch((err) => {
    if (!ignorable(err)) throw err;
  });
  await redis().set(key, `iso:${leverage}`, "EX", 86_400);
}

/**
 * The app's builder fee rides on each order once the user has approved it, which is a one-time signed request.
 * If approval fails the order still goes, just without the fee: a trade is never blocked on the app's revenue.
 */
async function builderFields(wallets: SigningWallets, userId: string): Promise<{ builder_code?: string; fee_rate?: string }> {
  const code = env().PACIFICA_BUILDER_CODE;
  if (!code) return {};
  const rate = env().PACIFICA_BUILDER_FEE_RATE;
  const key = `perps:builder:${userId}:${code}:${rate}`;
  if (await redis().get(key)) return { builder_code: code, fee_rate: rate };
  try {
    await pacificaSigned(wallets, "/account/builder_codes/approve", "approve_builder_code", { builder_code: code, max_fee_rate: rate }, ctxFor(userId));
    await redis().set(key, "1");
    return { builder_code: code, fee_rate: rate };
  } catch (err) {
    logger.warn({ userId, err: err instanceof Error ? err.message.slice(0, 200) : err }, "builder code approval failed; trading without it");
    return {};
  }
}

async function waitForPosition(owner: string, symbol: string, until: (p: PacificaPosition | undefined) => boolean): Promise<PacificaPosition | undefined> {
  const deadline = Date.now() + FILL_WAIT_MS;
  let last: PacificaPosition | undefined;
  while (Date.now() < deadline) {
    await sleep(700);
    last = (await pacificaPositions(owner).catch(() => null))?.find((p) => p.symbol === symbol);
    if (until(last)) return last;
  }
  return last;
}

/** Takes the venue's numbers for an open position: size, entry, margin and liquidation price. */
async function applyVenue(row: Row, p: PacificaPosition): Promise<Row> {
  if (!p.isolated) logger.error({ rowId: row.id, symbol: row.symbol }, "ALERT: a Pacifica position opened in cross margin");
  const margin = num(p.margin);
  const [updated] = await db()
    .update(schema.perpPositions)
    .set({
      status: "open",
      entryPrice: p.entry_price,
      baseQty: p.amount,
      collateralUsd: margin && margin > 0 ? String(margin) : row.collateralUsd,
      liquidationPrice: p.liquidation_price ?? row.liquidationPrice,
      openedAt: row.openedAt ?? new Date(p.created_at || Date.now()),
      error: null,
    })
    .where(eq(schema.perpPositions.id, row.id))
    .returning();
  return updated!;
}

function tpslLeg(price: number, tickSize: string) {
  return { stop_price: roundToTick(price, tickSize), client_order_id: randomUUID() };
}

export async function openPerp(userId: string, input: PerpOpenInput, opts: { agentReason?: string } = {}): Promise<PerpPositionView> {
  const market = await perpMarket(input.symbol);
  if (!market) throw badRequest("unknown_market", "That market isn't on Pacifica.");
  const price = market.priceUsd;
  if (!price) throw conflict("no_price", `There's no live price for ${market.symbol} right now.`);
  const problem = perpOrderProblem(market, input, price);
  if (problem) throw badRequest("invalid_order", problem);
  const sizeUsd = input.collateralUsd * input.leverage;
  const amount = roundToLot(sizeUsd / price, market.lotSize);
  if (Number(amount) * price < market.minPositionUsd) throw badRequest("invalid_order", `That's below ${market.symbol}'s smallest order once rounded to its lot size. Add a little more.`);
  const openFee = feeUsd(sizeUsd, market.openFeePct);

  const base = {
    userId,
    pairIndex: null,
    symbol: market.symbol,
    assetClass: market.assetClass,
    side: input.side,
    collateralUsd: String(input.collateralUsd),
    leverage: input.leverage,
    takeProfit: input.takeProfit ? roundToTick(input.takeProfit, market.tickSize) : null,
    stopLoss: input.stopLoss ? roundToTick(input.stopLoss, market.tickSize) : null,
    agentReason: opts.agentReason ?? null,
  };

  if (isPaperMode()) {
    const balance = await usdcBalance(userId);
    if (D(balance.spendable).lt(input.collateralUsd)) throw conflict("insufficient_balance", `You have $${D(balance.spendable).toFixed(2)} USDC, and this needs $${input.collateralUsd.toFixed(2)}.`);
    const row = await db().transaction(async (tx) => {
      const [inserted] = await tx
        .insert(schema.perpPositions)
        .values({
          ...base,
          status: "open",
          isPaper: true,
          entryPrice: String(price),
          baseQty: amount,
          liquidationPrice: String(perpLiquidationPrice({ side: input.side, leverage: input.leverage, entryPrice: price })),
          feesUsd: openFee.toFixed(6),
          openedAt: new Date(),
        })
        .returning();
      await tx.update(schema.users).set({ paperBalanceUsd: sql`${schema.users.paperBalanceUsd} - ${input.collateralUsd}::numeric` }).where(eq(schema.users.id, userId));
      return inserted!;
    });
    await audit(userId, "perp_opened", { id: row.id, symbol: market.symbol, side: input.side, collateralUsd: input.collateralUsd, leverage: input.leverage, paper: true });
    return perpToView(row, price);
  }

  const wallets = await liveWallets(userId);
  return withLock(userId, async () => {
    // Pacifica nets everything on a market into one position, so a second one here would silently merge.
    const existing = await db().query.perpPositions.findFirst({
      where: and(eq(schema.perpPositions.userId, userId), eq(schema.perpPositions.symbol, market.symbol), eq(schema.perpPositions.isPaper, false), inArray(schema.perpPositions.status, [...LIVE_STATUSES])),
    });
    if (existing) throw conflict("position_exists", `You already have a ${market.symbol} position. Close it first, or add margin to it.`);
    const held = (await pacificaPositions(wallets.solanaAddress!)).find((p) => p.symbol === market.symbol);
    if (held) throw conflict("position_exists", `Your Pacifica account already holds a ${market.symbol} position opened outside the app. Close it on Pacifica first.`);

    const [row] = await db().insert(schema.perpPositions).values({ ...base, status: "pending", isPaper: false, baseQty: amount, feesUsd: openFee.toFixed(6) }).returning();
    try {
      // Margin, plus the opening fee and a small cushion for the fill landing a little off the mark.
      await ensureMargin(wallets, userId, input.collateralUsd + openFee + input.collateralUsd * PERP_MARGIN_CUSHION);
      await prepareMarket(wallets, userId, market, input.leverage);
      const builder = await builderFields(wallets, userId);
      const res = await pacificaSigned<{ order_id?: number }>(
        wallets,
        "/orders/create_market",
        "create_market_order",
        {
          symbol: market.symbol,
          amount,
          side: venueSide(input.side),
          slippage_percent: SLIPPAGE_PERCENT,
          reduce_only: false,
          // The row's id, so a fill can always be traced back to it, even after a crash.
          client_order_id: row!.id,
          take_profit: input.takeProfit ? tpslLeg(input.takeProfit, market.tickSize) : undefined,
          stop_loss: input.stopLoss ? tpslLeg(input.stopLoss, market.tickSize) : undefined,
          ...builder,
        },
        ctxFor(userId),
      );
      const orderRef = res.order_id !== undefined ? `pacifica:${res.order_id}` : null;
      await db().update(schema.perpPositions).set({ openTx: orderRef }).where(eq(schema.perpPositions.id, row!.id));
      await audit(userId, "perp_opened", { id: row!.id, symbol: market.symbol, side: input.side, collateralUsd: input.collateralUsd, leverage: input.leverage, order: orderRef });
      const position = await waitForPosition(wallets.solanaAddress!, market.symbol, (p) => !!p && sideOf(p) === input.side);
      let fresh = await ownRow(userId, row!.id);
      if (position && sideOf(position) === input.side) {
        fresh = await applyVenue(fresh, position);
        await notifyPerp(fresh, "opened", { price: Number(position.entry_price) });
      }
      // Still pending: the sync confirms it, or writes it off if Pacifica never filled it.
      return perpToView(fresh, price);
    } catch (err) {
      const message = friendlyPerpError(err);
      logger.warn({ userId, err: err instanceof Error ? err.message.slice(0, 300) : err }, "perp open failed");
      const [failed] = await db().update(schema.perpPositions).set({ status: "failed", error: message, closedAt: new Date() }).where(eq(schema.perpPositions.id, row!.id)).returning();
      return perpToView(failed!, price);
    }
  });
}

async function closePaper(row: Row, price: number, fraction: number, status: "closed" | "liquidated" = "closed"): Promise<Row> {
  const market = await perpMarket(row.symbol);
  const collateral = Number(row.collateralUsd);
  const part = collateral * fraction;
  const entry = Number(row.entryPrice);
  const gross = status === "liquidated" ? -part : perpPnlUsd({ side: row.side, collateralUsd: part, leverage: row.leverage, entryPrice: entry }, price);
  const closeFee = status === "liquidated" ? 0 : feeUsd(part * row.leverage, market?.closeFeePct ?? PACIFICA.takerFee * 100);
  const openFeeShare = Number(row.feesUsd) * fraction;
  const payout = Math.max(0, part + gross - closeFee - openFeeShare);
  const realized = payout - part;
  return db().transaction(async (tx) => {
    await tx.update(schema.users).set({ paperBalanceUsd: sql`${schema.users.paperBalanceUsd} + ${payout.toFixed(6)}::numeric` }).where(eq(schema.users.id, row.userId));
    if (fraction >= 0.9999) {
      const [done] = await tx
        .update(schema.perpPositions)
        .set({ status, closePrice: String(price), realizedPnlUsd: (Number(row.realizedPnlUsd ?? 0) + realized).toFixed(6), feesUsd: (Number(row.feesUsd) + closeFee).toFixed(6), closedAt: new Date() })
        .where(eq(schema.perpPositions.id, row.id))
        .returning();
      return done!;
    }
    // A partial close books its result on a closed slice and keeps the rest open.
    await tx.insert(schema.perpPositions).values({
      userId: row.userId,
      pairIndex: null,
      symbol: row.symbol,
      assetClass: row.assetClass,
      side: row.side,
      status: "closed",
      collateralUsd: part.toFixed(6),
      leverage: row.leverage,
      entryPrice: row.entryPrice,
      baseQty: row.baseQty ? String(Number(row.baseQty) * fraction) : null,
      closePrice: String(price),
      realizedPnlUsd: realized.toFixed(6),
      feesUsd: (openFeeShare + closeFee).toFixed(6),
      isPaper: true,
      openedAt: row.openedAt,
      closedAt: new Date(),
    });
    const [rest] = await tx
      .update(schema.perpPositions)
      .set({ collateralUsd: (collateral - part).toFixed(6), baseQty: row.baseQty ? String(Number(row.baseQty) * (1 - fraction)) : null, feesUsd: (Number(row.feesUsd) - openFeeShare).toFixed(6) })
      .where(eq(schema.perpPositions.id, row.id))
      .returning();
    return rest!;
  });
}

/** Sums a run of fills into a result: net PnL after fees, fees, size, and the average price. */
function summarize(fills: PacificaFill[]) {
  let pnl = 0;
  let fees = 0;
  let qty = 0;
  let notional = 0;
  for (const f of fills) {
    pnl += Number(f.pnl) || 0;
    fees += Number(f.fee) || 0;
    const q = Number(f.amount) || 0;
    qty += q;
    notional += q * (Number(f.price) || 0);
  }
  return { net: pnl - fees, fees, qty, avgPrice: qty > 0 ? notional / qty : null };
}

export async function closePerp(userId: string, id: string, percent = 100): Promise<PerpPositionView> {
  const row = await ownRow(userId, id);
  if (row.status !== "open") throw conflict("not_open", "That position isn't open.");
  const price = await perpPrice(row.symbol);
  const fraction = Math.min(1, percent / 100);
  if (row.isPaper) {
    if (!price) throw conflict("no_price", `There's no live price for ${row.symbol} right now.`);
    const after = await closePaper(row, price, fraction);
    await audit(userId, "perp_closed", { id, percent, paper: true });
    return perpToView(after, price);
  }
  const wallets = await liveWallets(userId);
  const market = await perpMarket(row.symbol);
  if (!market) throw conflict("unknown_market", "That market isn't on Pacifica any more.");
  return withLock(userId, async () => {
    const owner = wallets.solanaAddress!;
    const held = (await pacificaPositions(owner)).find((p) => p.symbol === row.symbol && sideOf(p) === row.side);
    if (!held) {
      // Already gone (a take-profit, stop-loss or liquidation got there first). The sync books how it ended.
      await syncUser(userId).catch(() => undefined);
      return perpToView(await ownRow(userId, id), price);
    }
    const full = fraction >= 0.9999;
    const amount = full ? held.amount : roundToLot(Number(held.amount) * fraction, market.lotSize);
    if (Number(amount) <= 0) throw badRequest("too_small", "That's too small a slice of this position. Close all of it instead.");
    const closeId = randomUUID();
    try {
      const res = await pacificaSigned<{ order_id?: number }>(
        wallets,
        "/orders/create_market",
        "create_market_order",
        { symbol: row.symbol, amount, side: closingSide(row.side), slippage_percent: SLIPPAGE_PERCENT, reduce_only: true, client_order_id: closeId, ...(await builderFields(wallets, userId)) },
        ctxFor(userId),
      );
      const orderRef = res.order_id !== undefined ? `pacifica:${res.order_id}` : null;
      await db().update(schema.perpPositions).set(full ? { status: "closing", closeTx: orderRef } : { closeTx: orderRef }).where(eq(schema.perpPositions.id, id));
      await audit(userId, "perp_closed", { id, percent, order: orderRef });
    } catch (err) {
      throw new AppError(422, "perp_failed", friendlyPerpError(err));
    }
    const before = Number(held.amount);
    await waitForPosition(owner, row.symbol, (p) => !p || Number(p.amount) < before);
    if (!full) await bookPartialClose(row, owner, closeId, before).catch((err) => logger.warn({ id, err: err instanceof Error ? err.message : err }, "partial close not booked yet"));
    await syncUser(userId).catch(() => undefined);
    return perpToView(await ownRow(userId, id), await perpPrice(row.symbol));
  });
}

/** A partial close books its own closed slice from its fills, so the history shows what that part made. */
async function bookPartialClose(row: Row, owner: string, closeId: string, qtyBefore: number): Promise<void> {
  const fills = (await pacificaFills(owner, row.symbol, Date.now() - 60_000)).filter((f) => f.client_order_id === closeId);
  if (!fills.length) return;
  const s = summarize(fills);
  const share = qtyBefore > 0 ? Math.min(1, s.qty / qtyBefore) : 0;
  await db().insert(schema.perpPositions).values({
    userId: row.userId,
    pairIndex: null,
    symbol: row.symbol,
    assetClass: row.assetClass,
    side: row.side,
    status: "closed",
    collateralUsd: (Number(row.collateralUsd) * share).toFixed(6),
    leverage: row.leverage,
    entryPrice: row.entryPrice,
    baseQty: String(s.qty),
    closePrice: s.avgPrice ? String(s.avgPrice) : null,
    realizedPnlUsd: s.net.toFixed(6),
    feesUsd: s.fees.toFixed(6),
    isPaper: false,
    agentReason: row.agentReason,
    openedAt: row.openedAt,
    closedAt: new Date(),
  });
}

/** TP/SL changes go to Pacifica as position orders. `side` is the position's; on a mismatch it retries the other. */
async function setVenueTpSl(wallets: SigningWallets, userId: string, row: Row, legs: { take_profit?: ReturnType<typeof tpslLeg>; stop_loss?: ReturnType<typeof tpslLeg> }) {
  const send = (side: "bid" | "ask") => pacificaSigned(wallets, "/positions/tpsl", "set_position_tpsl", { symbol: row.symbol, side, ...legs }, ctxFor(userId));
  try {
    await send(venueSide(row.side));
  } catch (err) {
    if (err instanceof PacificaError && err.code === PACIFICA_CODES.positionNotFound) await send(closingSide(row.side));
    else throw err;
  }
}

const isTp = (t: string) => /take_profit/.test(t);
const isSl = (t: string) => /stop_loss/.test(t);

/** Cancels the position's resting take-profit or stop-loss orders; `keepNewest` leaves the latest one alone. */
async function cancelVenueLeg(wallets: SigningWallets, userId: string, row: Row, match: (t: string) => boolean, keepNewest: boolean) {
  const orders = (await pacificaOpenOrders(wallets.solanaAddress!)).filter((o) => o.symbol === row.symbol && match(o.order_type)).sort((a, b) => b.created_at - a.created_at);
  for (const o of keepNewest ? orders.slice(1) : orders) {
    await pacificaSigned(wallets, "/orders/stop/cancel", "cancel_stop_order", { symbol: row.symbol, order_id: o.order_id }, ctxFor(userId));
  }
}

export async function updatePerpTpSl(userId: string, id: string, levels: { takeProfit?: number | null; stopLoss?: number | null }): Promise<PerpPositionView> {
  const row = await ownRow(userId, id);
  if (row.status !== "open") throw conflict("not_open", "That position isn't open.");
  const price = await perpPrice(row.symbol);
  const market = await perpMarket(row.symbol);
  const tick = market?.tickSize ?? "0.01";
  const tp = levels.takeProfit === undefined ? num(row.takeProfit) : levels.takeProfit;
  const sl = levels.stopLoss === undefined ? num(row.stopLoss) : levels.stopLoss;
  if (price) {
    const dir = row.side === "long" ? 1 : -1;
    if (tp && (tp - price) * dir <= 0) throw badRequest("invalid_tp", "Take-profit has to be on the winning side of the current price.");
    if (sl && (price - sl) * dir <= 0) throw badRequest("invalid_sl", "Stop-loss has to be on the losing side of the current price.");
  }
  const tpChanged = levels.takeProfit !== undefined && levels.takeProfit !== num(row.takeProfit);
  const slChanged = levels.stopLoss !== undefined && levels.stopLoss !== num(row.stopLoss);
  if (!row.isPaper && (tpChanged || slChanged)) {
    const wallets = await liveWallets(userId);
    await withLock(userId, async () => {
      try {
        const legs: Parameters<typeof setVenueTpSl>[3] = {};
        if (tpChanged && tp) legs.take_profit = tpslLeg(tp, tick);
        if (slChanged && sl) legs.stop_loss = tpslLeg(sl, tick);
        if (legs.take_profit || legs.stop_loss) await setVenueTpSl(wallets, userId, row, legs);
        // A cleared level cancels its order; a changed one keeps only the newest, in case Pacifica added rather than replaced.
        if (tpChanged) await cancelVenueLeg(wallets, userId, row, isTp, !!tp);
        if (slChanged) await cancelVenueLeg(wallets, userId, row, isSl, !!sl);
      } catch (err) {
        throw new AppError(422, "perp_failed", friendlyPerpError(err));
      }
    });
  }
  const [updated] = await db()
    .update(schema.perpPositions)
    .set({ takeProfit: tp ? roundToTick(tp, tick) : null, stopLoss: sl ? roundToTick(sl, tick) : null })
    .where(eq(schema.perpPositions.id, id))
    .returning();
  await audit(userId, "perp_tpsl", { id, takeProfit: tp, stopLoss: sl });
  return perpToView(updated!, price);
}

export async function updatePerpMargin(userId: string, id: string, action: "add" | "remove", amountUsd: number): Promise<PerpPositionView> {
  const row = await ownRow(userId, id);
  if (row.status !== "open") throw conflict("not_open", "That position isn't open.");
  const collateral = Number(row.collateralUsd);
  const next = action === "add" ? collateral + amountUsd : collateral - amountUsd;
  const market = await perpMarket(row.symbol);
  if (next <= 0) throw badRequest("too_much", "That would take out all of the collateral. Close the position instead.");
  const newLeverage = (collateral * row.leverage) / next;
  if (market && newLeverage > market.maxLeverage) throw badRequest("too_much", `That would push leverage past ${market.maxLeverage}x.`);
  const price = await perpPrice(row.symbol);

  if (!row.isPaper) {
    if (action === "remove") throw badRequest("not_supported", "Pacifica doesn't let margin be taken out of an open position. Close part of it instead.");
    const wallets = await liveWallets(userId);
    await withLock(userId, async () => {
      try {
        await ensureMargin(wallets, userId, amountUsd);
        await pacificaSigned(wallets, "/positions/add_isolated_margin", "add_isolated_margin", { symbol: row.symbol, amount: amountUsd.toFixed(6) }, ctxFor(userId));
      } catch (err) {
        throw new AppError(422, "perp_failed", friendlyPerpError(err));
      }
    });
    await db().update(schema.perpPositions).set({ leverage: newLeverage }).where(eq(schema.perpPositions.id, id));
    await audit(userId, "perp_margin", { id, action, amountUsd });
    // The venue's margin and liquidation price replace the estimate.
    await syncUser(userId).catch(() => undefined);
    return perpToView(await ownRow(userId, id), price);
  }

  if (action === "add") {
    const balance = await usdcBalance(userId);
    if (D(balance.spendable).lt(amountUsd)) throw conflict("insufficient_balance", "Not enough USDC for that.");
  }
  const entry = Number(row.entryPrice);
  const [updated] = await db().transaction(async (tx) => {
    const delta = action === "add" ? -amountUsd : amountUsd;
    await tx.update(schema.users).set({ paperBalanceUsd: sql`${schema.users.paperBalanceUsd} + ${delta}::numeric` }).where(eq(schema.users.id, userId));
    return tx
      .update(schema.perpPositions)
      .set({
        collateralUsd: next.toFixed(6),
        leverage: newLeverage,
        liquidationPrice: entry ? String(perpLiquidationPrice({ side: row.side, leverage: newLeverage, entryPrice: entry })) : row.liquidationPrice,
      })
      .where(eq(schema.perpPositions.id, id))
      .returning();
  });
  await audit(userId, "perp_margin", { id, action, amountUsd });
  return perpToView(updated!, price);
}

/** The Pacifica account behind the user's perps: what's in it, and what could come back to the wallet. */
export async function perpAccount(userId: string): Promise<PerpAccountView> {
  const base = { withdrawFeeUsd: PACIFICA.withdrawFeeUsd, minDepositUsd: PACIFICA.minDepositUsd };
  if (isPaperMode()) {
    const balance = await usdcBalance(userId);
    return { ...base, account: null, equityUsd: balance.usdc, availableUsd: balance.spendable, withdrawableUsd: "0", pendingUsd: "0", isPaper: true };
  }
  const wallets = await loadSigningWallets(userId);
  const owner = wallets.solanaAddress;
  const acct = owner ? await pacificaAccount(owner) : null;
  const fmt = (v: string | undefined) => D(v ?? 0).toFixed(2);
  return {
    ...base,
    account: owner,
    equityUsd: fmt(acct?.account_equity),
    availableUsd: fmt(acct?.available_to_spend),
    withdrawableUsd: fmt(acct?.available_to_withdraw),
    pendingUsd: fmt(acct?.pending_balance),
    isPaper: false,
  };
}

/**
 * Moves USDC from the wallet into the Pacifica account, ready to trade with. Pacifica takes at least its minimum
 * per deposit. Returns once the transaction lands; Pacifica credits it within about a minute (shown as pending).
 */
export async function depositPerpBalance(userId: string, input: { amountUsd?: string; max?: boolean }): Promise<PerpAccountView> {
  if (isPaperMode()) throw badRequest("paper_mode", "Paper perps trade straight from your paper balance, so there's nothing to move.");
  const wallets = await liveWallets(userId);
  await withLock(userId, async () => {
    const wallet = D((await usdcBalance(userId)).spendable);
    const amount = (input.max ? wallet : D(input.amountUsd ?? 0)).toDecimalPlaces(6, 1);
    if (amount.lt(PACIFICA.minDepositUsd)) throw badRequest("too_small", `Pacifica takes deposits of at least $${PACIFICA.minDepositUsd}.`);
    if (amount.gt(wallet)) throw conflict("insufficient_balance", `Your wallet has $${wallet.toFixed(2)} to move.`);
    const transactionBase64 = await buildPacificaDeposit(wallets.solanaAddress!, BigInt(amount.mul(1e6).toFixed(0)));
    const sent = await performServerStep(wallets, { id: "pacifica-deposit", kind: "svm_tx", chain: "solana", label: "Move USDC to perps", transactionBase64, broadcast: true, sponsor: true }, ctxFor(userId));
    await audit(userId, "perp_deposit", { amountUsd: amount.toFixed(6), tx: sent.txHash, manual: true });
  });
  return perpAccount(userId);
}

/** Moves USDC from the Pacifica account back to the wallet. Pacifica only ever pays out to the account's own wallet. */
export async function withdrawPerpBalance(userId: string, input: { amountUsd?: string; max?: boolean }): Promise<PerpAccountView> {
  if (isPaperMode()) throw badRequest("paper_mode", "Paper perps trade straight from your paper balance, so there's nothing to withdraw.");
  const wallets = await liveWallets(userId);
  await withLock(userId, async () => {
    const acct = await pacificaAccount(wallets.solanaAddress!);
    const withdrawable = D(acct?.available_to_withdraw ?? 0);
    const amount = (input.max ? withdrawable : D(input.amountUsd ?? 0)).toDecimalPlaces(6, 1);
    if (amount.lte(PACIFICA.withdrawFeeUsd)) throw badRequest("too_small", `Withdrawals have to be more than Pacifica's $${PACIFICA.withdrawFeeUsd} fee.`);
    if (amount.gt(withdrawable)) throw conflict("insufficient_balance", `You can withdraw up to $${withdrawable.toFixed(2)} right now. Margin behind open positions stays put.`);
    try {
      const res = await pacificaSigned<{ requested_amount?: string; fee_amount?: string }>(wallets, "/account/withdraw", "withdraw", { amount: amount.toFixed(6), idempotency_key: randomUUID() }, ctxFor(userId));
      await audit(userId, "perp_withdraw", { amountUsd: amount.toFixed(6), feeUsd: res?.fee_amount ?? null });
    } catch (err) {
      throw new AppError(422, "perp_failed", friendlyPerpError(err));
    }
  });
  return perpAccount(userId);
}

/** Books a position Pacifica no longer holds: from its fills when they're in, estimated if they never show up. */
async function finalizeGone(row: Row, owner: string): Promise<void> {
  const since = row.createdAt.getTime();
  const fills = await pacificaFills(owner, row.symbol, since);
  const closes = fills.filter((f) => f.side.startsWith("close_"));
  const goneKey = `perps:gone:${row.id}`;
  if (!closes.length) {
    await redis().set(goneKey, String(Date.now()), "EX", 86_400, "NX");
    const firstSeen = Number((await redis().get(goneKey)) ?? Date.now());
    if (Date.now() - firstSeen < FILLS_GIVE_UP_MS) return;
  }
  // Slices booked by partial closes already hold their share of the result.
  const slices = await db()
    .select({ realized: schema.perpPositions.realizedPnlUsd, fees: schema.perpPositions.feesUsd, closedAt: schema.perpPositions.closedAt })
    .from(schema.perpPositions)
    .where(
      and(
        eq(schema.perpPositions.userId, row.userId),
        eq(schema.perpPositions.symbol, row.symbol),
        eq(schema.perpPositions.isPaper, false),
        eq(schema.perpPositions.status, "closed"),
        ne(schema.perpPositions.id, row.id),
        row.openedAt ? eq(schema.perpPositions.openedAt, row.openedAt) : sql`false`,
      ),
    );
  const booked = slices.reduce((s, x) => s + Number(x.realized ?? 0), 0);
  const bookedFees = slices.reduce((s, x) => s + Number(x.fees ?? 0), 0);
  const lastSlice = slices.reduce((t, x) => Math.max(t, x.closedAt?.getTime() ?? 0), 0);
  const dir = row.side === "long" ? 1 : -1;
  const entry = num(row.entryPrice);
  let exit: number | null;
  let realized: number | null;
  let fees = Number(row.feesUsd);
  let liquidated: boolean;
  let closedAt = new Date();
  if (closes.length) {
    const all = summarize(fills);
    const tail = summarize(closes.filter((f) => f.created_at > lastSlice));
    realized = all.net - booked;
    fees = Math.max(0, all.fees - bookedFees);
    exit = tail.avgPrice ?? summarize(closes).avgPrice;
    liquidated = closes.some((f) => /liquidation/.test(f.cause));
    closedAt = new Date(closes[closes.length - 1]!.created_at);
  } else {
    // Fills never showed: estimate from the last price, as the venue's own numbers aren't available.
    exit = await perpPrice(row.symbol);
    const liq = num(row.liquidationPrice);
    liquidated = row.status !== "closing" && liq !== null && exit !== null && (liq - exit) * dir >= 0;
    const qty = num(row.baseQty);
    realized = liquidated ? -Number(row.collateralUsd) : exit && entry && qty ? (exit - entry) * qty * dir - fees * 2 : null;
  }
  let event: PerpEvent = liquidated ? "liquidated" : "closed";
  if (!liquidated && row.status !== "closing" && exit !== null && entry) {
    if (row.takeProfit && (exit - entry) * dir > 0) event = "take_profit";
    else if (row.stopLoss && (exit - entry) * dir < 0) event = "stop_loss";
  }
  await db()
    .update(schema.perpPositions)
    .set({
      status: liquidated ? "liquidated" : "closed",
      closePrice: exit ? String(exit) : null,
      realizedPnlUsd: realized === null ? null : realized.toFixed(6),
      feesUsd: fees.toFixed(6),
      closedAt,
    })
    .where(eq(schema.perpPositions.id, row.id));
  await redis().del(goneKey);
  await notifyPerp(row, event, { price: exit, pnl: realized });
}

/**
 * Brings one person's live rows in line with their Pacifica account: pending rows take the position Pacifica
 * opened, open rows follow its size and margin, and rows Pacifica no longer holds are booked from their fills.
 */
export async function syncUser(userId: string): Promise<void> {
  const rows = await db()
    .select()
    .from(schema.perpPositions)
    .where(and(eq(schema.perpPositions.userId, userId), eq(schema.perpPositions.isPaper, false), inArray(schema.perpPositions.status, [...LIVE_STATUSES])));
  if (rows.length === 0) return;
  const wallets = await loadSigningWallets(userId);
  if (!wallets.solanaAddress) return;
  const owner = wallets.solanaAddress;
  const venue = await pacificaPositions(owner);
  for (const row of rows) {
    const held = venue.find((p) => p.symbol === row.symbol && sideOf(p) === row.side);
    if (row.status === "pending") {
      if (held) {
        const opened = await applyVenue(row, held);
        await notifyPerp(opened, "opened", { price: Number(held.entry_price) });
        continue;
      }
      if (Date.now() - row.createdAt.getTime() < PENDING_GIVE_UP_MS) continue;
      const fills = (await pacificaFills(owner, row.symbol, row.createdAt.getTime())).filter((f) => f.client_order_id === row.id);
      if (fills.length) {
        // It opened and was already closed (a tight stop, or a liquidation) between syncs.
        const s = summarize(fills);
        const [opened] = await db()
          .update(schema.perpPositions)
          .set({ status: "open", entryPrice: s.avgPrice ? String(s.avgPrice) : row.entryPrice, baseQty: String(s.qty), openedAt: new Date(fills[0]!.created_at) })
          .where(eq(schema.perpPositions.id, row.id))
          .returning();
        await finalizeGone(opened!, owner);
      } else {
        await db()
          .update(schema.perpPositions)
          .set({ status: "cancelled", error: "Pacifica didn't fill this order. The USDC is in your perps balance.", closedAt: new Date() })
          .where(eq(schema.perpPositions.id, row.id));
      }
      continue;
    }
    if (held) {
      const margin = num(held.margin);
      await db()
        .update(schema.perpPositions)
        .set({
          // A close that didn't fill (it hit the slippage limit) leaves the position open.
          status: "open",
          baseQty: held.amount,
          entryPrice: held.entry_price,
          collateralUsd: margin && margin > 0 ? String(margin) : row.collateralUsd,
          liquidationPrice: held.liquidation_price ?? row.liquidationPrice,
          error: row.status === "closing" ? "The close didn't fill. Try again." : row.error,
        })
        .where(eq(schema.perpPositions.id, row.id));
      continue;
    }
    await finalizeGone(row, owner);
  }
}

/** Worker: live rows follow Pacifica; paper rows hit their take-profit, stop-loss or liquidation here. */
export async function syncPerps(): Promise<{ live: number; paperClosed: number }> {
  const users = await db()
    .selectDistinct({ userId: schema.perpPositions.userId })
    .from(schema.perpPositions)
    .where(and(eq(schema.perpPositions.isPaper, false), inArray(schema.perpPositions.status, [...LIVE_STATUSES])));
  for (const { userId } of users) {
    await syncUser(userId).catch((err) => logger.warn({ userId, err: err instanceof Error ? err.message.slice(0, 200) : err }, "perp sync failed"));
  }
  const paper = await db().select().from(schema.perpPositions).where(and(eq(schema.perpPositions.isPaper, true), eq(schema.perpPositions.status, "open")));
  let paperClosed = 0;
  for (const row of paper) {
    const price = await perpPrice(row.symbol);
    if (!price) continue;
    const dir = row.side === "long" ? 1 : -1;
    const liq = num(row.liquidationPrice);
    const tp = num(row.takeProfit);
    const sl = num(row.stopLoss);
    let event: PerpEvent;
    let closed;
    if (liq !== null && (liq - price) * dir >= 0) {
      closed = await closePaper(row, price, 1, "liquidated");
      event = "liquidated";
    } else if (tp !== null && (price - tp) * dir >= 0) {
      closed = await closePaper(row, tp, 1);
      event = "take_profit";
    } else if (sl !== null && (sl - price) * dir >= 0) {
      closed = await closePaper(row, sl, 1);
      event = "stop_loss";
    } else continue;
    await notifyPerp(row, event, { price: num(closed?.closePrice ?? null), pnl: num(closed?.realizedPnlUsd ?? null) });
    paperClosed += 1;
  }
  return { live: users.length, paperClosed };
}
