import { z } from "zod";

/**
 * Perpetuals run on Pacifica, a Solana-native perps exchange: margined in Solana USDC, deposited on-chain into
 * Pacifica's program, with orders signed by the user's own Solana wallet (ed25519 over the order). Each market is
 * named by its symbol ("BTC", "NVDA", "XAU"), and an account holds at most one position per market.
 */
export type PerpSide = "long" | "short";
export type PerpAssetClass =
  "crypto" | "equity" | "fx" | "metal" | "commodity" | "index" | "other";
export type PerpStatus =
  | "pending"
  | "open"
  | "closing"
  | "closed"
  | "liquidated"
  | "cancelled"
  | "failed";

export interface PerpMarketView {
  /** As the venue names it, e.g. "BTC" or "NVDA". This is the market's id everywhere in the app. */
  symbol: string;
  base: string;
  assetClass: PerpAssetClass;
  minLeverage: number;
  maxLeverage: number;
  /** Smallest position, collateral times leverage, in USD. */
  minPositionUsd: number;
  /** Order sizes are whole multiples of this, in the base asset. */
  lotSize: string;
  /** Prices are whole multiples of this. */
  tickSize: string;
  /** The market only allows isolated margin. Every position here is isolated anyway. */
  isolatedOnly: boolean;
  priceUsd: number | null;
  /** The asset's logo: the stock's token image, the coin's, a metal or commodity icon the app ships, or a flag. */
  imageUrl: string | null;
  /** Long and short open interest, and the cap, in USD. */
  openInterest: { longUsd: number; shortUsd: number; maxUsd: number | null };
  /** Stocks and FX follow their market's hours. Closed means no new trades until it reopens. */
  isOpen: boolean;
  /** Fee on each side of the trade, as a percent of position size. */
  openFeePct: number;
  closeFeePct: number;
  /** Hourly funding rate for each side. Positive means that side pays. Null if the venue gave none. */
  fundingRate: { long: number; short: number } | null;
}

export interface PerpPositionView {
  id: string;
  market: Pick<PerpMarketView, "symbol" | "base" | "assetClass">;
  side: PerpSide;
  status: PerpStatus;
  collateralUsd: string;
  leverage: number;
  sizeUsd: string;
  entryPrice: string | null;
  markPrice: string | null;
  liquidationPrice: string | null;
  takeProfit: string | null;
  stopLoss: string | null;
  /** Live while open, realized once closed. */
  pnlUsd: string | null;
  pnlPct: number | null;
  closePrice: string | null;
  openTx: string | null;
  closeTx: string | null;
  isPaper: boolean;
  error: string | null;
  /** An agent's public reason for opening it. */
  reason: string | null;
  createdAt: string;
  openedAt: string | null;
  closedAt: string | null;
}

/** Pacifica's market symbols: letters and digits, with "k" prefixes like kPEPE. */
export const perpSymbolSchema = z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9]+$/, "Unknown market.");

/** The user's margin account on Pacifica, separate from their wallet USDC. */
export interface PerpAccountView {
  /** Their Solana wallet, which is also their Pacifica account. */
  account: string | null;
  /** Account equity, open positions' PnL included. */
  equityUsd: string;
  /** USDC sitting in the account, available to open positions with. */
  availableUsd: string;
  /** What a withdrawal could take out right now, before Pacifica's fee. */
  withdrawableUsd: string;
  /** Deposits still being credited. */
  pendingUsd: string;
  withdrawFeeUsd: number;
  minDepositUsd: number;
  isPaper: boolean;
}

export const perpWithdrawSchema = z
  .object({
    amountUsd: z.string().regex(/^\d+(\.\d+)?$/).optional(),
    max: z.boolean().optional(),
  })
  .refine((v) => v.max || (v.amountUsd && Number(v.amountUsd) > 0), { message: "Enter an amount." });

/** Moving USDC between the wallet and the Pacifica account: an amount, or everything there is. */
export const perpTransferSchema = perpWithdrawSchema;

