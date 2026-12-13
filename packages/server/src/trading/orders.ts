import { D, Decimal, orderDirection, orderSide, tokenKey, triggerHit, triggerProblem, normalizeAddress, type ChainKey, type OrderType, type OrderView, HOME_USDC_DECIMALS } from "@firstlight/core";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "../db/client";
import { AppError, conflict, notFound, unprocessable } from "../errors";
import { HttpError } from "../http";
import { logger } from "../logger";
import { getPricesFilled, getTokenDetail, markActive } from "../market/service";
import { notify } from "../notifications";
import { activeGrant, createQuote, executeTrade, isPaperMode, tokenRefFor, usdcBalance } from "./service";
import { serverSigningConfigured, solanaSigningConfigured } from "./signer";

/**
 * Limit, stop-buy, stop-loss and take-profit orders. This app watches each one and, when its trigger hits, fires
 * a normal market order: Jupiter or Flash on Solana, Flash for tokens on other chains. So the money always comes
 * from and returns to the account's Solana USDC, every fill goes through the same checks as a tap, and an agent's
 * orders fill from its own wallet. These need the workers running, and the fill price is the market's at that
 * moment. (Flash can rest orders itself, but only same-chain on EVM, which isn't where this account's money is.)
 */
export type OrderRow = typeof schema.orders.$inferSelect;

const MAX_ATTEMPTS = 5;

function toView(row: OrderRow, token: OrderView["token"]): OrderView {
  return {
    id: row.id,
    type: row.type as OrderType,
    side: row.side as "buy" | "sell",
    token,
    amountUsd: row.amountUsd,
    sellPct: row.sellPct,
    triggerPriceUsd: row.triggerPriceUsd,
    status: row.status as OrderView["status"],
    error: row.error,
    tradeId: row.tradeId,
    restsOnChain: row.engine === "flash",
    createdAt: row.createdAt.toISOString(),
    closedAt: row.closedAt?.toISOString() ?? null,
  };
}

/** Firing an order signs from the wallet that spends: the Solana one, except a sell of a token on an EVM chain. */
async function requireLiveSigner(userId: string, chain: ChainKey, side: "buy" | "sell") {
  if (isPaperMode()) return;
  const grant = await activeGrant(userId);
  const signer = side === "buy" || chain === "solana" ? solanaSigningConfigured() : serverSigningConfigured();
  if (!signer || !grant || grant.expiresAt.getTime() < Date.now()) {
    throw conflict("needs_one_tap", "Turn on one-tap trading to place orders.");
  }
}

export async function placeOrder(userId: string, input: { chain: ChainKey; address: string; type: OrderType; triggerPriceUsd: string; amountUsd?: string; sellPct?: number }): Promise<OrderView> {
  const address = normalizeAddress(input.chain, input.address);
  const side = orderSide(input.type);
  await requireLiveSigner(userId, input.chain, side);
  const detail = await getTokenDetail(input.chain, address);
  if (!detail?.priceUsd) throw unprocessable("no_price", "This token has no live price right now.");
  const problem = triggerProblem(input.type, input.triggerPriceUsd, detail.priceUsd);
  if (problem) throw unprocessable("bad_trigger", problem);

  let qty: string;
  if (side === "buy") {
    const amount = D(input.amountUsd ?? 0).toDecimalPlaces(HOME_USDC_DECIMALS, Decimal.ROUND_DOWN);
    if (amount.lte(0)) throw unprocessable("amount_too_small", "Enter an amount to buy.");
    const balance = await usdcBalance(userId);
    if (amount.gt(balance.spendable)) throw unprocessable("insufficient_balance", "You don't have enough USDC for this order.", balance);
    qty = amount.toFixed();
  } else {
    const held = await db().query.positions.findFirst({
      where: and(eq(schema.positions.userId, userId), eq(schema.positions.tokenChain, input.chain), eq(schema.positions.tokenAddr, address), sql`${schema.positions.closedAt} is null`),
    });
    if (!held || D(held.qty).lte(0)) throw unprocessable("no_position", "You don't hold this token.");
    const pct = input.sellPct ?? 100;
    qty = (pct === 100 ? D(held.qty) : D(held.qty).mul(pct).div(100)).toDecimalPlaces(detail.decimals ?? 18, Decimal.ROUND_DOWN).toFixed();
  }

  const engine = "app" as const;
  const [row] = await db()
    .insert(schema.orders)
    .values({
      userId,
      tokenChain: input.chain,
      tokenAddr: address,
      type: input.type,
      side,
      amountUsd: side === "buy" ? qty : null,
      sellPct: side === "sell" ? (input.sellPct ?? 100) : null,
      triggerPriceUsd: input.triggerPriceUsd,
      engine,
      status: "open",
    })
    .returning();
  if (!row) throw new Error("Order insert returned nothing.");

  await markActive(input.chain, address);
  await db().insert(schema.auditLog).values({ userId, action: "order_placed", detail: { orderId: row.id, type: input.type, chain: input.chain, token: address, engine, triggerPriceUsd: input.triggerPriceUsd } });
  return toView(row, await tokenRefFor(input.chain, address));
}

