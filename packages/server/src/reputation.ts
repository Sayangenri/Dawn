import {
  D,
  LEADERBOARD_MIN_RESOLVED,
  PROOF_CHAIN,
  isSolanaAddress,
  perpPositionStats,
  reputationScore,
  type ClosedPositionStats,
  type LeaderboardGroup,
  type LeaderboardNewcomer,
  type LeaderboardRow,
  type LeaderboardVersus,
  type Reputation,
  type ReputationComponents,
  type ReputationView, type ChainKey } from "@firstlight/core";
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { MEMO_PREFIX, isThesisSpecificFailure, relayerAddress, relayerEnabled, writeOnce } from "./anchoring";
import { db, schema } from "./db/client";
import { env } from "./env";
import { logger } from "./logger";
import { isPaperMode } from "./trading/service";
import { toSummary } from "./users";

/**
 * Turns closed positions, spot and perps, into one score, and writes it on Solana per wallet as a memo, so any
 * other app can read a trader's record without asking us.
 */
type ScoreRow = typeof schema.reputationScores.$inferSelect;

const MAX_ATTEMPTS = 5;
const UINT16_MAX = 65_535;
const INT32_MAX = 2_147_483_647;

function toBps(pct: number, max: number, min = 0): number {
  return Math.min(Math.max(Math.round(pct * 100), min), max);
}

/** A score as a memo, in fixed field order: wallet, score, win rate, average return, drawdown, hold time, fees, closed count. */
export function reputationMemo(wallet: string, r: Pick<ScoreRow, "score" | "winRatePct" | "avgReturnPct" | "avgDrawdownPct" | "avgHoldSeconds" | "feePct" | "closed">): string {
  return [
    MEMO_PREFIX,
    "reputation",
    "v1",
    wallet,
    r.score,
    toBps(r.winRatePct, UINT16_MAX),
    toBps(r.avgReturnPct, INT32_MAX, -INT32_MAX),
    toBps(r.avgDrawdownPct, UINT16_MAX),
    Math.min(Math.max(r.avgHoldSeconds, 0), 4_294_967_295),
    toBps(r.feePct, UINT16_MAX),
    r.closed,
  ].join(":");
}

/**
 * Every closed position with a verified thesis, once each, however many theses it had. A deleted thesis still
 * counts: otherwise anyone could tidy their losers away. The earliest thesis on a position sets its start.
 */
async function closedPositions(userId?: string): Promise<Map<string, ClosedPositionStats[]>> {
  const rows = await db()
    .select({
      userId: schema.theses.userId,
      positionId: schema.positions.id,
      closedAt: schema.positions.closedAt,
      ts: schema.theses.ts,
      priceAtPost: schema.theses.priceAtPost,
      low: schema.theses.lowPriceSincePost,
      priceAtResolve: schema.theses.priceAtResolve,
      returnPct: schema.theses.returnPct,
      outcome: schema.theses.outcome,
    })
    .from(schema.theses)
    .innerJoin(schema.users, eq(schema.users.id, schema.theses.userId))
    .innerJoin(
      schema.positions,
      and(
        eq(schema.positions.userId, schema.theses.userId),
        eq(schema.positions.tokenChain, schema.theses.tokenChain),
        eq(schema.positions.tokenAddr, schema.theses.tokenAddr),
        lte(schema.positions.openedAt, schema.theses.ts),
        gt(schema.positions.closedAt, schema.theses.ts),
      ),
    )
    .where(and(eq(schema.theses.verified, true), inArray(schema.theses.outcome, ["right", "wrong"]), eq(schema.users.isBanned, false), userId ? eq(schema.theses.userId, userId) : undefined))
    .orderBy(asc(schema.theses.ts));

  const first = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!first.has(row.positionId)) first.set(row.positionId, row);
  const ids = [...first.keys()];
  const fees = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200);
    const costs = await db().execute<{ id: string; fee: string | null; volume: string | null }>(sql`
      select p.id, sum(t.fee_usd) as fee, sum(coalesce(t.usd_in, 0) + coalesce(t.usd_out, 0)) as volume
      from positions p join trades t on t.user_id = p.user_id and t.token_chain = p.token_chain and t.token_addr = p.token_addr
      where p.id in ${batch} and t.status = 'filled' and t.filled_at >= p.opened_at and t.filled_at <= p.closed_at
      group by p.id
    `);
    for (const row of costs.rows) {
      const volume = D(row.volume ?? 0);
      fees.set(row.id, volume.gt(0) ? D(row.fee ?? 0).div(volume).mul(100).toNumber() : 0);
    }
  }

  const byUser = new Map<string, ClosedPositionStats[]>();
  for (const [positionId, row] of first) {
    const posted = D(row.priceAtPost);
    // Before lows were tracked, the only prices on record are the post and the sale, so this is the least it dipped.
    const low = D(row.low ?? (row.priceAtResolve && D(row.priceAtResolve).lt(posted) ? row.priceAtResolve : posted));
    const stats: ClosedPositionStats = {
      won: row.outcome === "right",
      returnPct: row.returnPct ?? 0,
      drawdownPct: posted.gt(0) && low.lt(posted) ? posted.sub(low).div(posted).mul(100).toNumber() : 0,
      holdSeconds: Math.round((row.closedAt!.getTime() - row.ts.getTime()) / 1000),
      feePct: fees.get(positionId) ?? 0,
    };
    byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), stats]);
  }
  return byUser;
}

