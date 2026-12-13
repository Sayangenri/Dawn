import { randomUUID } from "node:crypto";
import {
  CAP_DEFAULTS,
  CHAINS,
  COPY_BUY_CAP_USD,
  D,
  Decimal,
  EMPTY_POSITION,
  GUARDRAILS,
  TERMINAL_STATUSES,
  applyBuy,
  applySell,
  formatCompactUsd,
  checkSpendCaps,
  fromBaseUnits,
  normalizeAddress,
  resolveSlippage,
  tokenKey,
  type ChainKey,
  type ExecStep,
  type GuardrailIssue,
  type GuardrailResult,
  type PositionState,
  type ProviderId,
  type QuoteRequest,
  type QuoteView,
  type SignerStatus,
  type StepResult,
  type TokenRef,
  type TradeCardView,
  type TradeStatus,
  type TradeView,
} from "@firstlight/core";
import { and, desc, eq, gt, inArray, isNull, notInArray, lt, or, sql } from "drizzle-orm";
import { db, schema, type Db } from "../db/client";
import { env } from "../env";
import { AppError, badRequest, conflict, forbidden, notFound, unprocessable } from "../errors";
import { HttpError } from "../http";
import { logger } from "../logger";
import { getSnapshot, getTokenDetail, rememberToken } from "../market/service";
import { notify, notifyFollowers } from "../notifications";
import { resolveClosedTheses } from "../theses";
import { homeUsdcBalance, tokenBalance } from "../onchain";
import { lamportsOf } from "../solana";
import {
  PROVIDERS,
  connectorReceived,
  finishTwoStep,
  isTwoStep,
  paperFill,
  quoteLeg,
  secondLegRequest,
  type ProviderQuote,
  type RouteRequest,
  type StatusUpdate,
  type TwoStepRoute,
} from "../providers";
import { CHANNELS, KEYS, publish, redis } from "../redis";
import { statsChanged } from "../stats";
import { applyGuardrails, raceQuotes, withinTolerance, type RaceAlternative } from "../routing/engine";
import { HOME_CHAIN, HOME_USDC_DECIMALS, SOL_DECIMALS, WSOL_MINT, sellableLamports, stockToken } from "@firstlight/core";
import { marketStatus, sharePriceFor } from "../stocks";
import { loadSigningWallets, performServerStep, serverSigningConfigured, solanaSigningConfigured, type SigningWallets } from "./signer";
import { gaslessEnabled } from "./sponsor";

/** How long a shown price stays good, and how long we keep the record for a one-time re-quote. */
const QUOTE_FRESH_MS = 30_000;
const QUOTE_RECORD_TTL_S = 180;
const MAX_STEPS = 10;
const UNSUBMITTED_TIMEOUT_MS = 2 * 60_000;
/** A two-step trade's second order gets this many tries before the stablecoin is handed to the person. */
const TWO_STEP_MAX_ATTEMPTS = 6;
const TWO_STEP_RETRY_MS = 30_000;
/** A try counts as still running this long, so it isn't started again while it signs. */
const TWO_STEP_SUBMIT_GUARD_MS = 2 * 60_000;
/** The second order must keep this share of the value going in. Otherwise holding the stablecoin is better. */
const TWO_STEP_MIN_VALUE_KEPT = 0.9;

export interface QuoteRecord {
  id: string;
  userId: string;
  request: RouteRequest;
  winner: ProviderQuote;
  alternatives: RaceAlternative[];
  guardrails: GuardrailResult;
  token: TokenRef;
  /** sharePriceUsd is per raw token unit (share price times the xStock multiplier), comparable to the trade price. */
  tokenSafety: { liquidityUsd: string | null; riskFlagged: boolean; denylisted: boolean; sharePriceUsd?: string | null; marketOpen?: boolean; oracleFresh?: boolean };
  copy: QuoteView["copy"];
  slippage: number;
  createdAt: number;
  expiresAt: number;
}

interface ExecState {
  request: RouteRequest;
  quote: ProviderQuote;
  completed: StepResult[];
  mode: "server" | "wallet" | "paper";
  pendingSteps: ExecStep[] | null;
  reQuoted: boolean;
  slippage: number;
}

export function isPaperMode(): boolean {
  return env().TRADING_MODE === "paper";
}

export async function usdcBalance(userId: string): Promise<{ usdc: string; spendable: string; withdrawable: string; sol: string | null }> {
  if (isPaperMode()) {
    const user = await db().query.users.findFirst({ where: eq(schema.users.id, userId) });
    const balance = user?.paperBalanceUsd ?? "0";
    return { usdc: D(balance).toFixed(), spendable: D(balance).toFixed(), withdrawable: D(balance).toFixed(), sol: null };
  }
  const wallets = await loadSigningWallets(userId);
  // A wallet still being set up holds nothing yet.
  if (!wallets.solanaAddress) return { usdc: "0", spendable: "0", withdrawable: "0", sol: null };
  const [raw, lamports] = await Promise.all([homeUsdcBalance(wallets.solanaAddress), lamportsOf(wallets.solanaAddress).catch(() => null)]);
  const usdc = fromBaseUnits(raw, HOME_USDC_DECIMALS);
  // Network fees are SOL, never this USDC, and the app covers them, so all of it can be traded or withdrawn.
  return { usdc, spendable: usdc, withdrawable: usdc, sol: lamports === null ? null : fromBaseUnits(lamports, SOL_DECIMALS) };
}

async function spentToday(userId: string): Promise<string> {
  const since = new Date(Date.now() - 86_400_000);
  const [row] = await db()
    .select({ total: sql<string>`coalesce(sum(${schema.trades.usdIn}), 0)` })
    .from(schema.trades)
    .where(
      and(
        eq(schema.trades.userId, userId),
        eq(schema.trades.side, "buy"),
        gt(schema.trades.createdAt, since),
        inArray(schema.trades.status, ["pending", "source_confirmed", "filled"]),
      ),
    );
  // Perp collateral counts too, so one daily limit covers both. A partial close's booked slice opened earlier, so it's left out.
  const [perps] = await db()
    .select({ total: sql<string>`coalesce(sum(${schema.perpPositions.collateralUsd}), 0)` })
    .from(schema.perpPositions)
    .where(
      and(
        eq(schema.perpPositions.userId, userId),
        gt(schema.perpPositions.createdAt, since),
        notInArray(schema.perpPositions.status, ["failed", "cancelled"]),
        sql`(${schema.perpPositions.openedAt} is null or ${schema.perpPositions.openedAt} >= ${schema.perpPositions.createdAt} - interval '1 minute')`,
      ),
    );
  return D(row?.total ?? "0").add(perps?.total ?? "0").toFixed();
}

