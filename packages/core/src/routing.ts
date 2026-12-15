import { D, type Numeric } from "./money";
import { STOCK_ORACLE_GAP, stockPriceGap } from "./stocks";

/**
 * jupiter: same-chain Solana swaps (Jupiter's /order + /execute, Metis and JupiterZ RFQ).
 * flash: cross-chain fills against Solana USDC, and a same-chain alternative on Solana.
 * lifi: last-resort cross-chain route.
 */
export type ProviderId = "jupiter" | "flash" | "lifi" | "paper";
export const PROVIDER_IDS: readonly ProviderId[] = ["jupiter", "flash", "lifi", "paper"];

/** Once any quote is in, stop waiting for slower ones after this long. */
export const QUOTE_RACE_TIMEOUT_MS = 1500;
/**
 * If nothing has answered by the race window, keep waiting up to here rather than fail a trade that
 * has a route. Flash and LI.FI were both measured going past 1.5s under normal conditions.
 */
export const QUOTE_HARD_TIMEOUT_MS = 4500;
/**
 * When only one provider serves a route (Jupiter, for Solana tokens), there's nothing to race, and failing would
 * leave no route at all. Wait long enough for a rate-limit window to reset instead.
 */
export const QUOTE_SOLE_PROVIDER_TIMEOUT_MS = 12_000;

export const GUARDRAILS = {
  /** Reject buys above this price impact. */
  maxPriceImpact: 0.05,
  warnPriceImpact: 0.02,
  /** Reject buys larger than this share of pool liquidity. */
  maxPoolShare: 0.02,
  /**
   * How far a fill may fall below its quote. It's set wide enough that a one-tap order executes rather
   * than reverting when the price moves. Same-chain fills land in seconds. Cross-chain fills take about
   * 40 seconds, and Flash itself suggests 15% on those.
   */
  defaultSlippage: 0.05,
  crossChainSlippage: 0.2,
  /** Flash's own impact cap, left wide because the checks above run on the quote before anything is sent. */
  routePriceImpactCap: 0.5,
  /** How much worse an expired quote's replacement may be before the user is asked again. */
  requoteTolerance: 0.05,
} as const;

export const SCORE_WEIGHTS = {
  /** Cost of waiting: share of notional per second of ETA. */
  etaPenaltyPerSecond: 0.00002,
  /** A failed fill is worth half the notional in user pain. */
  failurePenaltyShare: 0.5,
} as const;

export interface ScoreInput {
  netOutputUsd: Numeric;
  notionalUsd: Numeric;
  etaSeconds: number;
  failureRate: number;
}

export function scoreQuote(q: ScoreInput): number {
  const notional = D(q.notionalUsd);
  const etaPenalty = notional.mul(SCORE_WEIGHTS.etaPenaltyPerSecond).mul(Math.max(q.etaSeconds, 0));
  const failurePenalty = notional.mul(q.failureRate).mul(SCORE_WEIGHTS.failurePenaltyShare);
  return D(q.netOutputUsd).sub(etaPenalty).sub(failurePenalty).toNumber();
}

/** Laplace smoothing, so one failure on a new provider doesn't read as a 100% failure rate. */
export function smoothedFailureRate(attempts: number, failures: number): number {
  return (failures + 1) / (attempts + 20);
}

export interface GuardrailInput {
  side: "buy" | "sell";
  notionalUsd: Numeric;
  priceImpact: number | null;
  poolLiquidityUsd: Numeric | null;
  riskFlagged: boolean;
  denylisted: boolean;
  /**
   * Set for tokenized stocks (xStocks), whose price can be checked against the share price. Both prices are per
   * share. `oracleFresh` is false when the share price is too old to trust, which turns a refusal into a warning.
   */
  stock?: { sharePriceUsd: string | null; tradePriceUsd: string | null; marketOpen: boolean; oracleFresh?: boolean } | null;
}

export type GuardrailCode =
  | "price_impact_high"
  | "price_impact_warn"
  | "size_over_pool_share"
  | "stock_price_gap"
  | "stock_price_gap_warn"
  | "stock_market_closed"
  | "risk_flagged"
  | "token_denied"
  | "wallet_confirm";

export interface GuardrailIssue {
  code: GuardrailCode;
  message: string;
  /** Only someone looking at the trade can accept this, so an order running in the background stops instead. */
  attended?: boolean;
}

export interface GuardrailResult {
  /** The trade may not proceed at all. */
  blocked: GuardrailIssue[];
  /** The trade needs a visible confirm rather than one tap. */
  confirm: GuardrailIssue[];
  warnings: GuardrailIssue[];
}

/**
 * Price impact and size are the person's call, so going over a limit asks them to confirm rather than
 * refusing. Risk flags and the denylist still stop a buy. Sells never get a hard stop: a token that turns
 * bad after purchase must stay exitable, so those become a visible confirm instead.
 */
const SMALL_TRADE_USD = 10;

