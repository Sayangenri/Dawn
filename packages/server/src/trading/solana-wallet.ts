import { D, SOLANA_PROGRAMS, SOLANA_USDC, USDC_DECIMALS, isSolanaAddress, toBaseUnits } from "@firstlight/core";
import { createHash } from "node:crypto";
import { db, schema } from "../db/client";
import { AppError, badRequest, conflict } from "../errors";
import { logger } from "../logger";
import { redis } from "../redis";
import {
  associatedTokenAddress,
  base58Decode,
  base58Encode,
  buildTransaction,
  computeBudgetInstructions,
  cosignTransaction,
  createAtaIdempotentInstruction,
  decodeTransaction,
  getAccounts,
  hasSignatureFrom,
  lamportsOf,
  requiredSigners,
  revokeInstruction,
  sendRawTransaction,
  simulateTransaction,
  simulationReason,
  tokenAccountAmount,
  tokenAccountsOf,
  transferCheckedInstruction,
  waitForSolanaTx,
} from "../solana";
import { feePayerAddress, feePayerSecret, payerBudgetLeft, recordPayerSpend } from "./solana-gas";

/**
 * Transactions the app builds for a wallet: USDC withdrawals, clearing token delegates, an agent returning USDC
 * to its owner. The app's fee payer pays the fee (and any new token account's rent), so the wallet needs no SOL.
 *
 * The wallet signs first. The app then co-signs and sends, but only a message it issued itself in the last two
 * minutes, to this same user, so its key can't be walked into signing anything else.
 */

const PENDING_TTL_S = 120;
/** Withdrawals a day whose fees the app pays. Past this the wallet pays its own. */
const SPONSORED_WITHDRAWALS_PER_DAY = 5;
const BASE_FEE_LAMPORTS = 5_000n;
/** Rent for a new SPL token account (165 bytes). */
const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280n;
const SMALL_TX_UNITS = 80_000;
const BPF_LOADERS = new Set(["BPFLoaderUpgradeab1e11111111111111111111111", "BPFLoader2111111111111111111111111111111111", "BPFLoader1111111111111111111111111111111111"]);

type PendingKind = "withdraw" | "revoke" | "agent_withdraw";

interface PendingTx {
  kind: PendingKind;
  signer: string;
  payer: string | null;
  payerCostLamports: string;
  detail: Record<string, unknown>;
}

export interface PreparedSolanaTx {
  transactionBase64: string;
  expiresAt: string;
  /** True when the app pays the network fee. */
  sponsored: boolean;
}

const messageHash = (tx: string) => createHash("sha256").update(decodeTransaction(tx).messageBytes).digest("hex");
const pendingKey = (userId: string, hash: string) => `soltx:${userId}:${hash}`;

function priorityLamports(units: number): bigint {
  // Units times the price in micro-lamports, rounded up.
  return (BigInt(units) * 50_000n + 999_999n) / 1_000_000n;
}

async function issue(userId: string, transactionBase64: string, pending: PendingTx): Promise<PreparedSolanaTx> {
  await redis().set(pendingKey(userId, messageHash(transactionBase64)), JSON.stringify(pending), "EX", PENDING_TTL_S);
  return { transactionBase64, expiresAt: new Date(Date.now() + PENDING_TTL_S * 1000).toISOString(), sponsored: !!pending.payer };
}

/** Who pays: the app's fee payer while it has budget for this user, otherwise the wallet itself. */
async function choosePayer(userId: string, extraCheck = true): Promise<string | null> {
  if (!feePayerSecret() || !extraCheck) return null;
  if (!(await payerBudgetLeft(userId))) return null;
  return feePayerAddress();
}

async function requireOwnSol(owner: string, lamports: bigint) {
  if ((await lamportsOf(owner)) < lamports) {
    throw new AppError(422, "needs_sol", `This needs a little SOL for the network fee. Send about 0.005 SOL to ${owner} and try again.`);
  }
}