export async function activeGrant(userId: string) {
  return db().query.signerGrants.findFirst({
    where: and(eq(schema.signerGrants.userId, userId), isNull(schema.signerGrants.revokedAt)),
    orderBy: desc(schema.signerGrants.grantedAt),
  });
}

export async function signerStatus(userId: string): Promise<SignerStatus> {
  const grant = await activeGrant(userId);
  const spent = await spentToday(userId);
  const active = !!grant && grant.expiresAt.getTime() > Date.now();
  // Solana needs no standing approval (Flash delegates per order), so live accounts are always set up. Paper
  // accounts keep the recorded step, so the onboarding flow behaves the same in both.
  const flashApproved = isPaperMode() ? !!grant?.approvalTx : true;
  return {
    active,
    grantedAt: grant?.grantedAt.toISOString() ?? null,
    expiresAt: grant?.expiresAt.toISOString() ?? null,
    perTradeCapUsd: D(grant?.perTradeCapUsd ?? CAP_DEFAULTS.perTradeUsd).toFixed(),
    dailyCapUsd: D(grant?.dailyCapUsd ?? CAP_DEFAULTS.dailyUsd).toFixed(),
    spentTodayUsd: D(spent).toFixed(),
    flashApproved,
    approvalTx: grant?.approvalTx ?? null,
  };
}

function capIssue(reason: "per_trade" | "daily"): GuardrailIssue {
  return reason === "per_trade"
    ? { code: "size_over_pool_share", message: "This is above your per-trade limit for one-tap." }
    : { code: "size_over_pool_share", message: "This would pass your daily limit for one-tap." };
}

interface OneTapDecision {
  oneTap: boolean;
  confirmReasons: GuardrailIssue[];
  signerReady: boolean;
}

async function decideOneTap(record: QuoteRecord): Promise<OneTapDecision> {
  const confirmReasons = [...record.guardrails.confirm];
  const status = await signerStatus(record.userId);
  if (record.request.side === "buy" && status.active) {
    const caps = checkSpendCaps({
      amountUsd: record.request.notionalUsd,
      spentTodayUsd: status.spentTodayUsd,
      perTradeCapUsd: status.perTradeCapUsd,
      dailyCapUsd: status.dailyCapUsd,
    });
    if (!caps.allowed) confirmReasons.push(capIssue(caps.reason!));
  }
  // Buys spend Solana USDC and Solana tokens sell from the Solana wallet. Only a sell of a token on an EVM chain
  // is signed by the EVM wallet.
  const usesSolana = record.request.side === "buy" || record.request.chain === "solana";
  const signerReady = status.active && (isPaperMode() || (usesSolana ? solanaSigningConfigured() : serverSigningConfigured()));
  // Swapping native SOL wraps or unwraps it with a plain SOL transfer and an account close, which the signer's
  // policy refuses on purpose (they're also how a wallet would be drained). The person confirms those themselves.
  if (!isPaperMode() && record.request.chain === "solana" && record.request.address === WSOL_MINT && record.winner.provider === "jupiter") {
    confirmReasons.push({ code: "wallet_confirm", message: "Trades of SOL itself are confirmed in your wallet." });
  }
  return { oneTap: signerReady && confirmReasons.length === 0 && record.guardrails.blocked.length === 0, confirmReasons, signerReady };
}

async function recordToView(record: QuoteRecord): Promise<QuoteView> {
  const { request: req, winner } = record;
  const decision = await decideOneTap(record);
  const isBuy = req.side === "buy";
  const out = D(winner.expectedOut);
  const price = isBuy
    ? out.gt(0)
      ? D(req.usdcIn!).div(out).toFixed()
      : req.priceUsd
    : D(req.qtyIn!).gt(0)
      ? out.div(req.qtyIn!).toFixed()
      : req.priceUsd;
  return {
    id: record.id,
    side: req.side,
    token: record.token,
    amountInUsd: req.notionalUsd,
    expectedQty: isBuy ? winner.expectedOut : req.qtyIn!,
    qtyIn: isBuy ? null : req.qtyIn!,
    expectedOutUsd: winner.netOutputUsd,
    priceUsd: price,
    feeUsd: winner.feeUsd,
    gasUsd: winner.gasUsd,
    etaSeconds: winner.etaSeconds,
    priceImpact: winner.priceImpact,
    slippage: record.slippage,
    warnings: record.guardrails.warnings,
    confirmReasons: decision.confirmReasons,
    blocked: record.guardrails.blocked,
    oneTap: decision.oneTap,
    expiresAt: record.expiresAt,
    route: {
      provider: winner.provider,
      crossChain: winner.crossChain,
      alternatives: record.alternatives.map(({ provider, netOutputUsd, error, latencyMs }) => ({ provider, netOutputUsd, error, latencyMs })),
      sponsoredSetup: winner.sponsoredSetup,
      needsSetup: winner.needsSetup,
    },
    copy: record.copy,
  };
}

async function openPosition(userId: string, chain: ChainKey, address: string, tx: Db = db()) {
  return tx.query.positions.findFirst({
    where: and(
      eq(schema.positions.userId, userId),
      eq(schema.positions.tokenChain, chain),
      eq(schema.positions.tokenAddr, normalizeAddress(chain, address)),
      isNull(schema.positions.closedAt),
    ),
  });
}

/** Trims to what the token can actually represent, so a provider never sees excess precision. */
function truncateToDecimals(qty: Decimal, decimals: number | null): string {
  return qty.toDecimalPlaces(decimals ?? 18, Decimal.ROUND_DOWN).toFixed();
}

