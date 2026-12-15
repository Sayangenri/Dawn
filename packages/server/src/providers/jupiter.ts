import { D, SOLANA_PROGRAMS, SOLANA_USDC, USDC_DECIMALS, WSOL_MINT, fromBaseUnits, toBaseUnits } from "@dawn/core";
import { createHash } from "node:crypto";
import { env } from "../env";
import { AppError } from "../errors";
import { fetchJson, HttpError, RateLimiter } from "../http";
import { logger } from "../logger";
import {
  assertNoDirectTransfersFrom,
  assertProgramsAllowed,
  associatedTokenAddress,
  cosignTransaction,
  decodeTransaction,
  type DecodedTransaction,
  feePayerOf,
  getAccounts,
  getTransactionDetail,
  lamportDelta,
  lamportsOf,
  mintInfo,
  requiredSigners,
  signatureState,
  simulateTransaction,
  simulationReason,
  tokenAccountAmount,
  tokenDelta,
  transactionId,
} from "../solana";
import { feePayerAddress, feePayerSecret, payerBudgetLeft, recordPayerSpend } from "../trading/solana-gas";
import type { AdvanceResult, ExecContext, ProviderQuote, RouteProvider, RouteRequest, StatusInput, StatusUpdate } from "./types";
import { completedStep } from "./types";

/**
 * Jupiter: every same-chain Solana swap (any SPL or Token-2022 token, xStocks included) against USDC.
 *
 * Jupiter's swap API builds the transaction (its own router or an RFQ market maker, whichever pays more). The
 * app's fee payer can co-sign as Jupiter's `payer`, so a wallet without SOL can still trade. Because a server key
 * signs, nothing is signed as it arrives: the transaction is decoded, its programs checked, and simulated to see
 * exactly what it does to the user's balances and to the payer, before the user is even asked to sign. The
 * signed transaction that comes back must be byte-for-byte the message that was checked.
 */

const KEYLESS_BASE = "https://lite-api.jup.ag/swap/v2";
const KEYED_BASE = "https://api.jup.ag/swap/v2";

/** Jupiter accepts a referral fee only in this range, in bps. */
const REFERRAL_MIN_BPS = 50;
const REFERRAL_MAX_BPS = 255;
/** Jupiter keeps this share of the referral fee. */
const REFERRAL_JUPITER_SHARE = 0.2;

/** A quote older than this is fetched again before anyone signs it: router quotes carry a blockhash, RFQ quotes a deadline. */
const ORDER_FRESH_MS = 20_000;
/** Left before an RFQ quote's deadline for the person to sign and the order to land. */
const EXPIRY_MARGIN_MS = 8_000;
/** How far a re-fetched quote may fall short of the one the person accepted. */
const REFETCH_TOLERANCE = 0.01;
/** A transaction that hasn't landed this long after it was sent never will: its blockhash has expired. */
const LANDING_WINDOW_MS = 150_000;
/** What a wallet paying its own way needs for a swap's fees, when the app's payer can't. */
const SELF_PAID_MIN_LAMPORTS = 2_500_000n;
/** A swap of native SOL wraps and unwraps it in a temporary account; its rent comes and goes in the same transaction. */
const WSOL_ROUNDING_LAMPORTS = 3_000_000n;

/** Programs a Jupiter swap may call at the top level. Everything a route passes through is called from inside these. */
const ALLOWED_PROGRAMS = [
  SOLANA_PROGRAMS.computeBudget,
  SOLANA_PROGRAMS.system,
  SOLANA_PROGRAMS.associatedToken,
  SOLANA_PROGRAMS.token,
  SOLANA_PROGRAMS.token2022,
  SOLANA_PROGRAMS.jupiterV6,
  SOLANA_PROGRAMS.jupiterZ,
  SOLANA_PROGRAMS.memo,
] as const;

/** Jito's tip accounts. Jupiter may add a small tip from the fee payer to land faster. */
const JITO_TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
];

/**
 * When the app's payer covers a swap, Jupiter has the wallet pay part of that cost back to the payer in SOL
 * (about 0.00075 SOL seen). That's the one SOL transfer out of the wallet allowed, to the payer only, up to this.
 */
