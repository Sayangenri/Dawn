import { D, SOL_DECIMALS, WSOL_MINT, fromBaseUnits } from "@dawn/core";
import { and, eq, gt } from "drizzle-orm";
import { db, schema } from "../db/client";
import { env } from "../env";
import { AppError } from "../errors";
import { logger } from "../logger";
import { fetchTokens } from "../market/dexscreener";
import { redis } from "../redis";
import { lamportsOf, sendSolanaLamports, simulateTransaction, simulationReason, solanaKeyAddress } from "../solana";

/**
 * Who pays for Solana network costs.
 *
 * Swaps: the app's fee payer co-signs Jupiter's transaction (Jupiter's `payer`), so a user with no SOL can trade.
 * It's bounded twice: each transaction is simulated and refused if it would cost the payer more than a per-tx cap,
 * and each user has a daily budget, so nobody can farm the payer for token-account rent.
 *
 * Everything else the user signs as fee payer (Kamino, Jupiter Lend, Pacifica deposits, withdrawals, Flash's
 * setup): the gas vault tops the wallet up with just what a simulation says is missing, a few times a day at most.
 */

export function feePayerSecret(): string | null {
  const e = env();
  return e.SOLANA_FEE_PAYER_PRIVATE_KEY ?? e.GAS_TOPUP_SOLANA_PRIVATE_KEY ?? null;
}

export async function feePayerAddress(): Promise<string | null> {
  const secret = feePayerSecret();
  if (!secret) return null;
  try {
    return await solanaKeyAddress(secret);
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : err }, "ALERT: the Solana fee payer key can't be read");
    return null;
  }
}

function dayKey(at = new Date()): string {
  return at.toISOString().slice(0, 10);
}

const payerKey = (userId: string) => `payer:spend:${userId}:${dayKey()}`;

export async function payerSpentToday(userId: string): Promise<bigint> {
  return BigInt((await redis().get(payerKey(userId))) ?? "0");
}

/** Whether the fee payer may co-sign another swap for this user today. */
export async function payerBudgetLeft(userId: string): Promise<boolean> {
  return (await payerSpentToday(userId)) < BigInt(env().SOLANA_PAYER_DAILY_LAMPORTS_PER_USER);
}

export async function recordPayerSpend(userId: string, lamports: bigint): Promise<void> {
  if (lamports <= 0n) return;
  const key = payerKey(userId);
  await redis().incrby(key, Number(lamports));
  await redis().expire(key, 2 * 86_400);
}

/** How many vault top-ups a wallet gets a day. The SOL stays in the person's wallet, so this caps what can be drained. */
const TOPUPS_PER_DAY = 3;
/** Biggest single top-up. A first Kamino deposit opens an obligation, which is the largest rent this app sees (~0.03 SOL). */
const MAX_TOPUP_LAMPORTS = 50_000_000n;
/** Left over after the transaction, so the next one's fee doesn't need another top-up. */
const FEE_ROOM_LAMPORTS = 1_000_000n;
const VAULT_LOW_LAMPORTS = 200_000_000n;

async function solPriceUsd(): Promise<string> {
  const snaps = await fetchTokens("solana", [WSOL_MINT]).catch(() => null);
  return snaps?.get(WSOL_MINT)?.priceUsd ?? "0";
}

/**
 * Whether a failed simulation is short of SOL, which a top-up fixes. The runtime names a fee or rent shortfall, or
 * an account that has never held SOL; the System Program logs "insufficient lamports" when a transfer or a new
 * account can't be paid for. The token program says "insufficient funds" when USDC is short, which more SOL
 * wouldn't fix, so that wording doesn't count: otherwise a short USDC balance would burn the day's top-ups.
 */
export function isSolShortfall(err: unknown, logs: string[], payerEmpty = false): boolean {
  const text = JSON.stringify(err ?? "");
  if (/InsufficientFundsForFee|InsufficientFundsForRent|AccountNotFound/.test(text)) return true;
  // Current validators report a fee payer that holds no SOL at all as InvalidAccountForFee. The same error also
  // means a fee payer that isn't a plain wallet, which SOL wouldn't fix, so it only counts when the wallet is empty.
  if (payerEmpty && /InvalidAccountForFee/.test(text)) return true;
  return logs.some((line) => /insufficient lamports/i.test(line));
}

/** Whether a simulation's fee-payer error is worth checking the wallet's balance for. */
export function mayBeEmptyPayer(err: unknown): boolean {
  return /InvalidAccountForFee/.test(JSON.stringify(err ?? ""));
}

/** "Transfer: insufficient lamports 1000, need 24000000" says exactly how much a rent payment was short. */
function shortfallFromLogs(logs: string[]): bigint | null {
  for (const line of logs) {
    const m = /insufficient lamports (\d+), need (\d+)/i.exec(line);
    if (m) return BigInt(m[2]!) - BigInt(m[1]!);
  }
  return null;
}