export async function createQuote(userId: string, input: QuoteRequest): Promise<QuoteView> {
  const { chain, side } = input;
  const address = normalizeAddress(chain, input.address);
  const user = await db().query.users.findFirst({ where: eq(schema.users.id, userId) });
  if (!user) throw notFound("Account");

  const detail = await getTokenDetail(chain, address);
  if (!detail) throw notFound("Token");
  if (!detail.priceUsd) throw unprocessable("no_price", "This token has no live price right now.");

  const wallets = await loadSigningWallets(userId);
  if (chain === "solana" && !wallets.solanaAddress) {
    throw unprocessable("no_solana_wallet", "Your Solana wallet isn't ready yet. Try signing out and back in.");
  }

  let usdcIn: string | undefined;
  let qtyIn: string | undefined;
  let notionalUsd: string;
  let copy: QuoteView["copy"] = null;

  if (side === "buy") {
    let amount = D(input.amountUsd!);
    if (input.copyThesisId) {
      const thesis = await db().query.theses.findFirst({ where: eq(schema.theses.id, input.copyThesisId) });
      if (!thesis) throw notFound("Thesis");
      // Copy-buys are capped so followers can't become one poster's exit liquidity.
      amount = Decimal.min(amount, COPY_BUY_CAP_USD);
      copy = { thesisId: thesis.id, authorEntry: thesis.authorAvgEntry, capUsd: COPY_BUY_CAP_USD };
    }
    // No minimum of our own. USDC just can't go below 6 decimals, and routes refuse what they can't serve.
    amount = amount.toDecimalPlaces(HOME_USDC_DECIMALS, Decimal.ROUND_DOWN);
    if (amount.lte(0)) throw badRequest("amount_too_small", "That's smaller than USDC can represent.");
    const balance = await usdcBalance(userId);
    if (amount.gt(balance.spendable)) {
      throw unprocessable("insufficient_balance", "You don't have enough USDC for this trade.", balance);
    }
    usdcIn = amount.toFixed();
    notionalUsd = usdcIn;
  } else {
    const position = await openPosition(userId, chain, address);
    if (!position) throw unprocessable("no_position", "You don't hold this token.");
    let held = D(position.qty);
    if (!isPaperMode()) {
      const owner = chain === "solana" ? wallets.solanaAddress! : wallets.evmAddress;
      if (chain === "solana" && address === WSOL_MINT) {
        // Native SOL: keep enough back for rent and future fees, or the wallet can't sign anything afterwards.
        const lamports = await lamportsOf(owner).catch(() => null);
        if (lamports !== null) held = D(fromBaseUnits(sellableLamports(lamports), SOL_DECIMALS));
      } else {
        const onChain = await tokenBalance(chain, address, owner).catch(() => null);
        if (onChain !== null) held = D(onChain);
      }
    }
    const qty = input.sellPct === 100 ? held : held.mul(input.sellPct!).div(100);
    qtyIn = truncateToDecimals(qty, detail.decimals);
    if (D(qtyIn).lte(0)) throw unprocessable("no_position", "There's nothing to sell.");
    notionalUsd = D(qtyIn).mul(detail.priceUsd).toFixed();
  }

  const request: RouteRequest = {
    side,
    chain,
    address,
    decimals: detail.decimals,
    usdcIn,
    qtyIn,
    evmAddress: wallets.evmAddress,
    solanaAddress: wallets.solanaAddress,
    priceUsd: detail.priceUsd,
    notionalUsd,
  };
  const { winner, alternatives } = await raceQuotes(request, { liquidityUsd: detail.liquidityUsd });
  if (!winner) {
    const reason = alternatives.find((a) => a.error)?.error;
    logger.warn({ chain, address, side, reason }, "no route");
    const message = D(notionalUsd).lt(1) ? "No route can take an amount this small. Try a larger one." : "No route is available for this trade right now.";
    throw unprocessable("no_route", message, { alternatives });
  }
  // A tokenized stock is also checked against the real share price (Pyth, or Pacifica's oracle).
  const isStock = !!stockToken(address) && chain === HOME_CHAIN;
  const [share, market] = isStock ? await Promise.all([sharePriceFor(chain, address), marketStatus()]) : [undefined, undefined];
  const tokenSafety: QuoteRecord["tokenSafety"] = {
    liquidityUsd: detail.liquidityUsd,
    riskFlagged: detail.riskFlagged,
    denylisted: false,
    ...(isStock ? { sharePriceUsd: share?.rawPriceUsd ?? null, marketOpen: market?.open ?? true, oracleFresh: share?.fresh ?? false } : {}),
  };
  const token: TokenRef = { chain, address, symbol: detail.symbol, name: detail.name, imageUrl: detail.imageUrl };
  const now = Date.now();
  const record: QuoteRecord = {
    id: randomUUID(),
    userId,
    request,
    winner,
    alternatives,
    guardrails: applyGuardrails(request, winner, tokenSafety),
    token,
    tokenSafety,
    copy,
    slippage: resolveSlippage(!winner.crossChain),
    createdAt: now,
    expiresAt: now + QUOTE_FRESH_MS,
  };
  await redis().set(KEYS.quote(record.id), JSON.stringify(record), "EX", QUOTE_RECORD_TTL_S);
  await rememberToken(token, detail.decimals);
  return recordToView(record);
}

export function tradeToView(row: typeof schema.trades.$inferSelect, token: TokenRef): TradeView {
  const state = row.execState as ExecState | null;
  return {
    id: row.id,
    side: row.side,
    token,
    status: row.status,
    usdIn: row.usdIn,
    usdOut: row.usdOut,
    qty: row.qty,
    priceUsd: row.priceUsd,
    feeUsd: row.feeUsd,
    pnlUsd: row.pnlUsd,
    closedPosition: row.closedPosition,
    provider: row.provider as ProviderId,
    srcChain: row.srcChain as ChainKey,
    srcTx: row.srcTx,
    dstTx: row.dstTx,
    isPaper: row.isPaper,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    filledAt: row.filledAt?.toISOString() ?? null,
    pendingSteps: row.status === "awaiting_signature" ? (state?.pendingSteps ?? null) : null,
  };
}

/** Only a sale that closed a position gets a card. Entry and exit are what the person actually paid and got. */
export async function tradeCard(id: string): Promise<TradeCardView | null> {
  const [row] = await db().select({ trade: schema.trades, username: schema.users.username }).from(schema.trades).innerJoin(schema.users, eq(schema.users.id, schema.trades.userId)).where(eq(schema.trades.id, id));
  if (!row) return null;
  const { trade } = row;
  if (trade.side !== "sell" || trade.status !== "filled" || !trade.closedPosition || trade.pnlUsd === null || !trade.usdOut || !trade.qty || D(trade.qty).lte(0)) return null;
  const cost = D(trade.usdOut).sub(trade.pnlUsd);
  const token = await tokenRefFor(trade.tokenChain, trade.tokenAddr);
  return {
    id: trade.id,
    symbol: token.symbol,
    username: row.username,
    entryPriceUsd: cost.div(trade.qty).toFixed(),
    exitPriceUsd: D(trade.usdOut).div(trade.qty).toFixed(),
    returnPct: cost.gt(0) ? D(trade.pnlUsd).div(cost).mul(100).toNumber() : 0,
  };
}