export const perpOpenSchema = z.object({
  symbol: perpSymbolSchema,
  side: z.enum(["long", "short"]),
  collateralUsd: z.number().positive().max(100_000),
  /** Pacifica takes whole-number leverage. */
  leverage: z.number().int().positive().max(100),
  takeProfit: z.number().positive().optional(),
  stopLoss: z.number().positive().optional(),
});
export type PerpOpenInput = z.infer<typeof perpOpenSchema>;
export const perpCloseSchema = z.object({
  percent: z.number().gt(0).max(100).default(100),
});
export const perpTpSlSchema = z.object({
  takeProfit: z.number().positive().nullable().optional(),
  stopLoss: z.number().positive().nullable().optional(),
});
export const perpMarginSchema = z.object({
  action: z.enum(["add", "remove"]),
  amountUsd: z.number().positive().max(100_000),
});

/** Positions are liquidated when losses reach this share of collateral. */
export const PERP_LIQUIDATION_LOSS = 0.9;

function direction(side: PerpSide): 1 | -1 {
  return side === "long" ? 1 : -1;
}

/** Profit or loss before fees, in USD. */
export function perpPnlUsd(
  p: {
    side: PerpSide;
    collateralUsd: number;
    leverage: number;
    entryPrice: number;
  },
  price: number,
): number {
  if (p.entryPrice <= 0) return 0;
  return (
    p.collateralUsd *
    p.leverage *
    ((price - p.entryPrice) / p.entryPrice) *
    direction(p.side)
  );
}

/** The price at which losses reach the liquidation threshold. An estimate: the venue's own value wins when known. */
export function perpLiquidationPrice(p: {
  side: PerpSide;
  leverage: number;
  entryPrice: number;
}): number {
  return (
    p.entryPrice *
    (1 - (direction(p.side) * PERP_LIQUIDATION_LOSS) / p.leverage)
  );
}

/** Extra margin the server asks for on top of collateral and the opening fee, for a fill a little off the mark. */
export const PERP_MARGIN_CUSHION = 0.01;

/**
 * The most collateral that can go into a new position: what the perps account has free, plus the wallet when a
 * deposit is possible (Pacifica takes at least its minimum), less the opening fee and cushion the server adds.
 * Rounded down to the cent.
 */
export function perpMaxCollateral(p: {
  walletUsd: number;
  inPerpsUsd: number;
  leverage: number;
  openFeePct: number;
  minDepositUsd: number;
}): number {
  const usable = p.walletUsd >= p.minDepositUsd ? p.walletUsd + p.inPerpsUsd : p.inPerpsUsd;
  const perDollar = 1 + (p.leverage * p.openFeePct) / 100 + PERP_MARGIN_CUSHION;
  return Math.max(0, Math.floor((usable / perDollar) * 100) / 100);
}

/** Why an order can't go, or null if it can. */
export function perpOrderProblem(
  market: Pick<
    PerpMarketView,
    "minLeverage" | "maxLeverage" | "minPositionUsd" | "isOpen" | "symbol"
  >,
  order: {
    collateralUsd: number;
    leverage: number;
    side: PerpSide;
    takeProfit?: number;
    stopLoss?: number;
  },
  price: number | null,
): string | null {
  if (!market.isOpen)
    return `${market.symbol} is closed right now. It trades during its market's hours.`;
  if (
    order.leverage < market.minLeverage ||
    order.leverage > market.maxLeverage
  )
    return `Leverage on ${market.symbol} has to be between ${market.minLeverage}x and ${market.maxLeverage}x.`;
  if (order.collateralUsd * order.leverage < market.minPositionUsd)
    return `The smallest position on ${market.symbol} is $${market.minPositionUsd} (collateral times leverage).`;
  if (price !== null) {
    const dir = direction(order.side);
    if (order.takeProfit !== undefined && (order.takeProfit - price) * dir <= 0)
      return "Take-profit has to be on the winning side of the current price.";
    if (order.stopLoss !== undefined && (price - order.stopLoss) * dir <= 0)
      return "Stop-loss has to be on the losing side of the current price.";
  }
  return null;
}

/**
 * Pacifica on Solana mainnet. The deposit accounts were read off a live deposit transaction on 2026-12-09:
 * the instruction is Anchor's `deposit` (discriminator sha256("global:deposit")[..8]) with a u64 USDC amount.
 */
