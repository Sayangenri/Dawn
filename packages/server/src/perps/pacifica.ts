import { randomUUID } from "node:crypto";
import { PACIFICA, PACIFICA_SIGNED_TYPES, SOLANA_PROGRAMS, SOLANA_USDC, type PacificaSignedType } from "@firstlight/core";
import { AccountRole, address, type Instruction } from "@solana/kit";
import { AppError } from "../errors";
import { HttpError, fetchJson } from "../http";
import { logger } from "../logger";
import { associatedTokenAddress, buildTransaction, computeBudgetInstructions } from "../solana";
import { performServerStep, type SigningWallets } from "../trading/signer";

/**
 * Pacifica, a Solana perps exchange. Margin is USDC deposited on-chain into its program; everything else (orders,
 * TP/SL, leverage, withdrawals) is a JSON request signed by the account's own Solana key. The account IS the user's
 * Solana wallet, and withdrawals only ever go back to that wallet, so a signed request can't send money anywhere else.
 */

export class PacificaError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | string | null,
    message: string,
  ) {
    super(message);
    this.name = "PacificaError";
  }
}

const PACIFICA_CODES = {
  insufficientBalance: 5,
  invalidLeverage: 11,
  cannotUpdateMargin: 12,
  positionNotFound: 13,
  tradingDisabled: 38,
} as const;
export { PACIFICA_CODES };

interface Envelope<T> {
  success?: boolean;
  data?: T;
  error?: string | null;
  code?: number | string | null;
  error_id?: string;
}

function toPacificaError(err: unknown): unknown {
  if (!(err instanceof HttpError)) return err;
  try {
    const body = JSON.parse(err.body) as Envelope<unknown>;
    return new PacificaError(err.status, body.code ?? body.error_id ?? null, body.error ?? `Pacifica answered ${err.status}.`);
  } catch {
    return new PacificaError(err.status, null, err.status === 403 ? "Pacifica doesn't accept orders from this region." : `Pacifica answered ${err.status}.`);
  }
}

export async function pacificaGet<T>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> {
  const url = new URL(`${PACIFICA.api}${path}`);
  for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
  try {
    const res = await fetchJson<Envelope<T>>(url.toString(), { timeoutMs: 6_000, retries: 1 });
    if (res.success === false) throw new PacificaError(400, res.code ?? null, res.error ?? "Pacifica refused the request.");
    return res.data as T;
  } catch (err) {
    throw toPacificaError(err);
  }
}

/** Keys sorted at every level, as Pacifica canonicalizes before verifying. Arrays keep their order. */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/**
 * The exact text that gets signed: `{"data":{...},"expiry_window":N,"timestamp":N,"type":"..."}`, compact, keys
 * sorted. Every value the app sends is ASCII, so this matches Python's json.dumps byte for byte.
 */
export function pacificaMessage(type: PacificaSignedType, data: Record<string, unknown>, timestamp: number, expiryWindow: number = PACIFICA.expiryWindowMs): string {
  return JSON.stringify(sortKeys({ timestamp, expiry_window: expiryWindow, type, data }));
}

/** Drops undefined fields, which JSON.stringify would skip anyway, so the signed text and the body agree. */
function clean(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
}

/**
 * Signs a request with the user's Solana wallet, through Privy and the app's signing policy, and sends it.
 * Only the request types the app needs can be signed: binding an agent key or moving funds between
 * subaccounts would hand control of the account elsewhere, so those never go out.
 */
export async function pacificaSigned<T>(
  wallets: SigningWallets,
  path: string,
  type: PacificaSignedType,
  data: Record<string, unknown>,
  ctx: { userId: string; tradeId: string },
): Promise<T> {
  if (!(PACIFICA_SIGNED_TYPES as readonly string[]).includes(type)) throw new Error(`Refusing to sign a Pacifica "${type}" request.`);
  if (!wallets.solanaAddress) throw new AppError(409, "wallet_not_ready", "Your Solana wallet isn't ready yet.");
  const payload = clean(data);
  const timestamp = Date.now();
  const message = pacificaMessage(type, payload, timestamp);
  const signed = await performServerStep(wallets, { id: `pacifica-${type}`, kind: "svm_message", chain: "solana", label: "Sign perps request", message }, ctx);
  if (!signed.signature) throw new Error("Privy returned no signature.");
  const body = { account: wallets.solanaAddress, signature: signed.signature, timestamp, expiry_window: PACIFICA.expiryWindowMs, ...payload };
  try {
    const res = await fetchJson<Envelope<T> & T>(`${PACIFICA.api}${path}`, { method: "POST", body, timeoutMs: 10_000 });
    if (res.success === false) throw new PacificaError(400, res.code ?? null, res.error ?? "Pacifica refused the request.");
    // Most answers are `{ success, data }`; order creation answers `{ order_id }` at the top level.
    return (res.data ?? res) as T;
  } catch (err) {
    const e = toPacificaError(err);
    if (e instanceof PacificaError) logger.warn({ type, status: e.status, code: e.code, err: e.message.slice(0, 200) }, "pacifica refused a request");
    throw e;
  }
}

// ---- Reads ----

export interface PacificaMarketInfo {
  symbol: string;
  tick_size: string;
  lot_size: string;
  max_leverage: number;
  isolated_only: boolean;
  min_order_size: string;
  max_order_size: string;
  funding_rate: string;
  next_funding_rate: string;
  instrument_type?: string;
  base_asset?: string;
}

export interface PacificaPrice {
  symbol: string;
  mark: string;
  oracle: string;
  mid: string;
  funding: string;
  next_funding: string;
  open_interest: string;
  volume_24h: string;
  yesterday_price: string;
  timestamp: number;
}