export async function tokenRefFor(chain: string, address: string): Promise<TokenRef> {
  const row = await db().query.tokens.findFirst({ where: and(eq(schema.tokens.chain, chain), eq(schema.tokens.address, address)) });
  return {
    chain: chain as ChainKey,
    address,
    symbol: row?.symbol ?? "?",
    name: row?.name ?? "Unknown",
    imageUrl: row?.imageUrl ?? null,
  };
}

async function publishTrade(tradeId: string) {
  const row = await db().query.trades.findFirst({ where: eq(schema.trades.id, tradeId) });
  if (!row) return null;
  const view = tradeToView(row, await tokenRefFor(row.tokenChain, row.tokenAddr));
  await publish(CHANNELS.user(row.userId), { type: "trade", trade: view });
  return view;
}

async function audit(userId: string, action: string, detail: unknown) {
  await db().insert(schema.auditLog).values({ userId, action, detail: detail as object });
}

export function friendlyFailure(err: unknown): string {
  if (err instanceof AppError) return err.message;
  if (err instanceof HttpError) {
    if (err.status === 429) return "The trading venue is busy. Try again in a moment.";
    try {
      const parsed = JSON.parse(err.body) as { error?: { message?: string } | string; message?: string };
      const message = typeof parsed.error === "string" ? parsed.error : (parsed.error?.message ?? parsed.message);
      if (message) return message;
    } catch {
      // Not JSON, so fall through to the generic message.
    }
    return "The trading venue rejected this order.";
  }
  if (err instanceof Error) {
    if (/insufficient funds/i.test(err.message)) return "Not enough balance to cover this and its gas.";
    if (/Refusing to sign/.test(err.message)) return err.message;
    // The signer's policy refused before anything was signed, so this one is ours to fix.
    if (/policy_violation/.test(err.message)) {
      logger.error({ err: err.message.slice(0, 200) }, "ALERT: the signer policy refused a trade");
      return "This route isn't available for your wallet right now. Nothing was sent, and your funds are safe.";
    }
    // Gas estimation runs the trade without sending it, so this failure costs nothing.
    if (err.name === "EstimateGasExecutionError" || /estimate ?gas/i.test(err.message)) return "This trade would fail right now, so nothing was sent.";
    if (/reverted/i.test(err.message)) return "The transaction reverted on-chain.";
  }
  return "The trade couldn't be completed.";
}

export async function executeTrade(
  userId: string,
  input: { quoteId: string; idempotencyKey: string; confirmed?: boolean; copiedFromTradeId?: string },
): Promise<TradeView> {
  const existing = await db().query.trades.findFirst({
    where: and(eq(schema.trades.userId, userId), eq(schema.trades.idempotencyKey, input.idempotencyKey)),
  });
  if (existing) return tradeToView(existing, await tokenRefFor(existing.tokenChain, existing.tokenAddr));

  const raw = await redis().get(KEYS.quote(input.quoteId));
  if (!raw) throw new AppError(410, "quote_expired", "That price expired. Get a new one and try again.");
  let record = JSON.parse(raw) as QuoteRecord;
  if (record.userId !== userId) throw forbidden();

  // Single use: a replayed quote id can't place a second order.
  const fresh = await redis().set(KEYS.quoteUsed(input.quoteId), "1", "EX", QUOTE_RECORD_TTL_S, "NX");
  if (!fresh) throw conflict("quote_used", "That quote was already used.");

  let reQuoted = false;
  if (Date.now() > record.expiresAt) {
    // Expired quote: re-quote once. If the price moved past tolerance, the user decides.
    const previousOut = record.winner.netOutputUsd;
    const next = await raceQuotes(record.request, { liquidityUsd: record.tokenSafety.liquidityUsd });
    if (!next.winner) throw unprocessable("no_route", "No route is available for this trade right now.");
    if (!withinTolerance(previousOut, next.winner.netOutputUsd, GUARDRAILS.requoteTolerance)) {
      throw conflict("price_moved", "The price moved. Check the new quote before trading.");
    }
    record = {
      ...record,
      winner: next.winner,
      alternatives: next.alternatives,
      guardrails: applyGuardrails(record.request, next.winner, record.tokenSafety),
    };
    reQuoted = true;
  }

  if (record.guardrails.blocked.length) {
    throw unprocessable("blocked", record.guardrails.blocked[0]!.message, { blocked: record.guardrails.blocked });
  }

  const decision = await decideOneTap(record);
  if (!decision.oneTap && !input.confirmed) {
    throw conflict("needs_confirm", decision.confirmReasons[0]?.message ?? "Confirm this trade to continue.", {
      reasons: decision.confirmReasons,
    });
  }

  const paper = isPaperMode();
  // Gas sponsorship runs through the server's signer, so a gasless trade always needs a live grant. A
  // trade over a cap has just been confirmed in the app, and it's signed the same way so it costs no gas.
  if (!paper && gaslessEnabled() && !decision.signerReady) {
    throw conflict("needs_one_tap", "Turn on one-tap trading to trade with no gas.");
  }
  const serverSigned = decision.oneTap || (gaslessEnabled() && decision.signerReady && !!input.confirmed);
  const mode: ExecState["mode"] = paper ? "paper" : serverSigned ? "server" : "wallet";
  const { request, winner } = record;
  // The second order is sent in the background, when no wallet is there to sign it.
  if (mode === "wallet" && isTwoStep(winner.raw)) throw conflict("needs_one_tap", "Turn on one-tap trading to trade this token.");
  const state: ExecState = { request, quote: winner, completed: [], mode, pendingSteps: null, reQuoted, slippage: record.slippage };
  const srcChain: ChainKey = request.side === "buy" ? (request.contra?.chain ?? HOME_CHAIN) : request.chain;

  const [trade] = await db()
    .insert(schema.trades)
    .values({
      userId,
      side: request.side,
      tokenChain: request.chain,
      tokenAddr: request.address,
      usdIn: request.side === "buy" ? request.usdcIn : null,
      qty: request.side === "sell" ? request.qtyIn : null,
      provider: winner.provider,
      srcChain,
      status: "pending",
      isPaper: paper,
      idempotencyKey: input.idempotencyKey,
      copiedThesisId: record.copy?.thesisId ?? null,
      copiedFromTradeId: input.copiedFromTradeId ?? null,
      execState: state,
    })
    .returning();
  if (!trade) throw new Error("Trade insert returned nothing.");

  await audit(userId, "trade_created", {
    tradeId: trade.id,
    side: request.side,
    chain: request.chain,
    token: request.address,
    notionalUsd: request.notionalUsd,
    provider: winner.provider,
    mode,
    confirmed: input.confirmed ?? false,
  });
  if (mode === "server") await flagUnusualVolume(userId, trade.id);

  if (paper) {
    await redis().set(`paper:fill:${trade.id}`, String(Date.now() + winner.etaSeconds * 1000), "EX", 600);
    return (await publishTrade(trade.id))!;
  }
  await drive(trade.id);
  return (await publishTrade(trade.id))!;
}