async function topUpsToday(userId: string): Promise<number> {
  const rows = await db()
    .select({ id: schema.gasTopups.id })
    .from(schema.gasTopups)
    .where(and(eq(schema.gasTopups.userId, userId), eq(schema.gasTopups.chain, "solana"), gt(schema.gasTopups.createdAt, new Date(Date.now() - 86_400_000))));
  return rows.length;
}

/** Sends SOL from the vault to a wallet and records it. */
export async function topUpSol(args: { userId: string; address: string; lamports: bigint; tradeId?: string | null; purpose: string }): Promise<string> {
  const secret = env().GAS_TOPUP_SOLANA_PRIVATE_KEY;
  if (!secret) throw new AppError(503, "gas_unavailable", "This needs a little SOL for the network fee, and the app can't cover it right now. Send about 0.01 SOL to your Solana wallet and try again.");
  if ((await topUpsToday(args.userId)) >= TOPUPS_PER_DAY) {
    logger.warn({ userId: args.userId, purpose: args.purpose }, "Solana gas top-ups hit the daily limit");
    throw new AppError(429, "gas_limit", "This wallet has used up its free Solana gas for today. Send a little SOL to it, or try again tomorrow. Your funds are safe.");
  }
  const lamports = args.lamports > MAX_TOPUP_LAMPORTS ? MAX_TOPUP_LAMPORTS : args.lamports;
  const vault = await solanaKeyAddress(secret);
  const vaultBalance = await lamportsOf(vault);
  if (vaultBalance < lamports + 10_000n) {
    logger.error({ vault }, "ALERT: the Solana gas vault is out of SOL");
    throw new AppError(503, "gas_unavailable", "The app can't cover this network fee right now. Send about 0.01 SOL to your Solana wallet and try again.");
  }
  if (vaultBalance < VAULT_LOW_LAMPORTS) logger.warn({ vault, lamports: String(vaultBalance) }, "The Solana gas vault is running low");

  let signature: string;
  try {
    signature = await sendSolanaLamports(secret, args.address, lamports);
  } catch (err) {
    logger.warn({ purpose: args.purpose, err: err instanceof Error ? err.message : err }, "Solana gas top-up didn't land");
    throw new AppError(503, "gas_unavailable", "Solana is busy and the app's network-fee top-up didn't go through. Nothing left your wallet; try again in a moment.");
  }
  const price = await solPriceUsd();
  const costUsd = D(fromBaseUnits(lamports, SOL_DECIMALS)).mul(price).toFixed();
  await db().insert(schema.gasTopups).values({ userId: args.userId, chain: "solana", amountWei: String(lamports), costUsd, txHash: signature, tradeId: args.tradeId ?? null });
  await db().insert(schema.auditLog).values({ userId: args.userId, action: "gas_topup", detail: { chain: "solana", lamports: String(lamports), costUsd, txHash: signature, purpose: args.purpose } });
  return signature;
}

/**
 * Makes sure a wallet can pay for a transaction it's about to sign as fee payer. Simulates it first: if it would
 * run, nothing is sent. If it fails for lack of SOL, the vault sends what the simulation says is missing (or a
 * fixed step when it can't tell), then it's simulated again. A failure for any other reason is thrown as is,
 * so nobody is topped up for a transaction that was never going to work.
 */
export async function ensureSolForTransaction(args: { userId: string; address: string; transactionBase64: string; tradeId?: string | null; purpose: string }): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const sim = await simulateTransaction(args.transactionBase64, [args.address]);
    if (!sim.err) {
      // It runs. Leave a little room if it would take the wallet very close to zero.
      const after = sim.lamportsAfter[0];
      if (after !== null && after !== undefined && after < FEE_ROOM_LAMPORTS / 2n && attempt === 0 && env().GAS_TOPUP_SOLANA_PRIVATE_KEY) {
        await topUpSol({ ...args, lamports: FEE_ROOM_LAMPORTS }).catch(() => undefined);
      }
      return;
    }
    const payerEmpty = mayBeEmptyPayer(sim.err) && (await lamportsOf(args.address).catch(() => null)) === 0n;
    if (!isSolShortfall(sim.err, sim.logs, payerEmpty)) {
      logger.warn({ purpose: args.purpose, reason: simulationReason(sim) }, "Solana transaction would fail");
      throw new AppError(422, "would_fail", "This transaction would fail right now, so nothing was sent.");
    }
    const shortfall = shortfallFromLogs(sim.logs);
    const lamports = (shortfall ?? 5_000_000n) + FEE_ROOM_LAMPORTS;
    await topUpSol({ ...args, lamports });
  }
  throw new AppError(503, "gas_unavailable", "The network fee couldn't be covered right now. Try again in a moment.");
}