export const PACIFICA = {
  api: "https://api.pacifica.fi/api/v1",
  program: "PCFA5iYgmqK6MqPhWNKg7Yv7auX7VZ4Cx7T1eJyrAMH",
  centralState: "9Gdmhq4Gv1LnNMp7aiS1HSVd7pNnXNMsbuXALCQRmGjY",
  vault: "72R843XwZxqWhsJceARQQTTbYtWy6Zw9et2YV4FpRHTa",
  eventAuthority: "2cPFdP7ADcdQE2rG9BqASYAVosZv3PX5yCyTdYCfGq8V",
  depositDiscriminator: [242, 35, 198, 137, 82, 225, 242, 182] as const,
  /** Smallest deposit Pacifica credits, in USD. */
  minDepositUsd: 10,
  /** Pacifica charges this on every withdrawal, in USD, and won't withdraw less. */
  withdrawFeeUsd: 1,
  /** Taker fee at the base tier, as a fraction. The account's own rate is used when known. */
  takerFee: 0.0004,
  /** How long a signed request stays valid, in ms. */
  expiryWindowMs: 30_000,
} as const;

/** The request types the app signs for Pacifica. Anything else (binding an agent key, subaccount transfers) is refused. */
export const PACIFICA_SIGNED_TYPES = [
  "create_market_order",
  "create_order",
  "cancel_order",
  "set_position_tpsl",
  "update_leverage",
  "update_margin_mode",
  "cancel_stop_order",
  "add_isolated_margin",
  "withdraw",
  "approve_builder_code",
] as const;
export type PacificaSignedType = (typeof PACIFICA_SIGNED_TYPES)[number];

const EQUITY = new Set(["NVDA", "TSLA", "GOOGL", "META", "PLTR", "HOOD", "CRCL", "MSTR", "MU", "SPCX", "ANT", "SKHYNIX", "SAMSUNG", "SNDK", "BP", "URNM", "DRAM"]);
const INDEX = new Set(["SP500", "QQQ"]);
const FX = new Set(["USDJPY", "EURUSD"]);
const METAL = new Set(["XAU", "XAG", "PLATINUM", "COPPER", "PAXG"]);
const COMMODITY = new Set(["CL", "NATGAS"]);

/** Pacifica doesn't label asset classes, so this sorts its symbols for the filters. Anything unknown is crypto. */
export function pacificaAssetClass(symbol: string): PerpAssetClass {
  const s = symbol.toUpperCase();
  if (EQUITY.has(s)) return "equity";
  if (INDEX.has(s)) return "index";
  if (FX.has(s)) return "fx";
  if (METAL.has(s)) return "metal";
  if (COMMODITY.has(s)) return "commodity";
  return "crypto";
}

/** Rounds a base-asset amount down to the market's lot size, as a plain decimal string. Never rounds up. */
export function roundToLot(amount: number | string, lotSize: string): string {
  const lot = Number(lotSize);
  const value = Number(amount);
  if (!(lot > 0) || !(value > 0)) return "0";
  const decimals = (lotSize.split(".")[1] ?? "").replace(/0+$/, "").length;
  // Work in integer lots to dodge float drift (0.1 + 0.2), then format with the lot's precision.
  const lots = Math.floor(value / lot + 1e-9);
  return lots > 0 ? (lots * lot).toFixed(decimals) : "0";
}

/** Rounds a price to the market's tick size. Toward the trader's protection: down for longs' stops, up for shorts'. */
export function roundToTick(price: number, tickSize: string, mode: "down" | "up" | "nearest" = "nearest"): string {
  const tick = Number(tickSize);
  if (!(tick > 0) || !(price > 0)) return String(price);
  const decimals = (tickSize.split(".")[1] ?? "").replace(/0+$/, "").length;
  const ticks = price / tick;
  const n = mode === "down" ? Math.floor(ticks + 1e-9) : mode === "up" ? Math.ceil(ticks - 1e-9) : Math.round(ticks);
  return (n * tick).toFixed(decimals);
}