const UNUSUAL_TRADES_PER_MINUTE = 10;

/** A burst of server-signed trades is what a compromised key looks like, so it raises an alert. */
async function flagUnusualVolume(userId: string, tradeId: string) {
  const key = `signer:rate:${userId}`;
  const count = await redis().incr(key);
  if (count === 1) await redis().expire(key, 60);
  if (count > UNUSUAL_TRADES_PER_MINUTE) {
    logger.error({ userId, tradeId, count }, "ALERT: unusual server-signed trade volume");
    await audit(userId, "unusual_volume", { tradeId, tradesLastMinute: count });
  }
}

async function saveState(tradeId: string, patch: Partial<typeof schema.trades.$inferInsert>) {
  await db().update(schema.trades).set({ ...patch, updatedAt: new Date() }).where(eq(schema.trades.id, tradeId));
}

/** Moves a live trade forward until it's submitted, or until the wallet has to sign something. */
async function drive(tradeId: string): Promise<void> {
  const trade = await db().query.trades.findFirst({ where: eq(schema.trades.id, tradeId) });
  if (!trade) return;
  const state = trade.execState as ExecState;
  const provider = PROVIDERS[state.quote.provider];
  const wallets: SigningWallets | null = state.mode === "server" ? await loadSigningWallets(trade.userId) : null;
  const route = state.quote.raw;
  const onSecondLeg = isTwoStep(route) && route.current === 1;

  try {
    for (let i = 0; i < MAX_STEPS; i++) {
      let next;
      try {
        next = await provider.advance({ tradeId, userId: trade.userId, request: state.request, quote: state.quote, completed: state.completed });
      } catch (err) {
        if (await tryRequoteOnce(err, state, tradeId)) continue;
        throw err;
      }
      if ("done" in next) {
        state.pendingSteps = null;
        await saveState(tradeId, {
          status: onSecondLeg ? "source_confirmed" : "pending",
          providerOrderId: next.done.providerOrderId ?? null,
          srcTx: next.done.srcTx ?? trade.srcTx,
          execState: state,
        });
        await audit(trade.userId, "trade_submitted", { tradeId, ...next.done });
        return;
      }
      if (state.mode === "wallet") {
        state.pendingSteps = next.steps;
        await saveState(tradeId, { status: "awaiting_signature", execState: state });
        return;
      }
      for (const step of next.steps) {
        const result = await performServerStep(wallets!, step, { userId: trade.userId, tradeId });
        state.completed.push(result);
        await audit(trade.userId, "signer_used", { tradeId, step: step.id, kind: step.kind, chain: step.chain, txHash: result.txHash ?? null });
        await saveState(tradeId, { execState: state });
      }
    }
    throw new Error("Too many signing steps.");
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : err, tradeId }, "trade failed during execution");
    if (onSecondLeg) {
      // The first order already filled, so this trade can't simply fail. The poller tries again.
      await noteSecondLegFailure(tradeId, state, route, err);
      return;
    }
    await saveState(tradeId, { status: "failed", error: friendlyFailure(err), execState: state });
    await db().insert(schema.providerEvents).values({ provider: state.quote.provider, kind: "fail" });
    await audit(trade.userId, "trade_failed", { tradeId, error: err instanceof Error ? err.message : String(err) });
  }
}

async function noteSecondLegFailure(tradeId: string, state: ExecState, route: TwoStepRoute, err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  route.lastError = message.slice(0, 300);
  route.nextAttemptAt = Date.now() + TWO_STEP_RETRY_MS;
  logger.warn({ tradeId, attempt: route.attempts, err: route.lastError }, "two-step trade's second order failed");
  await saveState(tradeId, { execState: state });
}

/** Writes the next state only if nobody else moved this trade on since it was read. */
async function claimTwoStep(tradeId: string, state: ExecState, route: TwoStepRoute): Promise<boolean> {
  const seen = route.revision;
  route.revision = seen + 1;
  const claimed = await db()
    .update(schema.trades)
    .set({ execState: state, updatedAt: new Date() })
    .where(and(eq(schema.trades.id, tradeId), sql`(${schema.trades.execState} #>> '{quote,raw,revision}')::int = ${seen}`))
    .returning({ id: schema.trades.id });
  return claimed.length > 0;
}