export interface PacificaAccount {
  balance: string;
  account_equity: string;
  available_to_spend: string;
  available_to_withdraw: string;
  pending_balance: string;
  total_margin_used: string;
  taker_fee?: string;
  maker_fee?: string;
  positions_count?: number;
}

export interface PacificaPosition {
  symbol: string;
  side: "bid" | "ask";
  amount: string;
  entry_price: string;
  margin: string | null;
  funding: string | null;
  isolated: boolean;
  liquidation_price: string | null;
  created_at: number;
  updated_at: number;
}

export interface PacificaFill {
  history_id: number;
  order_id: number;
  client_order_id: string | null;
  symbol: string;
  amount: string;
  price: string;
  entry_price: string;
  fee: string;
  pnl: string;
  event_type: string;
  side: "open_long" | "open_short" | "close_long" | "close_short";
  created_at: number;
  cause: "normal" | "market_liquidation" | "backstop_liquidation" | "settlement" | string;
}

export interface PacificaOpenOrder {
  order_id: number;
  client_order_id: string | null;
  symbol: string;
  side: "bid" | "ask";
  order_type: string;
  stop_price: string | null;
  reduce_only: boolean;
  created_at: number;
}

export interface PacificaCandle {
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
}

export const pacificaInfo = () => pacificaGet<PacificaMarketInfo[]>("/info");
export const pacificaPrices = () => pacificaGet<PacificaPrice[]>("/info/prices");

/** Null when the account has never deposited: Pacifica doesn't know it yet. */
export async function pacificaAccount(account: string): Promise<PacificaAccount | null> {
  try {
    return await pacificaGet<PacificaAccount>("/account", { account });
  } catch (err) {
    if (err instanceof PacificaError && (err.status === 404 || /not found|does not exist/i.test(err.message))) return null;
    throw err;
  }
}

export async function pacificaPositions(account: string): Promise<PacificaPosition[]> {
  try {
    return (await pacificaGet<PacificaPosition[]>("/positions", { account })) ?? [];
  } catch (err) {
    if (err instanceof PacificaError && err.status === 404) return [];
    throw err;
  }
}

export async function pacificaOpenOrders(account: string): Promise<PacificaOpenOrder[]> {
  try {
    return (await pacificaGet<PacificaOpenOrder[]>("/orders", { account })) ?? [];
  } catch (err) {
    if (err instanceof PacificaError && err.status === 404) return [];
    throw err;
  }
}

/** Fills on one market since a time, oldest first. Follows the cursor, up to a few pages. */
export async function pacificaFills(account: string, symbol: string, sinceMs: number): Promise<PacificaFill[]> {
  const out: PacificaFill[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const url = new URL(`${PACIFICA.api}/trades/history`);
    url.searchParams.set("account", account);
    url.searchParams.set("symbol", symbol);
    url.searchParams.set("start_time", String(Math.max(0, sinceMs - 5_000)));
    url.searchParams.set("limit", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    let res: Envelope<PacificaFill[]> & { next_cursor?: string; has_more?: boolean };
    try {
      res = await fetchJson(url.toString(), { timeoutMs: 6_000, retries: 1 });
    } catch (err) {
      throw toPacificaError(err);
    }
    out.push(...(res.data ?? []).filter((f) => f.symbol === symbol));
    if (!res.has_more || !res.next_cursor) break;
    cursor = res.next_cursor;
  }
  return out.sort((a, b) => a.created_at - b.created_at || a.history_id - b.history_id);
}

export async function pacificaCandles(symbol: string, interval: string, startMs: number): Promise<PacificaCandle[]> {
  return (await pacificaGet<PacificaCandle[]>("/kline", { symbol, interval, start_time: startMs })) ?? [];
}

// ---- Deposits ----

/**
 * Moves USDC from the wallet into Pacifica. This one's an on-chain transaction, laid out exactly as Pacifica's own
 * app sends it (read off a live deposit): the depositor, their USDC account, Pacifica's state and vault, then the
 * programs. The wallet pays its own network fee, which the gas vault covers when the wallet has no SOL.
 */
export async function buildPacificaDeposit(owner: string, amountRaw: bigint): Promise<string> {
  if (amountRaw <= 0n) throw new Error("Deposit amount must be positive.");
  const source = await associatedTokenAddress(owner, SOLANA_USDC, SOLANA_PROGRAMS.token);
  const data = new Uint8Array(16);
  data.set(PACIFICA.depositDiscriminator, 0);
  new DataView(data.buffer).setBigUint64(8, amountRaw, true);
  const deposit: Instruction = {
    programAddress: address(PACIFICA.program),
    accounts: [
      { address: address(owner), role: AccountRole.WRITABLE_SIGNER },
      { address: address(source), role: AccountRole.WRITABLE },
      { address: address(PACIFICA.centralState), role: AccountRole.WRITABLE },
      { address: address(PACIFICA.vault), role: AccountRole.WRITABLE },
      { address: address(SOLANA_PROGRAMS.token), role: AccountRole.READONLY },
      { address: address(SOLANA_PROGRAMS.associatedToken), role: AccountRole.READONLY },
      { address: address(SOLANA_USDC), role: AccountRole.READONLY },
      { address: address(SOLANA_PROGRAMS.system), role: AccountRole.READONLY },
      { address: address(PACIFICA.eventAuthority), role: AccountRole.READONLY },
      { address: address(PACIFICA.program), role: AccountRole.READONLY },
    ],
    data,
  };
  return buildTransaction(owner, [...computeBudgetInstructions(60_000), deposit]);
}

export function newClientOrderId(): string {
  return randomUUID();
}