/**
 * Every closed perp, as one record entry each. Perps are public from the moment they open, so they count without
 * a thesis. A partial close is booked as its own closed slice with the same open time, so slices are put back
 * together first: one position, one entry. Paper perps only count on a paper copy of the app.
 */
async function closedPerps(userId?: string): Promise<Map<string, ClosedPositionStats[]>> {
  const p = schema.perpPositions;
  const rows = await db()
    .select({
      userId: p.userId,
      pairIndex: p.pairIndex,
      side: p.side,
      status: p.status,
      collateralUsd: p.collateralUsd,
      leverage: p.leverage,
      entryPrice: p.entryPrice,
      stopLoss: p.stopLoss,
      realizedPnlUsd: p.realizedPnlUsd,
      feesUsd: p.feesUsd,
      openedAt: p.openedAt,
      closedAt: p.closedAt,
    })
    .from(p)
    .innerJoin(schema.users, eq(schema.users.id, p.userId))
    .where(
      and(
        inArray(p.status, ["closed", "liquidated"]),
        eq(p.isPaper, env().TRADING_MODE === "paper"),
        eq(schema.users.isBanned, false),
        sql`${p.openedAt} is not null and ${p.closedAt} is not null`,
        userId ? eq(p.userId, userId) : undefined,
      ),
    );
  type Merged = { userId: string; side: "long" | "short"; collateral: number; leverage: number; entry: number | null; stop: number | null; pnl: number; fees: number; openedAt: Date; closedAt: Date; liquidated: boolean };
  const merged = new Map<string, Merged>();
  for (const r of rows) {
    const key = `${r.userId}:${r.pairIndex}:${r.openedAt!.getTime()}`;
    const m = merged.get(key);
    const collateral = Number(r.collateralUsd);
    if (!m) {
      merged.set(key, {
        userId: r.userId,
        side: r.side,
        collateral,
        leverage: r.leverage,
        entry: r.entryPrice === null ? null : Number(r.entryPrice),
        stop: r.stopLoss === null ? null : Number(r.stopLoss),
        pnl: Number(r.realizedPnlUsd ?? 0),
        fees: Number(r.feesUsd),
        openedAt: r.openedAt!,
        closedAt: r.closedAt!,
        liquidated: r.status === "liquidated",
      });
      continue;
    }
    m.collateral += collateral;
    m.pnl += Number(r.realizedPnlUsd ?? 0);
    m.fees += Number(r.feesUsd);
    if (r.closedAt! > m.closedAt) m.closedAt = r.closedAt!;
    m.stop ??= r.stopLoss === null ? null : Number(r.stopLoss);
    m.liquidated ||= r.status === "liquidated";
  }
  const byUser = new Map<string, ClosedPositionStats[]>();
  for (const m of merged.values()) {
    const stats = perpPositionStats({ side: m.side, collateralUsd: m.collateral, leverage: m.leverage, entryPrice: m.entry, stopLoss: m.stop, realizedPnlUsd: m.pnl, feesUsd: m.fees, openedAt: m.openedAt, closedAt: m.closedAt, liquidated: m.liquidated });
    byUser.set(m.userId, [...(byUser.get(m.userId) ?? []), stats]);
  }
  return byUser;
}