/** Moves a two-step trade on: watches the working order, and sends the second one when the first has filled. */
async function pollTwoStep(trade: typeof schema.trades.$inferSelect, state: ExecState, route: TwoStepRoute): Promise<void> {
  if (!trade.providerOrderId) {
    if (route.current === 1) return startSecondLeg(trade, state, route);
    if (Date.now() - trade.updatedAt.getTime() > UNSUBMITTED_TIMEOUT_MS) {
      await applyStatus(trade.id, { status: "failed", error: "This trade couldn't be submitted." });
    }
    return;
  }
  const leg = route.legs[route.current];
  const update = await PROVIDERS.flash.status({ request: leg.request, quote: state.quote, providerOrderId: trade.providerOrderId, srcTx: trade.srcTx });
  if (!TERMINAL_STATUSES.includes(update.status)) {
    const status = route.current === 1 ? "source_confirmed" : update.status;
    if (status !== trade.status) await applyStatus(trade.id, { ...update, status });
    else await saveState(trade.id, {});
    return;
  }
  if (route.current === 1 && update.status === "filled") {
    await applyStatus(trade.id, finishTwoStep(state.request, route.legs[0].fill!, update));
    return;
  }
  if (route.current === 0 && update.status !== "filled") {
    await applyStatus(trade.id, update);
    return;
  }
  // Either the first order just filled, or the second closed without filling and left the stablecoin in the wallet.
  leg.orderId = trade.providerOrderId;
  if (route.current === 0) {
    leg.fill = update;
    route.current = 1;
    state.completed = [];
    // A retry always starts from a fresh quote, so the first order's re-quote allowance has no use here.
    state.reQuoted = true;
  } else {
    route.lastError = update.error ?? "The second order closed without filling.";
    route.nextAttemptAt = Date.now() + TWO_STEP_RETRY_MS;
  }
  // Clearing the order id is what hands this on, so only one copy of the workers gets past this.
  const moved = await db()
    .update(schema.trades)
    .set({ providerOrderId: null, status: "source_confirmed", srcTx: route.legs[0].fill?.srcTx ?? trade.srcTx, execState: state, updatedAt: new Date() })
    .where(and(eq(schema.trades.id, trade.id), eq(schema.trades.providerOrderId, trade.providerOrderId)))
    .returning({ id: schema.trades.id });
  if (moved.length) await publishTrade(trade.id);
}

async function startSecondLeg(trade: typeof schema.trades.$inferSelect, state: ExecState, route: TwoStepRoute): Promise<void> {
  if (route.nextAttemptAt && Date.now() < route.nextAttemptAt) {
    await saveState(trade.id, {});
    return;
  }
  const grant = await signerStatus(trade.userId);
  if (route.attempts >= TWO_STEP_MAX_ATTEMPTS || !grant.active) return handOverConnector(trade, state, route);

  route.attempts += 1;
  route.nextAttemptAt = Date.now() + TWO_STEP_SUBMIT_GUARD_MS;
  if (!(await claimTwoStep(trade.id, state, route))) return;

  try {
    const { connector } = route;
    const wallets = await loadSigningWallets(trade.userId);
    const held = D(await tokenBalance(state.request.chain, connector.address, wallets.evmAddress));
    // The wallet may hold more of this stablecoin from before, and only what this trade received is for sale.
    const qty = Decimal.min(held, connectorReceived(state.request.side, route.legs[0].fill!)).toDecimalPlaces(connector.decimals, Decimal.ROUND_DOWN);
    if (qty.lte(0)) throw new Error("The first order's stablecoin hasn't shown up in the wallet yet.");
    const request = secondLegRequest(state.request, connector, qty.toFixed());
    const raw = await quoteLeg(request);
    if (D(raw.to.notional).lt(D(raw.from.notional).mul(TWO_STEP_MIN_VALUE_KEPT))) throw new Error(`The second order would only return ${raw.to.notional} of ${raw.from.notional}.`);
    route.legs[1] = { request, raw };
    // An approval from an earlier try still stands. Anything signed against the old quote doesn't.
    state.completed = state.completed.filter((s) => !!s.txHash);
    await saveState(trade.id, { execState: state });
  } catch (err) {
    await noteSecondLegFailure(trade.id, state, route, err);
    return;
  }
  await drive(trade.id);
  await publishTrade(trade.id);
}

/**
 * The second order couldn't go through, or the person turned off one-tap while it waited. The first order
 * did fill, so the money is in the stablecoin. It becomes a normal holding they can sell from their portfolio,
 * and the trade closes on what actually happened.
 */
async function handOverConnector(trade: typeof schema.trades.$inferSelect, state: ExecState, route: TwoStepRoute): Promise<void> {
  if (!(await claimTwoStep(trade.id, state, route))) return;
  const { request } = state;
  const { connector } = route;
  const first = route.legs[0].fill!;
  const received = connectorReceived(request.side, first);
  const original = await tokenRefFor(trade.tokenChain, trade.tokenAddr);
  await rememberToken({ chain: request.chain, address: connector.address, symbol: connector.symbol, name: connector.name, imageUrl: null }, connector.decimals);

  logger.error({ tradeId: trade.id, attempts: route.attempts, err: route.lastError }, "ALERT: a two-step trade stopped at its stablecoin");
  await audit(trade.userId, "two_step_handed_over", { tradeId: trade.id, connector: connector.symbol, received, lastError: route.lastError });

  const fill = { status: "filled" as const, feeUsd: first.feeUsd, revenueUsd: first.revenueUsd, srcTx: first.srcTx, dstTx: first.dstTx };
  if (request.side === "buy") {
    // What this bought in the end is the stablecoin, so that's what the trade and the position record.
    await saveState(trade.id, { tokenAddr: connector.address });
    await applyStatus(trade.id, { ...fill, qty: received, usdIn: first.usdIn, priceUsd: first.usdIn && D(received).gt(0) ? D(first.usdIn).div(received).toFixed() : undefined });
  } else {
    await applyStatus(trade.id, { ...fill, qty: first.qty, usdOut: received, priceUsd: first.qty && D(first.qty).gt(0) ? D(received).div(first.qty).toFixed() : undefined });
    await db().transaction((tx) => applyFillToPosition(tx as unknown as Db, { ...trade, side: "buy", tokenAddr: connector.address, isPaper: false }, { status: "filled", qty: received, usdIn: received }));
  }
  const rounded = D(received).toDecimalPlaces(2).toFixed();
  const message =
    request.side === "buy"
      ? `Your ${original.symbol} buy stopped at ${rounded} ${connector.symbol}. It's in your portfolio, so you can sell it or try ${original.symbol} again.`
      : `Your ${original.symbol} sold, and the ${rounded} ${connector.symbol} couldn't reach your balance yet. It's in your portfolio, so you can sell it from there.`;
  await notify(trade.userId, { type: "trade_update", message, tradeId: trade.id, tokenChain: request.chain, tokenAddr: connector.address }, { push: true });
}

/** Expired at submit: one fresh quote at the same slippage, and only if the price still holds. */
async function tryRequoteOnce(err: unknown, state: ExecState, tradeId: string): Promise<boolean> {
  if (state.reQuoted) return false;
  if (!(err instanceof HttpError) || err.status >= 500 || !/expire|stale|deadline/i.test(err.body)) return false;
  const provider = PROVIDERS[state.quote.provider];
  const next = await provider.quote(state.request).catch(() => null);
  if (!next || !withinTolerance(state.quote.netOutputUsd, next.netOutputUsd, GUARDRAILS.requoteTolerance)) return false;
  state.quote = next;
  state.reQuoted = true;
  // Keep on-chain work like approvals, but anything signed against the old quote must be redone.
  state.completed = state.completed.filter((s) => !!s.txHash);
  await saveState(tradeId, { execState: state });
  return true;
}