export function evaluateGuardrails(input: GuardrailInput): GuardrailResult {
  const result: GuardrailResult = { blocked: [], confirm: [], warnings: [] };
  const hard = input.side === "buy" ? result.blocked : result.confirm;

  if (input.stock?.sharePriceUsd && input.stock.tradePriceUsd) {
    const gap = stockPriceGap(input.side, input.stock.tradePriceUsd, input.stock.sharePriceUsd);
    const pct = (gap * 100).toFixed(1);
    const versus = input.side === "buy" ? "more than" : "less than";
    // Out of hours the share price stands still while the token keeps trading, so a gap then is expected and
    // only warned about. While the market is open, with a fresh share price, a big gap stops a buy.
    const enforce = input.stock.marketOpen && input.stock.oracleFresh !== false;
    if (gap > STOCK_ORACLE_GAP.block && enforce) {
      hard.push({ code: "stock_price_gap", message: `This price is ${pct}% ${versus} the share price, so the pool is out of line with the stock.`, attended: true });
    } else if (gap > STOCK_ORACLE_GAP.warn) {
      result.warnings.push({ code: "stock_price_gap_warn", message: `This price is ${pct}% ${versus} the last share price.` });
    }
  }
  if (input.stock && !input.stock.marketOpen) {
    result.warnings.push({ code: "stock_market_closed", message: "The US stock market is closed. The token still trades on Solana, but its price can drift from the share price until the market reopens." });
  }

  if (input.denylisted) {
    (input.side === "buy" ? result.blocked : result.confirm).push({
      code: "token_denied",
      message: "This token is on the denylist.",
    });
  }
  if (input.riskFlagged) {
    hard.push({ code: "risk_flagged", message: "This token is flagged as high risk." });
  }
  if (input.priceImpact !== null) {
    const pct = (input.priceImpact * 100).toFixed(1);
    if (input.priceImpact > GUARDRAILS.maxPriceImpact) {
      // On a small trade this is mostly the route's fixed costs, not the pool moving.
      if (D(input.notionalUsd).lt(SMALL_TRADE_USD)) {
        result.confirm.push({ code: "price_impact_high", message: `Route costs would take ${pct}% of this small trade.` });
      } else {
        result.confirm.push({ code: "price_impact_high", message: `Price impact is ${pct}%, so you'd get noticeably less than the market price.`, attended: input.side === "buy" });
      }
    } else if (input.priceImpact > GUARDRAILS.warnPriceImpact) {
      result.warnings.push({ code: "price_impact_warn", message: `Price impact is ${pct}%.` });
    }
  }
  if (input.poolLiquidityUsd !== null && D(input.poolLiquidityUsd).gt(0)) {
    const share = D(input.notionalUsd).div(input.poolLiquidityUsd);
    if (share.gt(GUARDRAILS.maxPoolShare)) {
      result.confirm.push({
        code: "size_over_pool_share",
        message: `This trade is ${share.mul(100).toFixed(1)}% of the pool's liquidity, so it will move the price.`,
        attended: input.side === "buy",
      });
    }
  }
  return result;
}

export function resolveSlippage(sameChain: boolean): number {
  return sameChain ? GUARDRAILS.defaultSlippage : GUARDRAILS.crossChainSlippage;
}

export type TradeStatus =
  | "awaiting_signature"
  | "pending"
  | "source_confirmed"
  | "filled"
  | "refunded"
  | "failed";

export const TERMINAL_STATUSES: TradeStatus[] = ["filled", "refunded", "failed"];

export const CAP_DEFAULTS = {
  perTradeUsd: "250",
  dailyUsd: "1000",
  grantDays: 30,
} as const;

export interface CapCheck {
  allowed: boolean;
  reason?: "per_trade" | "daily";
}

export function checkSpendCaps(input: {
  amountUsd: Numeric;
  spentTodayUsd: Numeric;
  perTradeCapUsd: Numeric;
  dailyCapUsd: Numeric;
}): CapCheck {
  const amount = D(input.amountUsd);
  if (amount.gt(input.perTradeCapUsd)) return { allowed: false, reason: "per_trade" };
  if (amount.add(input.spentTodayUsd).gt(input.dailyCapUsd)) return { allowed: false, reason: "daily" };
  return { allowed: true };
}

export type OrderType = "limit_buy" | "limit_sell" | "stop_buy" | "stop_loss" | "take_profit";

export function orderSide(type: OrderType): "buy" | "sell" {
  return type === "limit_buy" || type === "stop_buy" ? "buy" : "sell";
}

/** Whether the order waits for the price to fall to its trigger, or to rise to it. */
export function orderDirection(type: OrderType): "lower" | "upper" {
  return type === "limit_buy" || type === "stop_loss" ? "lower" : "upper";
}

export function triggerHit(direction: "lower" | "upper", trigger: Numeric, price: Numeric): boolean {
  return direction === "lower" ? D(price).lte(trigger) : D(price).gte(trigger);
}

/** An order set on the wrong side of the market would run straight away, which is never what was meant. */
export function triggerProblem(type: OrderType, trigger: Numeric, market: Numeric): string | null {
  if (orderDirection(type) === "lower") {
    if (D(trigger).lt(market)) return null;
    return type === "limit_buy" ? "A limit buy waits for a lower price, so set it below the current price." : "A stop-loss sits below the current price, so set it lower.";
  }
  if (D(trigger).gt(market)) return null;
  if (type === "stop_buy") return "A stop-buy waits for the price to rise, so set it above the current price.";
  return type === "take_profit" ? "A take-profit sits above the current price, so set it higher." : "A limit sell waits for a higher price, so set it above the current price.";
}