function scoreValues(r: Reputation) {
  return {
    score: r.score,
    closed: r.closed,
    perpsClosed: r.perpsClosed,
    wins: r.wins,
    winRatePct: r.winRatePct,
    avgReturnPct: r.avgReturnPct,
    avgDrawdownPct: r.avgDrawdownPct,
    avgHoldSeconds: Math.round(r.avgHoldSeconds),
    feePct: r.feePct,
    components: r.components,
    computedAt: new Date(),
  };
}

/** Recomputes scores. Runs after every sale for that seller, and for everyone on a timer. */
export async function refreshReputation(opts: { userId?: string } = {}): Promise<number> {
  const [spot, perps] = await Promise.all([closedPositions(opts.userId), closedPerps(opts.userId)]);
  const byUser = new Map(spot);
  for (const [userId, list] of perps) byUser.set(userId, [...(byUser.get(userId) ?? []), ...list]);
  for (const [userId, positions] of byUser) {
    const reputation = reputationScore(positions);
    if (!reputation) continue;
    const values = scoreValues(reputation);
    await db()
      .insert(schema.reputationScores)
      .values({ userId, ...values })
      .onConflictDoUpdate({ target: schema.reputationScores.userId, set: values });
  }
  return byUser.size;
}

function toReputation(row: ScoreRow): Reputation {
  return {
    score: row.score,
    provisional: row.closed < LEADERBOARD_MIN_RESOLVED,
    closed: row.closed,
    perpsClosed: row.perpsClosed,
    wins: row.wins,
    winRatePct: row.winRatePct,
    avgReturnPct: row.avgReturnPct,
    avgDrawdownPct: row.avgDrawdownPct,
    avgHoldSeconds: row.avgHoldSeconds,
    feePct: row.feePct,
    components: row.components as ReputationComponents,
  };
}

function toView(row: ScoreRow, wallet: string | null, relayer: string | null): ReputationView {
  return {
    ...toReputation(row),
    wallet,
    // Scores are memos from the relayer, so its address is where to read them.
    registry: relayer ?? "",
    attestChain: row.attestChain as ChainKey,
    attestTx: row.attestTx,
    attestedAt: row.attestedAt?.toISOString() ?? null,
    computedAt: row.computedAt.toISOString(),
  };
}

export async function reputationOf(userId: string): Promise<ReputationView | null> {
  const row = await db().query.reputationScores.findFirst({ where: eq(schema.reputationScores.userId, userId) });
  if (!row) return null;
  const [wallet, relayer] = await Promise.all([
    db().query.wallets.findFirst({ where: and(eq(schema.wallets.userId, userId), eq(schema.wallets.chainType, "solana"), eq(schema.wallets.isEmbedded, true)) }),
    relayerAddress(),
  ]);
  return toView(row, wallet?.address ?? null, relayer);
}

/** For any app or bot: a wallet's score, with no account needed. Takes the Solana wallet, or the EVM one. */
export async function reputationByWallet(wallet: string): Promise<(ReputationView & { username: string }) | null> {
  // Base58 is case-sensitive; EVM addresses aren't.
  const match = isSolanaAddress(wallet)
    ? and(eq(schema.wallets.address, wallet), eq(schema.wallets.chainType, "solana"))
    : and(sql`lower(${schema.wallets.address}) = ${wallet.toLowerCase()}`, eq(schema.wallets.chainType, "evm"));
  const [row] = await db()
    .select({ score: schema.reputationScores, username: schema.users.username, address: schema.wallets.address })
    .from(schema.wallets)
    .innerJoin(schema.users, eq(schema.users.id, schema.wallets.userId))
    .innerJoin(schema.reputationScores, eq(schema.reputationScores.userId, schema.wallets.userId))
    .where(and(match, eq(schema.users.isBanned, false)))
    .limit(1);
  if (!row) return null;
  const solana = await db().query.wallets.findFirst({ where: and(eq(schema.wallets.userId, row.score.userId), eq(schema.wallets.chainType, "solana"), eq(schema.wallets.isEmbedded, true)) });
  return { ...toView(row.score, solana?.address ?? row.address, await relayerAddress()), username: row.username };
}