/** Results for steps the wallet just signed. Picks the trade back up from where it paused. */
export async function submitWalletSteps(userId: string, tradeId: string, results: StepResult[]): Promise<TradeView> {
  const trade = await db().query.trades.findFirst({ where: and(eq(schema.trades.id, tradeId), eq(schema.trades.userId, userId)) });
  if (!trade) throw notFound("Trade");
  if (trade.status !== "awaiting_signature") throw conflict("not_awaiting", "This trade isn't waiting for a signature.");
  const state = trade.execState as ExecState;
  const expected = new Set((state.pendingSteps ?? []).map((s) => s.id));
  for (const result of results) {
    if (!expected.has(result.id)) throw badRequest("unknown_step", "That signature isn't for this trade.");
    state.completed.push(result);
  }
  state.pendingSteps = null;
  await saveState(tradeId, { status: "pending", execState: state });
  await drive(tradeId);
  return (await publishTrade(tradeId))!;
}

/** Applies a provider status to a trade. On a fill, updates the position exactly once. */
export async function applyStatus(tradeId: string, update: StatusUpdate): Promise<void> {
  const outcome = await db().transaction(async (tx) => {
    const [trade] = await tx.select().from(schema.trades).where(eq(schema.trades.id, tradeId)).for("update");
    if (!trade) return null;
    if (TERMINAL_STATUSES.includes(trade.status as TradeStatus)) return null;
    const terminal = TERMINAL_STATUSES.includes(update.status);
    const fields: Partial<typeof schema.trades.$inferInsert> = {
      status: update.status,
      updatedAt: new Date(),
      ...(update.srcTx ? { srcTx: update.srcTx } : {}),
      ...(update.dstTx ? { dstTx: update.dstTx } : {}),
      ...(update.error ? { error: update.error } : {}),
    };
    if (update.status === "filled") {
      if (!update.qty || D(update.qty).lte(0)) {
        fields.status = "failed";
        fields.error = "The fill reported no tokens.";
      } else {
        fields.qty = update.qty;
        fields.priceUsd = update.priceUsd ?? null;
        fields.feeUsd = update.feeUsd ?? null;
        fields.revenueUsd = update.revenueUsd ?? "0";
        fields.filledAt = new Date();
        fields.applied = true;
        if (update.usdIn) fields.usdIn = update.usdIn;
        if (update.usdOut) fields.usdOut = update.usdOut;
        const sale = await applyFillToPosition(tx as unknown as Db, trade, update);
        if (sale) {
          fields.pnlUsd = sale.pnlUsd;
          fields.closedPosition = sale.closed;
        }
      }
    }
    await tx.update(schema.trades).set(fields).where(eq(schema.trades.id, tradeId));
    return { trade, status: fields.status as TradeStatus, terminal };
  });
  if (!outcome) return;
  if (outcome.terminal) {
    await db()
      .update(schema.orders)
      .set({ status: outcome.status === "filled" ? "filled" : "failed", error: outcome.status === "filled" ? null : (update.error ?? "The trade didn't go through."), closedAt: new Date(), updatedAt: new Date() })
      .where(eq(schema.orders.tradeId, tradeId));
  }
  if (outcome.status === "filled" && outcome.trade.side === "sell") {
    await resolveClosedTheses({ userId: outcome.trade.userId }).catch((err: unknown) => logger.warn({ tradeId, err: err instanceof Error ? err.message : err }, "thesis resolve failed"));
  }
  await publishTrade(tradeId);
  if (outcome.status === "filled") await statsChanged();
  if (outcome.terminal) {
    await db()
      .insert(schema.providerEvents)
      .values({ provider: outcome.trade.provider, kind: outcome.status === "filled" ? "fill" : "fail" });
    await notifyTradeResult(outcome.trade, outcome.status);
  }
}

const BUY_ALERT_WINDOW_MS = 3_600_000;

/**
 * Worker: announces filled buys that haven't been yet. It reads the trades table rather than hanging off
 * the fill, so an alert goes out whichever process recorded the fill, or if that process died straight after.
 */
export async function sendBuyAlerts(limit = 50): Promise<number> {
  const due = await db()
    .select()
    .from(schema.trades)
    .where(and(eq(schema.trades.side, "buy"), eq(schema.trades.status, "filled"), isNull(schema.trades.followersNotifiedAt), gt(schema.trades.filledAt, new Date(Date.now() - BUY_ALERT_WINDOW_MS))))
    .orderBy(schema.trades.filledAt)
    .limit(limit);
  let sent = 0;
  for (const trade of due) {
    // Claiming first means two workers can't announce the same buy twice.
    const claimed = await db().update(schema.trades).set({ followersNotifiedAt: new Date() }).where(and(eq(schema.trades.id, trade.id), isNull(schema.trades.followersNotifiedAt))).returning({ id: schema.trades.id });
    if (!claimed.length) continue;
    try {
      await notifyFollowersOfBuy(trade);
      sent += 1;
    } catch (err) {
      logger.warn({ tradeId: trade.id, err: err instanceof Error ? err.message : err }, "follower fan-out failed");
    }
  }
  return sent;
}

/** Tells followers what someone just bought, and how big the token is around that moment. */
async function notifyFollowersOfBuy(trade: typeof schema.trades.$inferSelect) {
  const [buyer, token, snapshot] = await Promise.all([
    db().query.users.findFirst({ where: eq(schema.users.id, trade.userId) }),
    tokenRefFor(trade.tokenChain, trade.tokenAddr),
    getSnapshot(trade.tokenChain as ChainKey, trade.tokenAddr).catch(() => null),
  ]);
  if (!buyer) return;
  const marketCap = snapshot?.marketCapUsd ?? snapshot?.fdvUsd;
  await notifyFollowers(trade.userId, {
    type: "followed_buy",
    actorId: trade.userId,
    tokenChain: trade.tokenChain,
    tokenAddr: trade.tokenAddr,
    message: `${buyer.username} bought ${token.symbol}${marketCap ? ` at ${formatCompactUsd(marketCap)} market cap` : ""}`,
  });
}

