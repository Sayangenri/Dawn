import { PROOF_CHAIN, isSolanaAddress } from "@firstlight/core";
import { and, asc, eq, isNull, lt } from "drizzle-orm";
import { createHash } from "node:crypto";
import { db, schema } from "./db/client";
import { env } from "./env";
import { HttpError } from "./http";
import { logger } from "./logger";
import { SolanaRpcError, lamportsOf, recentMemos, solanaKeyAddress, writeMemo } from "./solana";
import { isPaperMode } from "./trading/service";

/**
 * Proofs on Solana: every verified thesis, every change to its author's position, and each trader's reputation
 * score is written as an SPL Memo, signed by one relayer key. Anyone can list that key's transactions to read the
 * whole record, recompute each hash, and see nothing was edited after the fact.
 *
 * Only hashes and numbers go on-chain, so a deleted thesis's text doesn't live there forever. None of this sits
 * in the trading path: a chain problem delays an anchor and never blocks a post or a trade.
 */

export const MEMO_PREFIX = "firstlight";
const MAX_ATTEMPTS = 5;
/** Below this the relayer could run dry, which only delays anchors, so it warns instead of stopping. */
const LOW_BALANCE_LAMPORTS = 50_000_000n;
/** How far back the relayer's own memos are searched for one that already landed. */
const MEMO_LOOKBACK_PAGES = 3;

export interface ThesisAnchorInput {
  id: string;
  /** The author's Solana wallet. */
  author: string;
  chain: string;
  token: string;
  body: string;
  priceAtPost: string;
  positionUsdAtPost: string;
  postedAt: number;
}

/** EVM addresses compare in any case, so they're lowercased. Base58 is case-sensitive and must stay exactly as is. */
function canonicalAddress(value: string): string {
  return isSolanaAddress(value) ? value : value.toLowerCase();
}

/**
 * The exact text that gets hashed. Keys are written in a fixed order, because the hash has to come out the same
 * for anyone who recomputes it later.
 */
export function canonicalThesis(t: ThesisAnchorInput): string {
  return JSON.stringify({
    v: 2,
    id: t.id,
    author: canonicalAddress(t.author),
    chain: t.chain,
    token: canonicalAddress(t.token),
    body: t.body,
    priceAtPost: t.priceAtPost,
    positionUsdAtPost: t.positionUsdAtPost,
    postedAt: t.postedAt,
  });
}

/** SHA-256, hex. */
export function thesisHash(canonical: string): string {
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function thesisMemo(hash: string): string {
  return `${MEMO_PREFIX}:thesis:v1:${hash}`;
}

function relayerSecret(): string | null {
  return env().ANCHOR_RELAYER_SOLANA_PRIVATE_KEY ?? null;
}

/** Everything written on-chain comes from this one key: theses, position changes and reputation scores. */
export function relayerEnabled(): boolean {
  return !!relayerSecret();
}

export function anchoringEnabled(): boolean {
  return relayerEnabled();
}

export async function relayerAddress(): Promise<string | null> {
  const secret = relayerSecret();
  if (!secret) return null;
  return solanaKeyAddress(secret).catch(() => null);
}

/**
 * Finds a memo the relayer already wrote, for a worker that died after sending but before saving the result.
 * Memos go out one at a time, so a lost one is among the relayer's most recent transactions.
 */
export async function findMemo(memo: string): Promise<string | null> {
  const author = await relayerAddress();
  if (!author) return null;
  let before: string | undefined;
  for (let page = 0; page < MEMO_LOOKBACK_PAGES; page++) {
    const rows = await recentMemos(author, 100, before);
    const hit = rows.find((r) => r.memo === memo);
    if (hit) return hit.signature;
    if (rows.length < 100) return null;
    before = rows[rows.length - 1]!.signature;
  }
  return null;
}

/** Writes a memo unless it's already on-chain, and returns its transaction. */
export async function writeOnce(memo: string): Promise<string> {
  const secret = relayerSecret();
  if (!secret) throw new Error("No relayer key is configured.");
  return (await findMemo(memo)) ?? (await writeMemo(secret, memo));
}

/**
 * A network, RPC or relayer-balance problem would hit every record alike, so it mustn't use up their retries.
 * Without this, a long outage would leave every thesis in the queue permanently unanchored.
 */
export function isThesisSpecificFailure(err: unknown): boolean {
  if (err instanceof SolanaRpcError || err instanceof HttpError) return false;
  if (err instanceof Error && /fetch failed|timeout|aborted|ECONN|ENOTFOUND|hasn't landed|insufficient/i.test(err.message)) return false;
  return true;
}

export async function warnIfRelayerLow(): Promise<void> {
  const address = await relayerAddress();
  if (!address) return;
  const balance = await lamportsOf(address).catch(() => null);
  if (balance !== null && balance < LOW_BALANCE_LAMPORTS) logger.error({ address, lamports: String(balance) }, "ALERT: the proof relayer is running low on SOL");
}

/** Worker job. Theses are anchored one at a time, oldest first. */
export async function anchorPendingTheses(limit = 10): Promise<number> {
  // Paper positions aren't real, so they never go on-chain as if they were.
  if (!anchoringEnabled() || isPaperMode()) return 0;
  const rows = await db()
    .select({ thesis: schema.theses, wallet: schema.wallets.address })
    .from(schema.theses)
    .innerJoin(schema.wallets, and(eq(schema.wallets.userId, schema.theses.userId), eq(schema.wallets.chainType, "solana"), eq(schema.wallets.isEmbedded, true)))
    .where(
      and(
        eq(schema.theses.verified, true),
        isNull(schema.theses.anchorTx),
        isNull(schema.theses.deletedAt),
        isNull(schema.theses.hiddenAt),
        lt(schema.theses.anchorAttempts, MAX_ATTEMPTS),
      ),
    )
    .orderBy(asc(schema.theses.ts))
    .limit(limit);
  if (!rows.length) return 0;
  await warnIfRelayerLow();

  for (const { thesis, wallet } of rows) {
    const input: ThesisAnchorInput = {
      id: thesis.id,
      author: wallet,
      chain: thesis.tokenChain,
      token: thesis.tokenAddr,
      body: thesis.body,
      priceAtPost: thesis.priceAtPost,
      positionUsdAtPost: thesis.positionUsdAtPost,
      postedAt: Math.floor(thesis.ts.getTime() / 1000),
    };
    const payload = canonicalThesis(input);
    const hash = thesisHash(payload);
    try {
      const txHash = await writeOnce(thesisMemo(hash));
      await db()
        .update(schema.theses)
        .set({ anchorTx: txHash, anchorHash: hash, anchorPayload: payload, anchoredAt: new Date(), anchorChain: PROOF_CHAIN })
        .where(eq(schema.theses.id, thesis.id));
      logger.info({ thesisId: thesis.id, txHash }, "thesis anchored");
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 200) : String(err);
      if (!isThesisSpecificFailure(err)) {
        logger.warn({ thesisId: thesis.id, err: message }, "anchoring paused until the next run");
        break;
      }
      await db().update(schema.theses).set({ anchorAttempts: thesis.anchorAttempts + 1 }).where(eq(schema.theses.id, thesis.id));
      logger.warn({ thesisId: thesis.id, attempt: thesis.anchorAttempts + 1, err: message }, "anchor failed");
    }
  }
  return rows.length;
}