export async function scoresFor(userIds: string[]): Promise<Map<string, number>> {
  if (!userIds.length) return new Map();
  const rows = await db().select({ userId: schema.reputationScores.userId, score: schema.reputationScores.score }).from(schema.reputationScores).where(inArray(schema.reputationScores.userId, userIds));
  return new Map(rows.map((r) => [r.userId, r.score]));
}

/**
 * Ranked by the score. Someone with too short a record comes back in `provisional` rather than being hidden,
 * so they can see where they'd stand. Realized profit is shown but never ranks: being right matters more here
 * than being big.
 */
/**
 * Everyone with a profile who has no score yet, so a new trader still shows up. A score needs a closed position
 * with a verified thesis, or a closed perp; until then they're listed by realized profit, then by trades.
 */
async function newcomers(limit: number): Promise<LeaderboardNewcomer[]> {
  const paper = env().TRADING_MODE === "paper";
  const rows = await db().execute<{ id: string; username: string; avatar_url: string | null; agent_model: string | null; created_at: Date; trades: number; pnl: string | null }>(sql`
    select u.id, u.username, u.avatar_url, u.agent_model, u.created_at,
      (select count(*)::int from trades t where t.user_id = u.id and t.status = 'filled' and t.is_paper = ${paper})
        + (select count(*)::int from perp_positions p where p.user_id = u.id and p.opened_at is not null and p.is_paper = ${paper}) as trades,
      coalesce((select sum(realized_pnl_usd) from positions ps where ps.user_id = u.id), 0)
        + coalesce((select sum(realized_pnl_usd) from perp_positions p where p.user_id = u.id and p.is_paper = ${paper}), 0) as pnl
    from users u
    where u.is_banned = false and u.username_set = true
      and not exists (select 1 from reputation_scores r where r.user_id = u.id)
    order by pnl desc nulls last, trades desc, u.created_at desc
    limit ${limit}
  `);
  return rows.rows.map((r) => ({
    user: toSummary({ id: r.id, username: r.username, avatarUrl: r.avatar_url, agentModel: r.agent_model }),
    trades: Number(r.trades),
    realizedPnlUsd: D(r.pnl ?? 0).toFixed(2),
    joinedAt: new Date(r.created_at).toISOString(),
  }));
}

export async function leaderboard(limit = 50): Promise<{ items: LeaderboardRow[]; provisional: LeaderboardRow[]; newcomers: LeaderboardNewcomer[]; versus: LeaderboardVersus }> {
  const rows = await db()
    .select({ score: schema.reputationScores, user: schema.users })
    .from(schema.reputationScores)
    .innerJoin(schema.users, eq(schema.users.id, schema.reputationScores.userId))
    .where(eq(schema.users.isBanned, false))
    .orderBy(desc(schema.reputationScores.score), desc(schema.reputationScores.closed))
    .limit(limit * 2);
  const ids = rows.map((r) => r.user.id);
  const realized = ids.length
    ? await db()
        .select({ userId: schema.positions.userId, total: sql<string>`sum(${schema.positions.realizedPnlUsd})` })
        .from(schema.positions)
        .where(inArray(schema.positions.userId, ids))
        .groupBy(schema.positions.userId)
    : [];
  const perpRealized = ids.length
    ? await db()
        .select({ userId: schema.perpPositions.userId, total: sql<string>`sum(${schema.perpPositions.realizedPnlUsd})` })
        .from(schema.perpPositions)
        .where(and(inArray(schema.perpPositions.userId, ids), eq(schema.perpPositions.isPaper, env().TRADING_MODE === "paper")))
        .groupBy(schema.perpPositions.userId)
    : [];
  const pnl = new Map(realized.map((r) => [r.userId, D(r.total ?? 0)]));
  for (const r of perpRealized) pnl.set(r.userId, (pnl.get(r.userId) ?? D(0)).add(r.total ?? 0));
  const toRow = ({ score, user }: (typeof rows)[number], index: number): LeaderboardRow => ({
    rank: index + 1,
    user: toSummary(user),
    score: score.score,
    provisional: score.closed < LEADERBOARD_MIN_RESOLVED,
    components: score.components as ReputationComponents,
    avgDrawdownPct: score.avgDrawdownPct,
    avgHoldSeconds: score.avgHoldSeconds,
    accuracy: score.winRatePct,
    resolved: score.closed,
    perpsClosed: score.perpsClosed,
    right: score.wins,
    avgReturnPct: score.avgReturnPct,
    realizedPnlUsd: D(pnl.get(user.id) ?? 0).toFixed(),
  });
  const ranked = rows.filter((r) => r.score.closed >= LEADERBOARD_MIN_RESOLVED).slice(0, limit).map(toRow);
  const provisional = rows.filter((r) => r.score.closed < LEADERBOARD_MIN_RESOLVED).slice(0, limit).map(toRow);
  const [versus, fresh] = await Promise.all([humansVersusAgents(), newcomers(limit)]);
  return { items: ranked, provisional, newcomers: fresh, versus };
}