export const MAX_PAYER_REFUND_LAMPORTS = 10_000_000n;

/** SOL the swap has the wallet send to the app's payer. Throws when it's more than the refund cap. */
export function payerRefundLamports(tx: DecodedTransaction, taker: string, payer: string): bigint {
  let total = 0n;
  for (const ix of tx.instructions) {
    if (ix.programId !== SOLANA_PROGRAMS.system || ix.data.length < 12) continue;
    const kind = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getUint32(0, true);
    if (kind !== 2) continue;
    if (tx.staticAccounts[ix.accountIndexes[0]!] !== taker || tx.staticAccounts[ix.accountIndexes[1]!] !== payer) continue;
    total += new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getBigUint64(4, true);
  }
  if (total > MAX_PAYER_REFUND_LAMPORTS) throw new Error("Refusing to sign: the swap asks the wallet for more SOL toward fees than it should.");
  return total;
}

let limiter: RateLimiter | undefined;
function rate(): RateLimiter {
  // The keyless host allows about 60 requests a minute; a key gets a much larger, paid allowance.
  limiter ??= env().JUPITER_API_KEY ? new RateLimiter(1_200, 20) : new RateLimiter(55, 3);
  return limiter;
}

function base(): string {
  return env().JUPITER_API_KEY ? KEYED_BASE : KEYLESS_BASE;
}

function headers(): Record<string, string> {
  const key = env().JUPITER_API_KEY;
  return key ? { "x-api-key": key } : {};
}

/** The referral fee the app asks for, or 0 when Jupiter wouldn't accept it or there's nowhere to collect it. */
export function jupiterReferralBps(): number {
  const e = env();
  const bps = e.FLASH_INTEGRATOR_FEE_BPS;
  if (!e.JUPITER_REFERRAL_ACCOUNT || bps < REFERRAL_MIN_BPS) return 0;
  return Math.min(bps, REFERRAL_MAX_BPS);
}

interface JupiterOrderResponse {
  requestId: string;
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold?: string;
  priceImpactPct?: string;
  priceImpact?: number;
  feeBps?: number;
  feeMint?: string;
  router?: string;
  swapType?: string;
  transaction?: string | null;
  expireAt?: string | null;
  signatureFeeLamports?: number;
  signatureFeePayer?: string | null;
  prioritizationFeeLamports?: number;
  prioritizationFeePayer?: string | null;
  rentFeeLamports?: number;
  rentFeePayer?: string | null;
  gasless?: boolean;
  inUsdValue?: number;
  outUsdValue?: number;
  errorCode?: number;
  errorMessage?: string;
  error?: string;
}

/** Stored as the quote's raw field. JSON-safe, no secrets. */
export interface JupiterRaw {
  jupiter: true;
  requestId: string;
  inputMint: string;
  outputMint: string;
  inDecimals: number;
  outDecimals: number;
  inProgram: string;
  outProgram: string;
  inAmount: string;
  outAmount: string;
  minOut: string;
  feeBps: number;
  referralBps: number;
  router: string;
  taker: string;
  /** The app's fee payer, when this order was requested with it. */
  payer: string | null;
  transaction: string | null;
  /** RFQ deadline, ms since epoch. */
  expireAt: number | null;
  quotedAt: number;
  /** What a quote without a transaction said was wrong (most often: the wallet can't cover it). */
  orderError: string | null;
  /** Hash of the message that passed the checks. The signed transaction must carry exactly this message. */
  checkedMessage: string | null;
  /** What the simulation said the fee payer would spend, in lamports. */
  payerCostLamports: string | null;
  submitted: { at: number; signature: string | null } | null;
  executed: { signature: string; inputAmount: string | null; outputAmount: string | null } | null;
}

export function isJupiterRaw(raw: unknown): raw is JupiterRaw {
  return typeof raw === "object" && raw !== null && (raw as { jupiter?: unknown }).jupiter === true;
}

/** Thrown when a quote ran out of time. The trade service re-quotes once on this, if the price still holds. */
function expired(what = "The quote expired"): HttpError {
  return new HttpError(410, `${what}: quote expired`, base());
}