/** Where USDC sent to `to` lands: its USDC account, or the one about to be created for it. */
async function resolveUsdcDestination(to: string): Promise<{ account: string; create: boolean }> {
  const [target] = await getAccounts([to]);
  if (target && (target.owner === SOLANA_PROGRAMS.token || target.owner === SOLANA_PROGRAMS.token2022)) {
    // Someone pasted a token account rather than a wallet. That's fine if it holds USDC, and a loss otherwise.
    const mint = target.data.length >= 32 ? base58Encode(target.data.slice(0, 32)) : null;
    if (mint !== SOLANA_USDC) throw badRequest("wrong_token_account", "That address is a token account for a different token. Send to a wallet address, or to a USDC account.");
    return { account: to, create: false };
  }
  if (target && BPF_LOADERS.has(target.owner)) throw badRequest("bad_address", "That's a program address, not a wallet.");
  const account = await associatedTokenAddress(to, SOLANA_USDC, SOLANA_PROGRAMS.token);
  const [existing] = await getAccounts([account]);
  return { account, create: !existing };
}

function isThirtyTwoBytes(value: string): boolean {
  try {
    return base58Decode(value).length === 32;
  } catch {
    return false;
  }
}

function dayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Builds a USDC withdrawal from the person's Solana wallet. The wallet signs it, then `submitSignedSolanaTx` sends it. */
export async function prepareUsdcWithdrawal(userId: string, owner: string, to: string, amountUsd: string): Promise<PreparedSolanaTx> {
  if (!isSolanaAddress(to) || !isThirtyTwoBytes(to)) throw badRequest("bad_address", "That isn't a Solana address.");
  if (to === owner) throw badRequest("bad_address", "That's this wallet's own address.");
  if (to === SOLANA_USDC || Object.values(SOLANA_PROGRAMS).includes(to as never)) throw badRequest("bad_address", "That's a token or program address, not a wallet.");
  const amount = toBaseUnits(amountUsd, USDC_DECIMALS);
  if (amount <= 0n) throw badRequest("bad_amount", "Enter an amount above zero.");

  const source = await associatedTokenAddress(owner, SOLANA_USDC, SOLANA_PROGRAMS.token);
  const [sourceAccount] = await getAccounts([source]);
  if (amount > tokenAccountAmount(sourceAccount)) throw conflict("insufficient_balance", "You don't have that much USDC to withdraw.");
  const destination = await resolveUsdcDestination(to);

  const countKey = `withdraws:${userId}:${dayKey()}`;
  const sponsoredToday = Number((await redis().get(countKey)) ?? 0);
  const payer = await choosePayer(userId, sponsoredToday < SPONSORED_WITHDRAWALS_PER_DAY);
  const feePayer = payer ?? owner;
  const rent = destination.create ? TOKEN_ACCOUNT_RENT_LAMPORTS : 0n;
  const fees = BASE_FEE_LAMPORTS * (payer ? 2n : 1n) + priorityLamports(SMALL_TX_UNITS);
  if (!payer) await requireOwnSol(owner, fees + rent + 5_000n);

  const tx = await buildTransaction(feePayer, [
    ...computeBudgetInstructions(SMALL_TX_UNITS),
    ...(destination.create ? [createAtaIdempotentInstruction(feePayer, destination.account, to, SOLANA_USDC, SOLANA_PROGRAMS.token)] : []),
    transferCheckedInstruction({ source, mint: SOLANA_USDC, destination: destination.account, owner, amount, decimals: USDC_DECIMALS, tokenProgram: SOLANA_PROGRAMS.token }),
  ]);
  if (payer) {
    await redis().incr(countKey);
    await redis().expire(countKey, 2 * 86_400);
  }
  return issue(userId, tx, { kind: "withdraw", signer: owner, payer, payerCostLamports: payer ? String(fees + rent) : "0", detail: { to, amountUsd: D(amountUsd).toFixed(), destination: destination.account } });
}

/** Clears every delegate left on the wallet's token accounts (a Flash order that didn't use its whole allowance). */
export async function prepareRevokeDelegates(userId: string, owner: string): Promise<PreparedSolanaTx | null> {
  const delegated = (await tokenAccountsOf(owner)).filter((a) => a.delegate).slice(0, 12);
  if (!delegated.length) return null;
  const payer = await choosePayer(userId);
  const units = 20_000 + delegated.length * 5_000;
  const fees = BASE_FEE_LAMPORTS * (payer ? 2n : 1n) + priorityLamports(units);
  if (!payer) await requireOwnSol(owner, fees + 5_000n);
  const tx = await buildTransaction(payer ?? owner, [...computeBudgetInstructions(units), ...delegated.map((a) => revokeInstruction(a.account, owner, a.program))]);
  return issue(userId, tx, { kind: "revoke", signer: owner, payer, payerCostLamports: payer ? String(fees) : "0", detail: { accounts: delegated.map((a) => a.account) } });
}