/** Every scored human against every scored agent, however short their records so far. */
async function humansVersusAgents(): Promise<LeaderboardVersus> {
  const rows = await db()
    .select({
      isAgent: sql<boolean>`${schema.users.agentOwnerId} is not null`,
      traders: sql<number>`count(*)::int`,
      avgScore: sql<number>`avg(${schema.reputationScores.score})::float`,
      closed: sql<number>`sum(${schema.reputationScores.closed})::int`,
      wins: sql<number>`sum(${schema.reputationScores.wins})::int`,
      avgReturnPct: sql<number>`(sum(${schema.reputationScores.avgReturnPct} * ${schema.reputationScores.closed}) / nullif(sum(${schema.reputationScores.closed}), 0))::float`,
    })
    .from(schema.reputationScores)
    .innerJoin(schema.users, eq(schema.users.id, schema.reputationScores.userId))
    .where(eq(schema.users.isBanned, false))
    .groupBy(sql`${schema.users.agentOwnerId} is not null`);
  const group = (isAgent: boolean): LeaderboardGroup | null => {
    const row = rows.find((r) => r.isAgent === isAgent);
    if (!row || !row.closed) return null;
    return { traders: row.traders, avgScore: row.avgScore, winRatePct: (row.wins / row.closed) * 100, avgReturnPct: row.avgReturnPct, closed: row.closed };
  };
  return { humans: group(false), agents: group(true) };
}

/** Worker: writes changed scores on-chain, one at a time. */
export async function publishReputation(limit = 5): Promise<number> {
  if (!relayerEnabled() || isPaperMode()) return 0;
  const rows = await db()
    .select({ score: schema.reputationScores, wallet: schema.wallets.address })
    .from(schema.reputationScores)
    .innerJoin(schema.wallets, and(eq(schema.wallets.userId, schema.reputationScores.userId), eq(schema.wallets.chainType, "solana"), eq(schema.wallets.isEmbedded, true)))
    .where(
      and(
        lt(schema.reputationScores.attestAttempts, MAX_ATTEMPTS),
        or(
          isNull(schema.reputationScores.attestedScore),
          sql`${schema.reputationScores.attestedScore} <> ${schema.reputationScores.score}`,
          sql`${schema.reputationScores.attestedClosed} <> ${schema.reputationScores.closed}`,
          // A score last written on another chain is written again where readers now look.
          sql`${schema.reputationScores.attestChain} <> ${PROOF_CHAIN}`,
        ),
      ),
    )
    .orderBy(asc(schema.reputationScores.computedAt))
    .limit(limit);
  for (const { score, wallet } of rows) {
    try {
      const txHash = await writeOnce(reputationMemo(wallet, score));
      await db()
        .update(schema.reputationScores)
        .set({ attestedScore: score.score, attestedClosed: score.closed, attestTx: txHash, attestedAt: new Date(), attestAttempts: 0, attestChain: PROOF_CHAIN })
        .where(eq(schema.reputationScores.userId, score.userId));
      logger.info({ userId: score.userId, score: score.score, txHash }, "reputation attested on-chain");
    } catch (err) {
      const message = err instanceof Error ? err.message.slice(0, 200) : String(err);
      if (!isThesisSpecificFailure(err)) {
        logger.warn({ userId: score.userId, err: message }, "reputation attesting paused until the next run");
        break;
      }
      await db().update(schema.reputationScores).set({ attestAttempts: score.attestAttempts + 1 }).where(eq(schema.reputationScores.userId, score.userId));
      logger.warn({ userId: score.userId, err: message }, "reputation attest failed");
    }
  }
  return rows.length;
}