export async function listOrders(userId: string, opts: { status?: "open" | "all"; chain?: ChainKey; address?: string } = {}): Promise<OrderView[]> {
  const rows = await db()
    .select()
    .from(schema.orders)
    .where(
      and(
        eq(schema.orders.userId, userId),
        opts.status === "open" ? inArray(schema.orders.status, ["open", "triggered"]) : undefined,
        opts.chain ? eq(schema.orders.tokenChain, opts.chain) : undefined,
        opts.chain && opts.address ? eq(schema.orders.tokenAddr, normalizeAddress(opts.chain, opts.address)) : undefined,
      ),
    )
    .orderBy(desc(schema.orders.createdAt))
    .limit(100);
  return Promise.all(rows.map(async (r) => toView(r, await tokenRefFor(r.tokenChain, r.tokenAddr))));
}

export async function cancelOrder(userId: string, id: string): Promise<OrderView> {
  const row = await db().query.orders.findFirst({ where: and(eq(schema.orders.id, id), eq(schema.orders.userId, userId)) });
  if (!row) throw notFound("Order");
  if (row.status !== "open") throw conflict("not_open", "This order isn't open any more.");
  const [updated] = await db().update(schema.orders).set({ status: "cancelled", closedAt: new Date(), updatedAt: new Date() }).where(and(eq(schema.orders.id, id), eq(schema.orders.status, "open"))).returning();
  if (!updated) throw conflict("not_open", "This order isn't open any more.");
  await db().insert(schema.auditLog).values({ userId, action: "order_cancelled", detail: { orderId: id } });
  return toView(updated, await tokenRefFor(row.tokenChain, row.tokenAddr));
}

function friendly(err: unknown): string {
  if (err instanceof AppError) return err.message;
  if (err instanceof HttpError) {
    if (err.status === 429) return "The trading venue is busy. Try again in a moment.";
    try {
      const parsed = JSON.parse(err.body) as { error?: { message?: string } };
      if (parsed.error?.message) return parsed.error.message.replace(/^flash order submission failed:\s*/i, "");
    } catch {
      // Not JSON, so fall through.
    }
    return "The trading venue refused this order.";
  }
  return err instanceof Error ? err.message.slice(0, 200) : "The order couldn't be placed.";
}

/** A brief outage or a venue hiccup shouldn't lose someone's stop-loss, so these get another try. */
function isTemporary(err: unknown): boolean {
  if (err instanceof AppError) return err.status >= 500 || err.code === "no_route" || err.code === "market_data_busy";
  return err instanceof HttpError ? err.status === 429 || err.status >= 500 : true;
}

async function closeWithFailure(row: OrderRow, reason: string) {
  await db().update(schema.orders).set({ status: "failed", error: reason, closedAt: new Date(), updatedAt: new Date() }).where(eq(schema.orders.id, row.id));
  const token = await tokenRefFor(row.tokenChain, row.tokenAddr);
  await notify(row.userId, { type: "trade_update", message: `Your ${token.symbol} order couldn't run: ${reason}`, tokenChain: row.tokenChain, tokenAddr: row.tokenAddr }, { push: true });
}

/** Worker: fires the orders this app is watching. Runs under a lease, so only one worker does it. */
export async function checkWatchedOrders(limit = 200): Promise<number> {
  const open = await db().select().from(schema.orders).where(and(eq(schema.orders.engine, "app"), eq(schema.orders.status, "open"))).orderBy(asc(schema.orders.createdAt)).limit(limit);
  if (!open.length) return 0;
  await Promise.all(open.map((o) => markActive(o.tokenChain as ChainKey, o.tokenAddr)));
  const prices = await getPricesFilled(open.map((o) => tokenKey(o.tokenChain as ChainKey, o.tokenAddr)));
  for (const row of open) {
    const price = prices.get(tokenKey(row.tokenChain as ChainKey, row.tokenAddr));
    if (!price || !triggerHit(orderDirection(row.type as OrderType), row.triggerPriceUsd, price)) continue;
    // Claiming first means a slow trade can never fire twice.
    const [claimed] = await db().update(schema.orders).set({ status: "triggered", updatedAt: new Date() }).where(and(eq(schema.orders.id, row.id), eq(schema.orders.status, "open"))).returning();
    if (!claimed) continue;
    logger.info({ orderId: row.id, type: row.type, price }, "order triggered");
    try {
      const quote = await createQuote(row.userId, {
        chain: row.tokenChain as ChainKey,
        address: row.tokenAddr,
        side: row.side as "buy" | "sell",
        ...(row.side === "buy" ? { amountUsd: row.amountUsd! } : { sellPct: row.sellPct ?? 100 }),
      });
      // Nobody's there to accept a high price impact, so a background buy stops rather than fill at it.
      const needsPerson = quote.confirmReasons.find((r) => r.attended);
      if (needsPerson) throw unprocessable("blocked", needsPerson.message);
      const trade = await executeTrade(row.userId, { quoteId: quote.id, idempotencyKey: `order:${row.id}:${row.attempts}`, confirmed: true });
      await db().update(schema.orders).set({ tradeId: trade.id, updatedAt: new Date() }).where(eq(schema.orders.id, row.id));
      if (trade.status === "failed") await closeWithFailure(row, trade.error ?? "The trade didn't go through.");
    } catch (err) {
      const attempts = row.attempts + 1;
      if (isTemporary(err) && attempts < MAX_ATTEMPTS) {
        logger.warn({ orderId: row.id, attempts, err: friendly(err) }, "order will try again");
        await db().update(schema.orders).set({ status: "open", attempts, updatedAt: new Date() }).where(eq(schema.orders.id, row.id));
      } else {
        await closeWithFailure(row, friendly(err));
      }
    }
  }
  return open.length;
}