/** Returns what a sale realized and whether it closed the position. Null when there's nothing to report. */
async function applyFillToPosition(tx: Db, trade: typeof schema.trades.$inferSelect, update: StatusUpdate): Promise<{ pnlUsd: string; closed: boolean } | null> {
  const [row] = await tx
    .select()
    .from(schema.positions)
    .where(
      and(
        eq(schema.positions.userId, trade.userId),
        eq(schema.positions.tokenChain, trade.tokenChain),
        eq(schema.positions.tokenAddr, trade.tokenAddr),
        isNull(schema.positions.closedAt),
      ),
    )
    .for("update");
  const state: PositionState = row
    ? { qty: row.qty, costBasisUsd: row.costBasisUsd, realizedPnlUsd: row.realizedPnlUsd }
    : EMPTY_POSITION;

  if (trade.side === "buy") {
    const usdIn = update.usdIn ?? trade.usdIn ?? "0";
    const next = applyBuy(state, { qty: update.qty!, usdSpent: usdIn, feesUsd: update.extraCostUsd });
    if (row) {
      await tx.update(schema.positions).set({ qty: next.qty, costBasisUsd: next.costBasisUsd }).where(eq(schema.positions.id, row.id));
    } else {
      await tx.insert(schema.positions).values({
        userId: trade.userId,
        tokenChain: trade.tokenChain,
        tokenAddr: trade.tokenAddr,
        qty: next.qty,
        costBasisUsd: next.costBasisUsd,
      });
    }
    if (trade.isPaper) {
      await tx
        .update(schema.users)
        .set({ paperBalanceUsd: sql`${schema.users.paperBalanceUsd} - ${usdIn}::numeric` })
        .where(eq(schema.users.id, trade.userId));
    }
    return null;
  }
  const usdOut = update.usdOut ?? "0";
  let sale: { pnlUsd: string; closed: boolean } | null = null;
  if (row) {
    const result = applySell(state, { qty: update.qty!, usdReceived: usdOut, feesUsd: update.extraCostUsd });
    await tx
      .update(schema.positions)
      .set({
        qty: result.state.qty,
        costBasisUsd: result.state.costBasisUsd,
        realizedPnlUsd: result.state.realizedPnlUsd,
        ...(result.closed ? { closedAt: new Date() } : {}),
      })
      .where(eq(schema.positions.id, row.id));
    sale = { pnlUsd: D(result.state.realizedPnlUsd).sub(state.realizedPnlUsd).toFixed(), closed: result.closed };
  }
  if (trade.isPaper) {
    await tx
      .update(schema.users)
      .set({ paperBalanceUsd: sql`${schema.users.paperBalanceUsd} + ${usdOut}::numeric` })
      .where(eq(schema.users.id, trade.userId));
  }
  return sale;
}

async function notifyTradeResult(trade: typeof schema.trades.$inferSelect, status: TradeStatus) {
  const token = await tokenRefFor(trade.tokenChain, trade.tokenAddr);
  const verb = trade.side === "buy" ? "Bought" : "Sold";
  const message =
    status === "filled"
      ? `${verb} ${token.symbol}`
      : status === "refunded"
        ? `Your ${token.symbol} ${trade.side} was refunded`
        : `Your ${token.symbol} ${trade.side} didn't go through`;
  await notify(trade.userId, { type: "trade_update", message, tradeId: trade.id, tokenChain: trade.tokenChain, tokenAddr: trade.tokenAddr }, { push: true });
  if (status === "filled" && trade.copiedThesisId) {
    const thesis = await db().query.theses.findFirst({ where: eq(schema.theses.id, trade.copiedThesisId) });
    if (thesis && thesis.userId !== trade.userId) {
      await notify(thesis.userId, {
        type: "copy_buy",
        actorId: trade.userId,
        thesisId: thesis.id,
        message: `Someone bought ${token.symbol} from your thesis`,
        tokenChain: trade.tokenChain,
        tokenAddr: trade.tokenAddr,
      });
    }
  }
}

/** Run by the indexer: checks each in-flight trade with its provider. */
export async function pollActiveTrades(limit = 50): Promise<number> {
  const staleBefore = new Date(Date.now() - 2_000);
  const active = await db()
    .select()
    .from(schema.trades)
    .where(and(inArray(schema.trades.status, ["pending", "source_confirmed"]), or(lt(schema.trades.updatedAt, staleBefore), eq(schema.trades.isPaper, true))))
    .orderBy(schema.trades.updatedAt)
    .limit(limit);
  await Promise.all(
    active.map(async (trade) => {
      try {
        const state = trade.execState as ExecState;
        if (trade.isPaper) {
          const due = await redis().get(`paper:fill:${trade.id}`);
          if (due && Date.now() < Number(due)) return;
          if (trade.side === "buy") {
            const user = await db().query.users.findFirst({ where: eq(schema.users.id, trade.userId) });
            if (user && D(user.paperBalanceUsd).lt(trade.usdIn ?? 0)) {
              await applyStatus(trade.id, { status: "failed", error: "Not enough paper balance." });
              return;
            }
          }
          await applyStatus(trade.id, paperFill(state.request, state.quote));
          return;
        }
        if (isTwoStep(state.quote.raw)) {
          await pollTwoStep(trade, state, state.quote.raw);
          return;
        }
        if (!trade.providerOrderId && !trade.srcTx) {
          // Still being signed and submitted. The provider has nothing to report yet, and asking it would
          // mark a live trade as failed while its order goes out anyway. Only a stalled one gets closed.
          if (Date.now() - trade.updatedAt.getTime() > UNSUBMITTED_TIMEOUT_MS) {
            await applyStatus(trade.id, { status: "failed", error: "This trade couldn't be submitted." });
          }
          return;
        }
        const update = await PROVIDERS[state.quote.provider].status({
          request: state.request,
          quote: state.quote,
          providerOrderId: trade.providerOrderId,
          srcTx: trade.srcTx,
        });
        if (update.status !== trade.status || TERMINAL_STATUSES.includes(update.status)) {
          await applyStatus(trade.id, update);
        } else {
          await saveState(trade.id, {});
        }
      } catch (err) {
        logger.warn({ tradeId: trade.id, err: err instanceof Error ? err.message : err }, "status poll failed");
      }
    }),
  );
  return active.length;
}

export { getSnapshot, tokenKey };