function mints(req: RouteRequest): { input: string; output: string } {
  return req.side === "buy" ? { input: SOLANA_USDC, output: req.address } : { input: req.address, output: SOLANA_USDC };
}

async function decimalsAndProgram(mint: string): Promise<{ decimals: number; program: string }> {
  if (mint === SOLANA_USDC) return { decimals: USDC_DECIMALS, program: SOLANA_PROGRAMS.token };
  const info = await mintInfo(mint);
  if (!info) throw new AppError(422, "unknown_token", "That token couldn't be found on Solana.");
  if (info.program !== SOLANA_PROGRAMS.token && info.program !== SOLANA_PROGRAMS.token2022) throw new AppError(422, "unknown_token", "That isn't a Solana token.");
  return { decimals: info.decimals, program: info.program };
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function fetchOrder(req: RouteRequest, usePayer: boolean, signal?: AbortSignal): Promise<{ order: JupiterOrderResponse; payer: string | null; referralBps: number; inMeta: { decimals: number; program: string }; outMeta: { decimals: number; program: string } }> {
  if (!req.solanaAddress) throw new AppError(409, "wallet_not_ready", "Your Solana wallet is still being set up. Try again in a moment.");
  const { input, output } = mints(req);
  const [inMeta, outMeta] = await Promise.all([decimalsAndProgram(input), decimalsAndProgram(output)]);
  const amount = req.side === "buy" ? toBaseUnits(req.usdcIn!, USDC_DECIMALS) : toBaseUnits(req.qtyIn!, inMeta.decimals);
  if (amount <= 0n) throw new AppError(400, "amount_too_small", "That amount is too small to trade.");
  const payer = usePayer ? await feePayerAddress() : null;
  const referralBps = jupiterReferralBps();
  const params = new URLSearchParams({ inputMint: input, outputMint: output, amount: amount.toString(), taker: req.solanaAddress });
  // The payer can't be the taker: a wallet co-signing for itself would just be paying its own fees.
  if (payer && payer !== req.solanaAddress) params.set("payer", payer);
  if (referralBps > 0) {
    params.set("referralAccount", env().JUPITER_REFERRAL_ACCOUNT!);
    params.set("referralFee", String(referralBps));
  }
  await rate().acquire();
  const order = await fetchJson<JupiterOrderResponse>(`${base()}/order?${params}`, { headers: headers(), timeoutMs: 5_000, signal, retries: 1 });
  if (!order.outAmount || order.outAmount === "0") {
    throw new AppError(422, "no_route", order.errorMessage ?? order.error ?? "Jupiter found no route for this trade.");
  }
  if (order.inputMint !== input || order.outputMint !== output || BigInt(order.inAmount) !== amount) {
    throw new Error("Refusing the quote: Jupiter answered for a different trade than the one asked for.");
  }
  return { order, payer: params.get("payer"), referralBps, inMeta, outMeta };
}

function toRaw(req: RouteRequest, fetched: Awaited<ReturnType<typeof fetchOrder>>): JupiterRaw {
  const { order, payer, referralBps, inMeta, outMeta } = fetched;
  return {
    jupiter: true,
    requestId: order.requestId,
    inputMint: order.inputMint,
    outputMint: order.outputMint,
    inDecimals: inMeta.decimals,
    outDecimals: outMeta.decimals,
    inProgram: inMeta.program,
    outProgram: outMeta.program,
    inAmount: order.inAmount,
    outAmount: order.outAmount,
    minOut: order.otherAmountThreshold ?? order.outAmount,
    feeBps: order.feeBps ?? 0,
    referralBps,
    router: order.router ?? order.swapType ?? "jupiter",
    taker: req.solanaAddress!,
    payer,
    transaction: order.transaction || null,
    expireAt: order.expireAt ? Number(order.expireAt) * 1000 : null,
    quotedAt: Date.now(),
    orderError: order.transaction ? null : (order.errorMessage ?? order.error ?? null),
    checkedMessage: null,
    payerCostLamports: null,
    submitted: null,
    executed: null,
  };
}

function quoteFromRaw(req: RouteRequest, raw: JupiterRaw, latencyMs: number, impactPct: number | null): ProviderQuote {
  const outUi = fromBaseUnits(BigInt(raw.outAmount), raw.outDecimals);
  const notional = D(req.notionalUsd || 0);
  const netOutputUsd = req.side === "buy" ? D(outUi).mul(req.priceUsd || 0).toFixed() : outUi;
  return {
    provider: "jupiter",
    netOutputUsd,
    expectedOut: outUi,
    feeUsd: notional.mul(raw.feeBps).div(10_000).toFixed(),
    gasUsd: "0",
    etaSeconds: 2,
    priceImpact: impactPct,
    recommendedSlippage: null,
    crossChain: false,
    needsSetup: false,
    sponsoredSetup: false,
    latencyMs,
    raw,
  };
}

function impactOf(order: JupiterOrderResponse): number | null {
  // Jupiter signs this so that a loss is negative. The guardrail wants a positive fraction; a gain counts as none.
  if (order.priceImpactPct === undefined || order.priceImpactPct === null) return null;
  const value = Number(order.priceImpactPct);
  return Number.isFinite(value) ? Math.max(0, -value) : null;
}

/**
 * Everything checked before a person is asked to sign, and before the app's key signs: which programs run, who
 * signs, that nothing moves the payer's money outright, and, by simulation, what the swap really does to the
 * user's two balances and the payer's SOL.
 */
async function checkTransaction(raw: JupiterRaw, userId: string): Promise<void> {
  if (!raw.transaction) throw new Error("Jupiter returned no transaction.");
  const tx = decodeTransaction(raw.transaction);
  assertProgramsAllowed(tx, ALLOWED_PROGRAMS, "swap");
  const signers = requiredSigners(tx);
  if (!signers.includes(raw.taker)) throw new Error("Refusing to sign: the swap isn't signed by the trading wallet.");
  const payerSigns = !!raw.payer && signers.includes(raw.payer);
  // The payer only holds SOL, and the simulation below caps what it can lose (fees, rent, a priority tip), so
  // its transfers aren't refused one by one. The user's are: only into their own wrapped-SOL account, a tip, or
  // a small, capped repayment to the app's payer for covering the fees.
  const refundTo = payerSigns && payerRefundLamports(tx, raw.taker, raw.payer!) > 0n ? [raw.payer!] : [];
  assertNoDirectTransfersFrom(tx, raw.taker, { allowSystemTransferTo: [...(await wsolAccounts(raw)), ...JITO_TIP_ACCOUNTS, ...refundTo] });

  const inAccount = raw.inputMint === WSOL_MINT ? raw.taker : await associatedTokenAddress(raw.taker, raw.inputMint, raw.inProgram);
  const outAccount = raw.outputMint === WSOL_MINT ? raw.taker : await associatedTokenAddress(raw.taker, raw.outputMint, raw.outProgram);
  const watch = [raw.payer ?? raw.taker, inAccount, outAccount];

  // The payer is shared by every user, so another swap landing between the two reads can make this one look
  // dearer than it is. One retry clears that up before refusing.
  for (let attempt = 0; ; attempt++) {
    const [before, sim] = await Promise.all([getAccounts(watch), simulateTransaction(raw.transaction, watch)]);
    if (sim.err) {
      const reason = simulationReason(sim);
      logger.warn({ requestId: raw.requestId, reason }, "Jupiter swap fails in simulation");
      if (/slippage|0x1771|6001/i.test(reason)) throw expired("The price moved before signing");
      if (reason === "insufficient funds") throw new AppError(422, "insufficient_balance", "Your wallet doesn't have enough for this trade right now.");
      throw new AppError(422, "would_fail", "This swap would fail right now, so nothing was sent. Try again in a moment.");
    }
    const [payerBefore, inBefore, outBefore] = before;
    const [payerAfter, inAfter, outAfter] = sim.after;
    const amount = (account: typeof inBefore, isSol: boolean) => (isSol ? (account?.lamports ?? 0n) : tokenAccountAmount(account));
    const inSpent = amount(inBefore, raw.inputMint === WSOL_MINT) - amount(inAfter, raw.inputMint === WSOL_MINT);
    const outGot = amount(outAfter, raw.outputMint === WSOL_MINT) - amount(outBefore, raw.outputMint === WSOL_MINT);
    const solSlack = raw.inputMint === WSOL_MINT || raw.outputMint === WSOL_MINT ? WSOL_ROUNDING_LAMPORTS : 0n;
    const payerCost = payerSigns ? (payerBefore?.lamports ?? 0n) - (payerAfter?.lamports ?? 0n) : 0n;
    const cap = BigInt(env().SOLANA_PAYER_MAX_LAMPORTS_PER_TX);

    const problems: string[] = [];
    if (inSpent > BigInt(raw.inAmount) + solSlack) problems.push(`spends ${inSpent}, quoted ${raw.inAmount}`);
    if (outGot + solSlack < BigInt(raw.minOut)) problems.push(`delivers ${outGot}, minimum ${raw.minOut}`);
    if (payerCost > cap) problems.push(`costs the payer ${payerCost} lamports`);
    if (!problems.length) {
      raw.checkedMessage = sha256(tx.messageBytes);
      raw.payerCostLamports = payerCost > 0n ? payerCost.toString() : "0";
      return;
    }
    if (attempt === 0) continue;
    logger.error({ requestId: raw.requestId, userId, problems }, "ALERT: a Jupiter swap failed its pre-sign check");
    throw new Error(`Refusing to sign: the swap ${problems.join("; ")}.`);
  }
}

/** A native SOL swap funds a temporary wrapped-SOL account with a plain transfer. That's the one transfer allowed out. */
async function wsolAccounts(raw: JupiterRaw): Promise<string[]> {
  if (raw.inputMint !== WSOL_MINT && raw.outputMint !== WSOL_MINT) return [];
  return [await associatedTokenAddress(raw.taker, WSOL_MINT, SOLANA_PROGRAMS.token)];
}

/** Makes sure the stored order still has a live transaction, fetching a new one when it doesn't. */
async function freshOrder(ctx: ExecContext, raw: JupiterRaw): Promise<JupiterRaw> {
  const now = Date.now();
  const budgetOk = await payerBudgetLeft(ctx.userId);
  const payerConfigured = !!feePayerSecret();
  const wantPayer = payerConfigured && budgetOk;
  const stale =
    !raw.transaction ||
    now - raw.quotedAt > ORDER_FRESH_MS ||
    (raw.expireAt !== null && raw.expireAt - now < EXPIRY_MARGIN_MS) ||
    // Over today's budget: this order would have the payer sign again, so get one the wallet pays for itself.
    (!!raw.payer && !wantPayer);
  if (!stale && raw.checkedMessage) return raw;
  let next = raw;
  if (stale) {
    const fetched = await fetchOrder(ctx.request, wantPayer);
    next = toRaw(ctx.request, fetched);
    // The person accepted a price. A fresh order that pays meaningfully less goes back through the re-quote check.
    const accepted = BigInt(raw.outAmount);
    const floor = accepted - (accepted * BigInt(Math.round(REFETCH_TOLERANCE * 10_000))) / 10_000n;
    if (BigInt(next.outAmount) < floor) throw expired("The price moved since the quote");
    ctx.quote.raw = next;
    ctx.quote.expectedOut = fromBaseUnits(BigInt(next.outAmount), next.outDecimals);
  }
  if (!next.transaction) {
    logger.info({ requestId: next.requestId, reason: next.orderError }, "Jupiter order came back without a transaction");
    if (next.orderError && /insufficient|balance|not enough/i.test(next.orderError)) {
      throw new AppError(422, "insufficient_balance", "Your wallet doesn't have enough for this trade right now.");
    }
    throw new AppError(422, "no_route", next.orderError ?? "Jupiter couldn't build this trade right now. Try again in a moment.");
  }
  if (feePayerOf(decodeTransaction(next.transaction)) === next.taker) {
    // Neither the app nor a market maker is covering this one, so the wallet needs a little SOL for the fees.
    const lamports = await lamportsOf(next.taker);
    if (lamports < SELF_PAID_MIN_LAMPORTS) {
      throw new AppError(
        422,
        "needs_sol",
        wantPayer || !payerConfigured
          ? `This trade needs a little SOL for the network fee. Send about 0.005 SOL to ${next.taker} and try again.`
          : `You've used today's free network fees. Send about 0.005 SOL to ${next.taker} to keep trading today, or try again tomorrow.`,
      );
    }
  }
  await checkTransaction(next, ctx.userId);
  return next;
}

interface ExecuteResponse {
  status: "Success" | "Failed";
  signature?: string;
  code?: number;
  error?: string;
  inputAmountResult?: string;
  outputAmountResult?: string;
  totalInputAmount?: string;
  totalOutputAmount?: string;
}

/** Jupiter's /execute codes that mean the order ran out of time rather than failing on its merits. */
const EXPIRED_CODES = new Set([-1, -1004, -2003]);

function executeFailure(res: ExecuteResponse): Error {
  const code = res.code ?? 0;
  if (EXPIRED_CODES.has(code)) return expired("The order expired before it landed");
  if (code === 6001 || /slippage/i.test(res.error ?? "")) return expired("The price moved past the slippage limit");
  if (code === -2004) return new AppError(422, "rejected", "The market maker declined this trade. Nothing was spent. Try again.");
  if (code === -1000 || code === -2000) return new AppError(503, "not_landed", "The network didn't take the trade in time. Nothing was spent. Try again.");
  return new Error(`Jupiter couldn't execute the swap (${code}): ${(res.error ?? "unknown").slice(0, 160)}`);
}

async function execute(ctx: ExecContext, raw: JupiterRaw, signedByUser: string): Promise<AdvanceResult> {
  const signed = decodeTransaction(signedByUser);
  if (!raw.checkedMessage || sha256(signed.messageBytes) !== raw.checkedMessage) {
    throw new Error("Refusing to co-sign: the signed transaction isn't the one that was checked.");
  }
  if (raw.expireAt !== null && Date.now() > raw.expireAt) throw expired();
  let finalTx = signedByUser;
  if (raw.payer && requiredSigners(signed).includes(raw.payer)) {
    const secret = feePayerSecret();
    if (!secret) throw new AppError(503, "payer_unavailable", "The app can't cover this network fee right now. Try again in a moment.");
    finalTx = await cosignTransaction(signedByUser, secret);
  }
  const known = transactionId(decodeTransaction(finalTx));
  raw.submitted = { at: Date.now(), signature: known };

  await rate().acquire();
  let res: ExecuteResponse;
  try {
    res = await fetchJson<ExecuteResponse>(`${base()}/execute`, {
      method: "POST",
      headers: headers(),
      body: { signedTransaction: finalTx, requestId: raw.requestId },
      timeoutMs: 30_000,
    });
  } catch (err) {
    // The transaction may well have landed. When its signature is already known, the status poll finds out.
    if (known && !(err instanceof HttpError && err.status < 500)) {
      logger.warn({ requestId: raw.requestId, err: err instanceof Error ? err.message : err }, "Jupiter execute didn't answer; checking on-chain");
      await recordPayerSpend(ctx.userId, BigInt(raw.payerCostLamports ?? "0"));
      return { done: { providerOrderId: raw.requestId, srcTx: known } };
    }
    throw err;
  }
  if (res.status !== "Success" || !res.signature) throw executeFailure(res);
  raw.executed = {
    signature: res.signature,
    inputAmount: res.inputAmountResult ?? res.totalInputAmount ?? null,
    outputAmount: res.outputAmountResult ?? res.totalOutputAmount ?? null,
  };
  await recordPayerSpend(ctx.userId, BigInt(raw.payerCostLamports ?? "0"));
  return { done: { providerOrderId: raw.requestId, srcTx: res.signature } };
}

function fillUpdate(req: Pick<RouteRequest, "side">, raw: JupiterRaw, inputRaw: bigint, outputRaw: bigint, srcTx: string): StatusUpdate {
  if (inputRaw <= 0n || outputRaw <= 0n) return { status: "failed", error: "The swap landed but moved nothing.", srcTx };
  const inUi = fromBaseUnits(inputRaw, raw.inDecimals);
  const outUi = fromBaseUnits(outputRaw, raw.outDecimals);
  const usd = req.side === "buy" ? inUi : outUi;
  const qty = req.side === "buy" ? outUi : inUi;
  const fee = D(usd).mul(raw.feeBps).div(10_000);
  const revenue = raw.referralBps > 0 && raw.feeBps >= raw.referralBps ? D(usd).mul(raw.referralBps).mul(1 - REFERRAL_JUPITER_SHARE).div(10_000) : D(0);
  return {
    status: "filled",
    qty,
    ...(req.side === "buy" ? { usdIn: usd } : { usdOut: usd }),
    priceUsd: D(usd).div(qty).toFixed(),
    feeUsd: fee.toFixed(),
    revenueUsd: revenue.toFixed(),
    srcTx,
  };
}

export const jupiterProvider: RouteProvider = {
  id: "jupiter",
  enabled: () => true,
  supports: (req) => req.chain === "solana" && !req.contra && !!req.solanaAddress,

  async quote(req, signal) {
    const started = Date.now();
    const usePayer = !!feePayerSecret();
    const fetched = await fetchOrder(req, usePayer, signal);
    return quoteFromRaw(req, toRaw(req, fetched), Date.now() - started, impactOf(fetched.order));
  },

  async advance(ctx: ExecContext): Promise<AdvanceResult> {
    const stored = ctx.quote.raw;
    if (!isJupiterRaw(stored)) throw new Error("This trade's quote isn't a Jupiter order.");
    let raw: JupiterRaw = stored;
    if (raw.executed) return { done: { providerOrderId: raw.requestId, srcTx: raw.executed.signature } };
    const signed = completedStep(ctx, "swap")?.signedTransaction;
    if (signed) return execute(ctx, raw, signed);
    raw = await freshOrder(ctx, raw);
    return {
      steps: [
        {
          id: "swap",
          kind: "svm_tx",
          chain: "solana",
          label: ctx.request.side === "buy" ? "Confirm buy" : "Confirm sell",
          transactionBase64: raw.transaction!,
          // Jupiter sends it: the app's payer still has to co-sign after the wallet does.
          broadcast: false,
        },
      ],
    };
  },

  async status(input: StatusInput): Promise<StatusUpdate> {
    const raw = input.quote.raw;
    if (!isJupiterRaw(raw)) return { status: "failed", error: "This trade's quote isn't a Jupiter order." };
    const signature = raw.executed?.signature ?? input.srcTx ?? raw.submitted?.signature ?? null;
    if (!signature) return { status: "failed", error: "The swap was never sent." };

    if (raw.executed?.inputAmount && raw.executed.outputAmount) {
      return fillUpdate(input.request, raw, BigInt(raw.executed.inputAmount), BigInt(raw.executed.outputAmount), signature);
    }
    const state = await signatureState(signature);
    if (state === "failed") return { status: "failed", error: "The swap failed on-chain. Nothing was spent beyond the network fee.", srcTx: signature };
    if (state === "unknown") {
      const sentAt = raw.submitted?.at ?? raw.quotedAt;
      if (Date.now() - sentAt > LANDING_WINDOW_MS) return { status: "failed", error: "The swap didn't land in time. Nothing was spent. Try again.", srcTx: signature };
      return { status: "pending", srcTx: signature };
    }
    const detail = await getTransactionDetail(signature);
    if (!detail) return { status: "pending", srcTx: signature };
    if (detail.err) return { status: "failed", error: "The swap failed on-chain.", srcTx: signature };
    const spent = raw.inputMint === WSOL_MINT ? -lamportDelta(detail, raw.taker) : -tokenDelta(detail, raw.taker, raw.inputMint);
    const got = raw.outputMint === WSOL_MINT ? lamportDelta(detail, raw.taker) : tokenDelta(detail, raw.taker, raw.outputMint);
    return fillUpdate(input.request, raw, spent, got, signature);
  },
};