/** USDC from an agent's wallet back to its owner's. Only ever this destination: the agent's Privy policy allows nothing else. */
export async function prepareAgentReturn(agentUserId: string, agentWallet: string, ownerWallet: string, amount: bigint): Promise<PreparedSolanaTx> {
  const source = await associatedTokenAddress(agentWallet, SOLANA_USDC, SOLANA_PROGRAMS.token);
  const [sourceAccount] = await getAccounts([source]);
  if (amount <= 0n || amount > tokenAccountAmount(sourceAccount)) throw conflict("insufficient_balance", "The agent doesn't have that much USDC.");
  const destination = await associatedTokenAddress(ownerWallet, SOLANA_USDC, SOLANA_PROGRAMS.token);
  const [existing] = await getAccounts([destination]);
  const payer = await feePayerAddress();
  if (!payer) await requireOwnSol(agentWallet, 3_000_000n);
  const feePayer = payer ?? agentWallet;
  const rent = existing ? 0n : TOKEN_ACCOUNT_RENT_LAMPORTS;
  const fees = BASE_FEE_LAMPORTS * (payer ? 2n : 1n) + priorityLamports(SMALL_TX_UNITS);
  const tx = await buildTransaction(feePayer, [
    ...computeBudgetInstructions(SMALL_TX_UNITS),
    ...(existing ? [] : [createAtaIdempotentInstruction(feePayer, destination, ownerWallet, SOLANA_USDC, SOLANA_PROGRAMS.token)]),
    transferCheckedInstruction({ source, mint: SOLANA_USDC, destination, owner: agentWallet, amount, decimals: USDC_DECIMALS, tokenProgram: SOLANA_PROGRAMS.token }),
  ]);
  return issue(agentUserId, tx, { kind: "agent_withdraw", signer: agentWallet, payer, payerCostLamports: payer ? String(fees + rent) : "0", detail: { to: ownerWallet, amount: amount.toString() } });
}

/** The owner's USDC account, where an agent's policy lets it send USDC. */
export function ownerUsdcAccount(ownerWallet: string): Promise<string> {
  return associatedTokenAddress(ownerWallet, SOLANA_USDC, SOLANA_PROGRAMS.token);
}

/**
 * Takes a transaction the wallet signed, checks it's one the app issued to this user, co-signs as fee payer and
 * sends it. Returns once it has landed.
 */
export async function submitSignedSolanaTx(userId: string, signedTransaction: string): Promise<{ signature: string; kind: PendingKind }> {
  let hash: string;
  try {
    hash = messageHash(signedTransaction);
  } catch {
    throw badRequest("bad_transaction", "That isn't a Solana transaction.");
  }
  const key = pendingKey(userId, hash);
  const stored = await redis().get(key);
  if (!stored) throw new AppError(410, "expired", "That request expired. Start it again.");
  const pending = JSON.parse(stored) as PendingTx;
  const tx = decodeTransaction(signedTransaction);
  if (!hasSignatureFrom(tx, pending.signer)) throw badRequest("unsigned", "The wallet didn't sign this.");

  let final = signedTransaction;
  if (pending.payer && requiredSigners(tx).includes(pending.payer)) {
    const secret = feePayerSecret();
    if (!secret) throw new AppError(503, "payer_unavailable", "The app can't cover this network fee right now. Try again in a moment.");
    final = await cosignTransaction(signedTransaction, secret);
  }
  const sim = await simulateTransaction(final);
  if (sim.err) {
    logger.warn({ kind: pending.kind, reason: simulationReason(sim) }, "app-built Solana transaction would fail");
    throw new AppError(422, "would_fail", "This would fail right now, so nothing was sent. Check the balance and try again.");
  }
  // Only one send per issued message: a double tap can't pay the fee twice.
  if (!(await redis().del(key))) throw new AppError(409, "already_sent", "That was already sent.");
  const signature = await sendRawTransaction(final);
  await recordPayerSpend(userId, BigInt(pending.payerCostLamports));
  await waitForSolanaTx(signature);
  await db().insert(schema.auditLog).values({ userId, action: `solana_${pending.kind}`, detail: { ...pending.detail, signature, sponsored: !!pending.payer } });
  return { signature, kind: pending.kind };
}
