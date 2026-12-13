import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Env has to be in place before the server modules load, so this sits ahead of their imports.
vi.hoisted(() => {
  Object.assign(process.env, {
    NODE_ENV: "test",
    DATABASE_URL: "postgres://localhost:5432/firstlight_test",
    REDIS_URL: "redis://localhost:6379/15",
    AUTH_MODE: "dev",
    TRADING_MODE: "paper",
    DEV_JWT_SECRET: "test-secret-test-secret-test-secret",
    APP_ORIGIN: "http://localhost:3100",
    GEO_BLOCKED_COUNTRIES: "IR,KP",
    ADMIN_TOKEN: "test-admin",
    FLASH_API_KEY: "",
    COINGECKO_API_KEY: "",
    PRIVY_APP_ID: "",
    PRIVY_APP_SECRET: "",
    PRIVY_AUTHORIZATION_KEY: "",
    PRIVY_SIGNER_ID: "",
    PRIVY_POLICY_IDS: "",
    PRIVY_SOLANA_POLICY_IDS: "",
    GAS_TOPUP_PRIVATE_KEY: "",
    PIMLICO_API_KEY: "",
    ANCHOR_RELAYER_SOLANA_PRIVATE_KEY: "",
    SOLANA_FEE_PAYER_PRIVATE_KEY: "",
    GAS_TOPUP_SOLANA_PRIVATE_KEY: "",
  });
});

import { ApiClient, ApiError, TERMS_VERSION, tokenKey, type ChainKey, type TokenSnapshot, type TradeCardView } from "@firstlight/core";
import {
  DEX_BACKGROUND_PER_MINUTE,
  DexBusyError,
  checkWatchedOrders,
  KEYS,
  CHANNELS,
  closeDb,
  closeRedis,
  db,
  fetchTokens,
  pollActiveTrades,
  publish,
  redis,
  positionMemo,
  reputationMemo,
  resolveClosedTheses,
  syncFreshFills,
  syncThesisPositions,
  trackThesisLows,
  runCopyTrades,
  sendBuyAlerts,
  runMigrations,
  schema,
  statsChanged,
} from "@firstlight/server";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { io as socketClient } from "socket.io-client";
import { buildApp } from "../src/app";
import { attachWebsocket } from "../src/ws";

const TOKEN_A = "0xbc43ce8dec648ea298c4275559b81d6261c90b67";
const TOKEN_B = "0x4c9b47dbd5933aa4574b2c27f82419e4dbbd0222";
const THIN = "0x1111111111111111111111111111111111111111";
const FLAGGED = "0x2222222222222222222222222222222222222222";
const SOL_TOKEN = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function snapshot(chain: ChainKey, address: string, price: string, liquidity: string, symbol: string): TokenSnapshot {
  const w = { m5: 1, h1: 2, h6: 3, h24: 1000 };
  const t = { buys: 10, sells: 10 };
  return {
    chain,
    address,
    symbol,
    name: symbol,
    imageUrl: null,
    priceUsd: price,
    marketCapUsd: "1000000",
    fdvUsd: "1000000",
    liquidityUsd: liquidity,
    volumeUsd: w,
    txns: { m5: t, h1: t, h6: t, h24: t },
    priceChangePct: { m5: 0, h1: 0, h6: 0, h24: 5 },
    pairAddress: "0xpool",
    dexId: "test",
    pairCreatedAt: 0,
    updatedAt: Date.now(),
  };
}

async function setPrice(chain: ChainKey, address: string, price: string, liquidity = "1000000", symbol = "TKN") {
  const key = tokenKey(chain, address);
  await redis().set(KEYS.snapshot(key), JSON.stringify(snapshot(chain, address, price, liquidity, symbol)), "EX", 3600);
  await redis().set(KEYS.price(key), price, "EX", 3600);
  await redis().set(
    KEYS.tokenInfo(key),
    JSON.stringify({
      gecko: { decimals: 18, holderCount: 100, top10Pct: 20, isHoneypot: false, imageUrl: null },
      flash: { riskFlagged: address === FLAGGED, decimals: 18, holders: 100, imageUrl: null, tradable: true },
    }),
    "EX",
    3600,
  );
}

let app: FastifyInstance;
let closeWs: () => Promise<void>;
let baseUrl: string;

async function login(handle: string) {
  const anon = new ApiClient({ baseUrl });
  const { token } = await anon.devLogin(handle);
  const client = new ApiClient({ baseUrl, getToken: () => token });
  await client.syncMe();
  await client.updateMe({ username: handle });
  await client.acceptTerms(TERMS_VERSION);
  return { client, token };
}

async function loginFunded(handle: string) {
  const session = await login(handle);
  await session.client.paperDeposit();
  return session;
}

async function enableOneTap(client: ApiClient, caps?: { perTradeCapUsd: string; dailyCapUsd: string }) {
  await client.grantSigner(caps ?? {});
  await client.approveFlash();
}

/** Buys through the whole flow: quote, execute, and an indexer pass to fill it. */
async function buy(client: ApiClient, address: string, amountUsd: string, chain: ChainKey = "arc") {
  const quote = await client.quote({ chain, address, side: "buy", amountUsd });
  const trade = await client.executeTrade({ quoteId: quote.id, idempotencyKey: `k-${Math.random()}`, confirmed: true });
  await settle();
  return { quote, trade: await client.trade(trade.id) };
}

async function sell(client: ApiClient, address: string, sellPct: number, chain: ChainKey = "arc") {
  const quote = await client.quote({ chain, address, side: "sell", sellPct });
  const trade = await client.executeTrade({ quoteId: quote.id, idempotencyKey: `k-${Math.random()}`, confirmed: true });
  await settle();
  return { quote, trade: await client.trade(trade.id) };
}

async function settle() {
  await redis().eval(
    "for _,k in ipairs(redis.call('keys','paper:fill:*')) do redis.call('set',k,'0') end return 1",
    0,
  );
  await pollActiveTrades();
}

beforeAll(async () => {
  // Provider and RPC calls fail fast, which sends every quote to the paper engine so results are exact.
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost")) return realFetch(input, init);
    throw new Error(`blocked network call in test: ${url}`);
  });
  await runMigrations();
  app = await buildApp();
  await app.ready();
  closeWs = await attachWebsocket(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
});

const realFetch = globalThis.fetch;

beforeEach(async () => {
  await db().execute(sql`truncate users, tokens, provider_events, audit_log restart identity cascade`);
  await redis().flushdb();
  await setPrice("arc", TOKEN_A, "2", "1000000", "AAA");
  await setPrice("arc", TOKEN_B, "10", "1000000", "BBB");
  await setPrice("arc", THIN, "1", "1000", "THIN");
  await setPrice("arc", FLAGGED, "1", "1000000", "BAD");
  await setPrice("solana", SOL_TOKEN, "1", "1000000", "SOLT");
});

afterAll(async () => {
  await closeWs();
  await app.close();
  await closeRedis();
  await closeDb();
  vi.unstubAllGlobals();
});

async function expectApiError(promise: Promise<unknown>, code: string) {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).code).toBe(code);
  return err as ApiError;
}

describe("orders", () => {
  const setPrice = async (address: string, price: string) => {
    const key = tokenKey("arc", address);
    await redis().set(KEYS.price(key), price, "EX", 3600);
    await redis().set(KEYS.snapshot(key), JSON.stringify(snapshot("arc", address, price, "5000000", "AAA")), "EX", 3600);
  };

  it("holds a limit buy until the price falls to it, then fills it", async () => {
    const { client } = await loginFunded("limitbuy");
    await setPrice(TOKEN_A, "1");
    const order = await client.createOrder({ chain: "arc", address: TOKEN_A, type: "limit_buy", triggerPriceUsd: "0.8", amountUsd: "50" });
    expect(order.status).toBe("open");
    await checkWatchedOrders();
    expect((await client.orders({ status: "open" })).items).toHaveLength(1);

    await setPrice(TOKEN_A, "0.75");
    await checkWatchedOrders();
    await settle();
    expect((await client.orders({ status: "open" })).items).toHaveLength(0);
    const [done] = (await client.orders({ status: "all" })).items;
    expect(done?.status).toBe("filled");
    expect((await client.myPosition("arc", TOKEN_A)).position).not.toBeNull();
  });

  it("won't fill a background buy at a high impact, since nobody's there to accept it", async () => {
    const { client } = await loginFunded("nightbuy");
    await setPrice(THIN, "1");
    const order = await client.createOrder({ chain: "arc", address: THIN, type: "limit_buy", triggerPriceUsd: "0.8", amountUsd: "100" });
    expect(order.status).toBe("open");
    const key = tokenKey("arc", THIN);
    await redis().set(KEYS.price(key), "0.75", "EX", 3600);
    await redis().set(KEYS.snapshot(key), JSON.stringify(snapshot("arc", THIN, "0.75", "1000", "THIN")), "EX", 3600);
    await checkWatchedOrders();
    const [done] = (await client.orders({ status: "all" })).items;
    expect(done?.status).toBe("failed");
    expect(done?.error).toMatch(/pool's liquidity/);
    expect((await client.myPosition("arc", THIN)).position).toBeNull();
  });

  it("fires a stop-loss when the price drops, and closes the position", async () => {
    const { client } = await loginFunded("stoploss");
    await setPrice(TOKEN_A, "1");
    await buy(client, TOKEN_A, "100");
    await client.createOrder({ chain: "arc", address: TOKEN_A, type: "stop_loss", triggerPriceUsd: "0.7", sellPct: 100 });
    await setPrice(TOKEN_A, "0.9");
    await checkWatchedOrders();
    expect((await client.myPosition("arc", TOKEN_A)).position).not.toBeNull();
    await setPrice(TOKEN_A, "0.65");
    await checkWatchedOrders();
    await settle();
    expect((await client.myPosition("arc", TOKEN_A)).position).toBeNull();
    expect((await client.orders({ status: "all" })).items[0]?.status).toBe("filled");
  });

  it("fires once only, however often it's checked", async () => {
    const { client } = await loginFunded("fireonce");
    await setPrice(TOKEN_A, "1");
    await client.createOrder({ chain: "arc", address: TOKEN_A, type: "stop_buy", triggerPriceUsd: "1.2", amountUsd: "10" });
    await setPrice(TOKEN_A, "1.3");
    await Promise.all([checkWatchedOrders(), checkWatchedOrders()]);
    await settle();
    const me = await client.me();
    const trades = await db().select().from(schema.trades).where(eq(schema.trades.userId, me.id));
    expect(trades).toHaveLength(1);
  });

  it("refuses a trigger on the wrong side of the market", async () => {
    const { client } = await loginFunded("badtrigger");
    await setPrice(TOKEN_A, "1");
    await expectApiError(client.createOrder({ chain: "arc", address: TOKEN_A, type: "limit_buy", triggerPriceUsd: "1.5", amountUsd: "10" }), "bad_trigger");
  });

  it("won't take a sell order on a token you don't hold, or a buy you can't afford", async () => {
    const { client } = await loginFunded("nohold");
    await setPrice(TOKEN_A, "1");
    await expectApiError(client.createOrder({ chain: "arc", address: TOKEN_A, type: "take_profit", triggerPriceUsd: "2", sellPct: 100 }), "no_position");
    await expectApiError(client.createOrder({ chain: "arc", address: TOKEN_A, type: "limit_buy", triggerPriceUsd: "0.5", amountUsd: "99999" }), "insufficient_balance");
  });

  it("stops watching a cancelled order", async () => {
    const { client } = await loginFunded("cancels");
    await setPrice(TOKEN_A, "1");
    const order = await client.createOrder({ chain: "arc", address: TOKEN_A, type: "limit_buy", triggerPriceUsd: "0.8", amountUsd: "10" });
    expect((await client.cancelOrder(order.id)).status).toBe("cancelled");
    await setPrice(TOKEN_A, "0.5");
    await checkWatchedOrders();
    await settle();
    expect((await client.myPosition("arc", TOKEN_A)).position).toBeNull();
    await expectApiError(client.cancelOrder(order.id), "not_open");
  });

  it("keeps each person's orders private", async () => {
    const a = await loginFunded("ordera");
    const b = await loginFunded("orderb");
    await setPrice(TOKEN_A, "1");
    const order = await a.client.createOrder({ chain: "arc", address: TOKEN_A, type: "limit_buy", triggerPriceUsd: "0.8", amountUsd: "10" });
    expect((await b.client.orders({ status: "all" })).items).toHaveLength(0);
    await expect(b.client.cancelOrder(order.id)).rejects.toBeInstanceOf(ApiError);
  });
});

describe("closing a position", () => {
  it("closes its thesis on the sale, and counts toward accuracy", async () => {
    const { client } = await loginFunded("closer");
    await buy(client, TOKEN_A, "100");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Closing this one out soon." });
    expect(thesis.outcome).toBe("pending");
    await sell(client, TOKEN_A, 100);
    const after = await client.thesis(thesis.id);
    expect(after.outcome).not.toBe("pending");
    const me = await client.me();
    const profile = await client.profile(me.username);
    expect(profile.stats.resolved).toBe(1);
  });

  it("publishes a result card for a closed position, with what was paid and received", async () => {
    const { client } = await loginFunded("carded");
    await setPrice("arc", TOKEN_A, "2");
    const bought = await buy(client, TOKEN_A, "100");
    await setPrice("arc", TOKEN_A, "3");
    const { trade } = await sell(client, TOKEN_A, 100);

    const open = await fetch(`${baseUrl}/v1/trades/${trade.id}/card`);
    expect(open.status).toBe(200);
    const card = (await open.json()) as TradeCardView;
    expect(card.username).toBe("carded");
    expect(card.symbol).toBe("TKN");
    expect(card.returnPct).toBeGreaterThan(0);
    const exit = Number(trade.usdOut) / Number(trade.qty);
    expect(Number(card.exitPriceUsd)).toBeCloseTo(exit, 6);
    expect((Number(card.exitPriceUsd) / Number(card.entryPriceUsd) - 1) * 100).toBeCloseTo(card.returnPct, 6);

    // A buy, or a sale that left the position open, has no card.
    expect((await fetch(`${baseUrl}/v1/trades/${bought.trade.id}/card`)).status).toBe(404);
    await buy(client, TOKEN_A, "100");
    const part = await sell(client, TOKEN_A, 25);
    expect((await fetch(`${baseUrl}/v1/trades/${part.trade.id}/card`)).status).toBe(404);
  });

  it("keeps the thesis open after a partial sale", async () => {
    const { client } = await loginFunded("partial");
    await buy(client, TOKEN_A, "100");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Only trimming this one a bit." });
    await sell(client, TOKEN_A, 25);
    expect((await client.thesis(thesis.id)).outcome).toBe("pending");
  });

  it("marks only the sale that closes a position", async () => {
    const { client } = await loginFunded("closeflag");
    await buy(client, TOKEN_A, "100");
    const partial = await sell(client, TOKEN_A, 25);
    expect(partial.trade.closedPosition).toBe(false);
    const rest = await sell(client, TOKEN_A, 100);
    expect(rest.trade.closedPosition).toBe(true);
  });

  it("reports what a sale made on the trade itself", async () => {
    const { client } = await loginFunded("pnlcard");
    await buy(client, TOKEN_A, "100");
    const { trade } = await sell(client, TOKEN_A, 100);
    expect(trade.pnlUsd).not.toBeNull();
    const list = await client.notifications();
    expect(list.items.some((n) => n.tradeId === trade.id)).toBe(true);
  });
});

describe("the trade indexer", () => {
  it("leaves a live trade alone while it's being submitted, and closes it only if it stalls", async () => {
    const { client } = await loginFunded("midflight");
    const me = await client.me();
    const [trade] = await db()
      .insert(schema.trades)
      .values({
        userId: me.id,
        side: "buy",
        tokenChain: "arc",
        tokenAddr: TOKEN_A,
        usdIn: "5",
        provider: "flash",
        srcChain: "arc",
        status: "pending",
        isPaper: false,
        idempotencyKey: "midflight-1",
        execState: { quote: { provider: "flash" }, request: {} },
        updatedAt: new Date(Date.now() - 10_000),
      })
      .returning();
    const status = async () => (await db().query.trades.findFirst({ where: eq(schema.trades.id, trade!.id) }))!;

    await pollActiveTrades();
    expect((await status()).status).toBe("pending");

    await db().update(schema.trades).set({ updatedAt: new Date(Date.now() - 3 * 60_000) }).where(eq(schema.trades.id, trade!.id));
    await pollActiveTrades();
    expect((await status()).status).toBe("failed");
    expect((await status()).error).toBe("This trade couldn't be submitted.");
  });
});

describe("onboarding", () => {
  it("counts one-tap as on before the Flash approval, which a trade can send later", async () => {
    const { client } = await loginFunded("noapproval");
    expect((await client.me()).onboarding).toBe("enable_one_tap");
    await client.grantSigner({});
    const me = await client.me();
    expect(me.signer.active).toBe(true);
    expect(me.signer.flashApproved).toBe(false);
    expect(me.onboarding).toBe("done");
  });

  it("walks profile, deposit, one-tap, then done", async () => {
    const { token } = await new ApiClient({ baseUrl }).devLogin("newbie");
    const client = new ApiClient({ baseUrl, getToken: () => token });
    let me = await client.syncMe();
    expect(me.onboarding).toBe("profile");
    expect(me.wallets.map((w) => w.chainType).sort()).toEqual(["evm", "solana"]);

    me = await client.updateMe({ username: "newbie" });
    expect(me.onboarding).toBe("deposit");

    await client.paperDeposit();
    me = await client.me();
    expect(me.onboarding).toBe("enable_one_tap");
    expect(me.paperBalanceUsd).toBe("1000");

    await enableOneTap(client);
    me = await client.me();
    expect(me.onboarding).toBe("done");
    expect(me.signer.active).toBe(true);
    expect(me.signer.flashApproved).toBe(true);
  });

  it("rejects a taken username, regardless of case", async () => {
    await login("satoshi");
    const { token } = await new ApiClient({ baseUrl }).devLogin("other");
    const client = new ApiClient({ baseUrl, getToken: () => token });
    await client.syncMe();
    await expectApiError(client.updateMe({ username: "SATOSHI" }), "username_taken");
  });

  it("requires auth on private routes", async () => {
    await expectApiError(new ApiClient({ baseUrl }).me(), "unauthorized");
    await expectApiError(new ApiClient({ baseUrl, getToken: () => "garbage" }).portfolio(), "unauthorized");
  });
});

describe("buying", () => {
  it("won't quote past the balance", async () => {
    const { client } = await login("broke");
    await expectApiError(client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" }), "insufficient_balance");
  });

  it("has no minimum of its own, only what USDC can represent", async () => {
    const { client } = await loginFunded("tiny");
    const quote = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "0.50" });
    expect(quote.amountInUsd).toBe("0.5");
    const trimmed = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "1.23456789" });
    expect(trimmed.amountInUsd).toBe("1.234567");
    await expectApiError(client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "0.0000001" }), "amount_too_small");
  });

  it("sells any percent of a position", async () => {
    const { client } = await loginFunded("anypercent");
    await buy(client, TOKEN_A, "100");
    const { position } = await client.myPosition("arc", TOKEN_A);
    const quote = await client.quote({ chain: "arc", address: TOKEN_A, side: "sell", sellPct: 12.5 });
    expect(Number(quote.qtyIn)).toBeCloseTo(Number(position!.qty) * 0.125, 6);
    await expect(client.quote({ chain: "arc", address: TOKEN_A, side: "sell", sellPct: 0 })).rejects.toBeInstanceOf(ApiError);
    await expect(client.quote({ chain: "arc", address: TOKEN_A, side: "sell", sellPct: 101 })).rejects.toBeInstanceOf(ApiError);
  });

  it("needs a visible confirm without one-tap, and fills after it", async () => {
    const { client } = await loginFunded("alice");
    const quote = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "100" });
    expect(quote.oneTap).toBe(false);
    await expectApiError(client.executeTrade({ quoteId: quote.id, idempotencyKey: "alice-key-1" }), "needs_confirm");

    const again = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "100" });
    const trade = await client.executeTrade({ quoteId: again.id, idempotencyKey: "alice-key-2", confirmed: true });
    expect(trade.status).toBe("pending");
    expect(trade.isPaper).toBe(true);

    await settle();
    const filled = await client.trade(trade.id);
    expect(filled.status).toBe("filled");
    expect(Number(filled.qty)).toBeGreaterThan(0);

    const portfolio = await client.portfolio();
    expect(portfolio.open).toHaveLength(1);
    expect(portfolio.open[0]!.token.symbol).toBe("AAA");
    expect(portfolio.open[0]!.costBasisUsd).toBe("100");
    expect(portfolio.cash.usdc).toBe("900");
  });

  it("executes on one tap with a live grant", async () => {
    const { client } = await loginFunded("bob");
    await enableOneTap(client);
    const quote = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "50" });
    expect(quote.oneTap).toBe(true);
    const trade = await client.executeTrade({ quoteId: quote.id, idempotencyKey: "bob-key-1" });
    expect(trade.status).toBe("pending");
  });

  it("falls back to a visible confirm above the per-trade cap", async () => {
    const { client } = await loginFunded("capped");
    await enableOneTap(client, { perTradeCapUsd: "40", dailyCapUsd: "1000" });
    const quote = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "50" });
    expect(quote.oneTap).toBe(false);
    expect(quote.confirmReasons[0]!.message).toMatch(/per-trade/);
  });

  it("falls back to a visible confirm past the daily cap", async () => {
    const { client } = await loginFunded("daily");
    await enableOneTap(client, { perTradeCapUsd: "100", dailyCapUsd: "120" });
    await buy(client, TOKEN_A, "100");
    const quote = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "30" });
    expect(quote.oneTap).toBe(false);
    expect(quote.confirmReasons[0]!.message).toMatch(/daily/);
  });

  it("stops one-tap after revoking and after expiry", async () => {
    const { client } = await loginFunded("revoker");
    await enableOneTap(client);
    await client.revokeSigner();
    let q = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" });
    expect(q.oneTap).toBe(false);

    await client.grantSigner({});
    q = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" });
    expect(q.oneTap).toBe(true);

    await db().update(schema.signerGrants).set({ expiresAt: new Date(Date.now() - 1000) });
    q = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" });
    expect(q.oneTap).toBe(false);
  });

  it("never places two orders for one tap", async () => {
    const { client } = await loginFunded("doubletap");
    await enableOneTap(client);
    const quote = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" });
    const first = await client.executeTrade({ quoteId: quote.id, idempotencyKey: "same-key-1" });
    const second = await client.executeTrade({ quoteId: quote.id, idempotencyKey: "same-key-1" });
    expect(second.id).toBe(first.id);
    await expectApiError(client.executeTrade({ quoteId: quote.id, idempotencyKey: "other-key-1" }), "quote_used");
    await settle();
    expect((await client.portfolio()).cash.usdc).toBe("990");
  });

  it("won't let one user spend another's quote", async () => {
    const a = await loginFunded("quoteowner");
    const b = await loginFunded("quotethief");
    const quote = await a.client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" });
    await expectApiError(b.client.executeTrade({ quoteId: quote.id, idempotencyKey: "thief-key", confirmed: true }), "forbidden");
  });

  it("won't fill twice if the indexer sees a trade again", async () => {
    const { client } = await loginFunded("idem");
    const { trade } = await buy(client, TOKEN_A, "10");
    const { applyStatus } = await import("@firstlight/server");
    await applyStatus(trade.id, { status: "filled", qty: "999", usdIn: "10" });
    const portfolio = await client.portfolio();
    expect(Number(portfolio.open[0]!.qty)).toBeLessThan(10);
    expect(portfolio.cash.usdc).toBe("990");
  });

  it("re-quotes an expired price once, and proceeds if it still holds", async () => {
    const { client } = await loginFunded("expired");
    const quote = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" });
    const key = KEYS.quote(quote.id);
    const record = JSON.parse((await redis().get(key))!);
    record.expiresAt = Date.now() - 1000;
    await redis().set(key, JSON.stringify(record), "EX", 60);
    const trade = await client.executeTrade({ quoteId: quote.id, idempotencyKey: "expired-key-1", confirmed: true });
    expect(trade.status).toBe("pending");
  });

  it("asks the user when the price moved past tolerance on re-quote", async () => {
    const { client } = await loginFunded("moved");
    const quote = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" });
    const key = KEYS.quote(quote.id);
    const record = JSON.parse((await redis().get(key))!);
    record.expiresAt = Date.now() - 1000;
    record.winner.netOutputUsd = "11";
    await redis().set(key, JSON.stringify(record), "EX", 60);
    await expectApiError(client.executeTrade({ quoteId: quote.id, idempotencyKey: "moved-key-1", confirmed: true }), "price_moved");
  });

  it("returns 410 on a quote that's gone", async () => {
    const { client } = await loginFunded("gone");
    const err = await expectApiError(client.executeTrade({ quoteId: "00000000-missing", idempotencyKey: "gone-key-1" }), "quote_expired");
    expect(err.status).toBe(410);
  });

  it("buys Solana tokens into the Solana wallet", async () => {
    const { client } = await loginFunded("solbuyer");
    const { trade } = await buy(client, SOL_TOKEN, "20", "solana");
    expect(trade.status).toBe("filled");
    expect(trade.srcChain).toBe("base");
    expect((await client.portfolio()).open[0]!.token.chain).toBe("solana");
  });
});

describe("guardrails", () => {
  async function enabledWhale() {
    const session = await loginFunded("whale");
    await enableOneTap(session.client);
    return session;
  }

  it("asks before a buy that's big for its pool, and goes ahead on a yes", async () => {
    const { client } = await enabledWhale();
    const quote = await client.quote({ chain: "arc", address: THIN, side: "buy", amountUsd: "100" });
    expect(quote.blocked).toEqual([]);
    expect(quote.oneTap).toBe(false);
    expect(quote.confirmReasons.map((b) => b.code)).toContain("size_over_pool_share");
    await expectApiError(client.executeTrade({ quoteId: quote.id, idempotencyKey: "whale-key" }), "needs_confirm");

    const fresh = await client.quote({ chain: "arc", address: THIN, side: "buy", amountUsd: "100" });
    const trade = await client.executeTrade({ quoteId: fresh.id, idempotencyKey: "whale-key-2", confirmed: true });
    expect(trade.status).toBe("pending");
  });

  it("blocks buying a flagged token, but always lets a holder out", async () => {
    const { client } = await loginFunded("trapped");
    const blockedQuote = await client.quote({ chain: "arc", address: FLAGGED, side: "buy", amountUsd: "10" });
    expect(blockedQuote.blocked[0]!.code).toBe("risk_flagged");

    // The holder bought before the flag appeared.
    await setPrice("arc", TOKEN_A, "2");
    await buy(client, TOKEN_A, "10");
    const key = tokenKey("arc", TOKEN_A);
    await redis().set(
      KEYS.tokenInfo(key),
      JSON.stringify({ gecko: null, flash: { riskFlagged: true, decimals: 18, holders: 1, imageUrl: null, tradable: true } }),
      "EX",
      60,
    );
    const sellQuote = await client.quote({ chain: "arc", address: TOKEN_A, side: "sell", sellPct: 100 });
    expect(sellQuote.blocked).toEqual([]);
    expect(sellQuote.confirmReasons.map((c) => c.code)).toContain("risk_flagged");
    const trade = await client.executeTrade({ quoteId: sellQuote.id, idempotencyKey: "trapped-exit", confirmed: true });
    expect(trade.status).toBe("pending");
  });
});

describe("PnL", () => {
  it("tracks realized, unrealized, closes and win rate", async () => {
    const { client } = await loginFunded("trader");
    await buy(client, TOKEN_A, "100");
    let p = await client.portfolio();
    const bought = Number(p.open[0]!.qty);
    expect(p.totals.realizedUsd).toBe("0");

    await setPrice("arc", TOKEN_A, "4");
    p = await client.portfolio();
    expect(Number(p.totals.unrealizedUsd)).toBeCloseTo(bought * 4 - 100, 6);
    expect(Number(p.open[0]!.returnPct)).toBeCloseTo(((bought * 4 - 100) / 100) * 100, 4);

    await sell(client, TOKEN_A, 50);
    p = await client.portfolio();
    expect(Number(p.open[0]!.qty)).toBeCloseTo(bought / 2, 6);
    expect(Number(p.open[0]!.costBasisUsd)).toBeCloseTo(50, 6);
    expect(Number(p.totals.realizedUsd)).toBeGreaterThan(0);

    await sell(client, TOKEN_A, 100);
    p = await client.portfolio();
    expect(p.open).toHaveLength(0);
    expect(p.closed).toHaveLength(1);
    expect(p.winRate).toBe(100);
    expect(Number(p.totals.allTimeUsd)).toBeCloseTo(Number(p.totals.realizedUsd), 8);

    // USDC came back, so cash reflects the win.
    expect(Number(p.cash.usdc)).toBeGreaterThan(1000);
  });

  it("opens a fresh position after a full close", async () => {
    const { client } = await loginFunded("reopen");
    await buy(client, TOKEN_A, "10");
    await sell(client, TOKEN_A, 100);
    await buy(client, TOKEN_A, "10");
    const p = await client.portfolio();
    expect(p.open).toHaveLength(1);
    expect(p.closed).toHaveLength(1);
  });

  it("won't sell what isn't held", async () => {
    const { client } = await loginFunded("nothing");
    await expectApiError(client.quote({ chain: "arc", address: TOKEN_A, side: "sell", sellPct: 100 }), "no_position");
  });

  it("logs failed trades without touching the position", async () => {
    const { client } = await loginFunded("failer");
    const { applyStatus } = await import("@firstlight/server");
    const quote = await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" });
    const trade = await client.executeTrade({ quoteId: quote.id, idempotencyKey: "failer-key-1", confirmed: true });
    await applyStatus(trade.id, { status: "failed", error: "nope" });
    const p = await client.portfolio();
    expect(p.open).toHaveLength(0);
    expect(p.cash.usdc).toBe("1000");
    expect((await client.trade(trade.id)).error).toBe("nope");
  });

  it("writes an audit trail", async () => {
    const { client } = await loginFunded("audited");
    await enableOneTap(client);
    await buy(client, TOKEN_A, "10");
    const actions = (await db().select({ action: schema.auditLog.action }).from(schema.auditLog)).map((a) => a.action);
    expect(actions).toContain("signer_granted");
    expect(actions).toContain("trade_created");
  });
});

describe("theses", () => {
  it("verifies a holder and pins post price and position", async () => {
    const { client } = await loginFunded("holder");
    await buy(client, TOKEN_A, "200");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Volume is real here." });
    expect(thesis.verified).toBe(true);
    expect(thesis.priceAtPost).toBe("2");
    expect(Number(thesis.positionUsdAtPost)).toBeGreaterThan(150);
    expect(Number(thesis.authorAvgEntry)).toBeGreaterThan(0);
    expect(thesis.outcome).toBe("pending");
  });

  it("shows a non-holder's thesis in the feed, without the verified badge", async () => {
    const { client } = await login("tourist");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Looks fun." });
    expect(thesis.verified).toBe(false);
    const anon = new ApiClient({ baseUrl });
    // Every published thesis appears in the feed now; being a non-holder only costs the verified badge.
    const feed = await anon.theses({ tab: "recent" });
    expect(feed.items).toHaveLength(1);
    expect(feed.items[0]!.verified).toBe(false);
    expect((await anon.theses({ username: "tourist" })).items).toHaveLength(1);
  });

  it("filters by verified position size", async () => {
    const small = await loginFunded("smallfish");
    const big = await loginFunded("bigfish");
    await buy(small.client, TOKEN_A, "60");
    await buy(big.client, TOKEN_A, "600");
    await small.client.createThesis({ chain: "arc", address: TOKEN_A, body: "small" });
    await big.client.createThesis({ chain: "arc", address: TOKEN_A, body: "big" });
    const anon = new ApiClient({ baseUrl });
    const params = { chain: "arc" as const, address: TOKEN_A };
    expect((await anon.theses({ ...params, minPosition: 50 })).items).toHaveLength(2);
    expect((await anon.theses({ ...params, minPosition: 500 })).items.map((t) => t.body)).toEqual(["big"]);
    expect((await anon.theses({ ...params, minPosition: 1000 })).items).toHaveLength(0);
  });

  it("starts unanchored, and paper theses never reach the chain", async () => {
    const { client } = await loginFunded("anchorless");
    await buy(client, TOKEN_A, "100");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "No anchor in paper mode." });
    expect(thesis.anchor).toBeNull();
    const { anchorPendingTheses } = await import("@firstlight/server");
    expect(await anchorPendingTheses()).toBe(0);
    const proof = await new ApiClient({ baseUrl }).thesisProof(thesis.id);
    expect(proof).toMatchObject({ chainId: 5042, payload: null, hash: null, txHash: null });
  });

  it("keeps showing the last price when market data is limited, but never trades or posts on it", async () => {
    const token = "0x9999999999999999999999999999999999999999";
    const key = tokenKey("arc", token);
    await redis().set(KEYS.snapshotStale(key), JSON.stringify(snapshot("arc", token, "2", "500000", "OLD")), "EX", 600);
    await redis().set("dex:cooldown", "1", "EX", 30);
    const { client } = await loginFunded("stalecheck");

    const shown = await new ApiClient({ baseUrl }).token("arc", token);
    expect(shown.priceUsd).toBe("2");
    await expect(client.quote({ chain: "arc", address: token, side: "buy", amountUsd: "10" })).rejects.toMatchObject({ status: 503, code: "market_data_busy" });
    await expect(client.createThesis({ chain: "arc", address: token, body: "This should not lock an old price." })).rejects.toMatchObject({ status: 503, code: "market_data_busy" });
  });

  it("stops the price feed early, so people can still load a token", async () => {
    await redis().set(`dex:window:${Math.floor(Date.now() / 60_000)}`, String(DEX_BACKGROUND_PER_MINUTE));
    await expect(fetchTokens("arc", [TOKEN_A], "background")).rejects.toBeInstanceOf(DexBusyError);
    // Past the budget, this reaches the network, which the test harness blocks.
    await expect(fetchTokens("arc", [TOKEN_A])).rejects.toThrow(/blocked network call/);
  });

  it("rejects drainer lures and unknown links", async () => {
    const { client } = await login("spammer");
    await expectApiError(client.createThesis({ chain: "arc", address: TOKEN_A, body: "claim your airdrop now" }), "drainer_language");
    await expectApiError(client.createThesis({ chain: "arc", address: TOKEN_A, body: "go to https://evil.xyz" }), "blocked_link");
  });

  it("throttles new accounts", async () => {
    const { client } = await login("newacct");
    for (let i = 0; i < 5; i++) await client.createThesis({ chain: "arc", address: TOKEN_A, body: `take ${i}` });
    const err = await expectApiError(client.createThesis({ chain: "arc", address: TOKEN_A, body: "take 6" }), "new_account_throttled");
    expect(err.status).toBe(429);
  });

  it("has no edit, and deleting is author-only", async () => {
    const a = await login("author");
    const b = await login("notauthor");
    const thesis = await a.client.createThesis({ chain: "arc", address: TOKEN_A, body: "mine" });
    await expectApiError(b.client.deleteThesis(thesis.id), "forbidden");
    await a.client.deleteThesis(thesis.id);
    await expectApiError(new ApiClient({ baseUrl }).thesis(thesis.id), "not_found");
  });

  it("counts likes once and replies, and notifies the author", async () => {
    const a = await login("poster");
    const b = await login("fan");
    const thesis = await a.client.createThesis({ chain: "arc", address: TOKEN_A, body: "hello" });
    await b.client.likeThesis(thesis.id);
    await b.client.likeThesis(thesis.id);
    const reply = await b.client.reply(thesis.id, "agreed");
    let view = await b.client.thesis(thesis.id);
    expect(view.likeCount).toBe(1);
    expect(view.likedByMe).toBe(true);
    expect(view.replyCount).toBe(1);
    expect((await b.client.replies(thesis.id)).items[0]!.body).toBe("agreed");

    const inbox = await a.client.notifications();
    expect(inbox.unread).toBe(2);
    expect(inbox.items.map((n) => n.type).sort()).toEqual(["thesis_liked", "thesis_replied"]);
    await a.client.markNotificationsRead();
    expect((await a.client.notifications()).unread).toBe(0);

    await b.client.unlikeThesis(thesis.id);
    await b.client.deleteReply(thesis.id, reply.id);
    view = await b.client.thesis(thesis.id);
    expect(view.likeCount).toBe(0);
    expect(view.replyCount).toBe(0);
  });

  it("sorts most liked and pages through the feed", async () => {
    const a = await loginFunded("pager");
    const fan = await login("pagerfan");
    await buy(a.client, TOKEN_A, "100");
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await a.client.createThesis({ chain: "arc", address: TOKEN_A, body: `t${i}` })).id);
    await fan.client.likeThesis(ids[1]!);
    const anon = new ApiClient({ baseUrl });
    expect((await anon.theses({ sort: "liked", limit: 2 })).items[0]!.id).toBe(ids[1]);

    const first = await anon.theses({ tab: "recent", limit: 2 });
    expect(first.items).toHaveLength(2);
    const second = await anon.theses({ tab: "recent", limit: 2, cursor: first.nextCursor! });
    const third = await anon.theses({ tab: "recent", limit: 2, cursor: second.nextCursor! });
    const all = [...first.items, ...second.items, ...third.items].map((t) => t.id);
    expect(new Set(all).size).toBe(5);
    expect(third.nextCursor).toBeNull();
  });

  it("shows a following feed and alerts followers", async () => {
    const leader = await loginFunded("leader");
    const follower = await login("follower");
    await follower.client.follow("leader");
    await buy(leader.client, TOKEN_A, "100");
    await leader.client.createThesis({ chain: "arc", address: TOKEN_A, body: "follow this" });
    await vi.waitFor(async () => {
      const inbox = await follower.client.notifications();
      expect(inbox.items.map((n) => n.type)).toContain("thesis_posted");
    });
    expect((await follower.client.theses({ tab: "following" })).items).toHaveLength(1);
    expect((await new ApiClient({ baseUrl }).theses({ tab: "following" })).items).toHaveLength(0);
  });

  it("tells followers what someone bought, at what market cap, and links to the token", async () => {
    const leader = await loginFunded("buyleader");
    const follower = await login("buyfollower");
    const stranger = await login("buystranger");
    await follower.client.follow("buyleader");
    await buy(leader.client, TOKEN_A, "100");
    expect(await sendBuyAlerts()).toBe(1);
    const inbox = await follower.client.notifications();
    const alert = inbox.items.find((n) => n.type === "followed_buy");
    expect(alert?.message).toBe("buyleader bought AAA at $1.00M market cap");
    expect(alert?.token?.address).toBe(TOKEN_A);
    expect(alert?.actor?.username).toBe("buyleader");
    // It belongs to the buyer's trade, so a follower must not be sent to open it.
    expect(alert?.tradeId).toBeNull();
    expect((await stranger.client.notifications()).items.map((n) => n.type)).not.toContain("followed_buy");

    // Selling isn't announced, the buyer isn't told about their own buy, and nothing goes out twice.
    await sell(leader.client, TOKEN_A, 100);
    expect(await sendBuyAlerts()).toBe(0);
    expect((await leader.client.notifications()).items.map((n) => n.type)).not.toContain("followed_buy");
    expect((await follower.client.notifications()).items.filter((n) => n.type === "followed_buy")).toHaveLength(1);
  });

  it("announces a buy whichever process recorded it, and never one from long ago", async () => {
    const leader = await loginFunded("swept");
    const follower = await login("sweptfollower");
    await follower.client.follow("swept");
    const { trade } = await buy(leader.client, TOKEN_A, "100");

    // Too old to be news: it's skipped, not sent late.
    await db().update(schema.trades).set({ filledAt: new Date(Date.now() - 2 * 3_600_000) }).where(eq(schema.trades.id, trade.id));
    expect(await sendBuyAlerts()).toBe(0);

    await db().update(schema.trades).set({ filledAt: new Date() }).where(eq(schema.trades.id, trade.id));
    const results = await Promise.all([sendBuyAlerts(), sendBuyAlerts()]);
    expect(results[0]! + results[1]!).toBe(1);
    expect((await follower.client.notifications()).items.filter((n) => n.type === "followed_buy")).toHaveLength(1);
  });

  it("hides blocked users both ways and breaks the follow", async () => {
    const a = await loginFunded("blocker");
    const b = await loginFunded("blockee");
    await a.client.follow("blockee");
    await b.client.follow("blocker");
    await buy(b.client, TOKEN_A, "100");
    const thesis = await b.client.createThesis({ chain: "arc", address: TOKEN_A, body: "you can't see me" });
    await a.client.block("blockee");

    expect((await a.client.theses({ tab: "recent" })).items).toHaveLength(0);
    expect((await a.client.profile("blockee")).isBlocked).toBe(true);
    expect((await a.client.profile("blockee")).isFollowing).toBe(false);
    await expectApiError(b.client.follow("blocker"), "blocked");
    const owned = await a.client.createThesis({ chain: "arc", address: TOKEN_A, body: "mine" });
    await expectApiError(b.client.reply(owned.id, "hi"), "forbidden");
    expect((await a.client.blocks()).items[0]!.username).toBe("blockee");

    await a.client.unblock("blockee");
    expect((await a.client.theses({ tab: "recent" })).items.map((t) => t.id)).toContain(thesis.id);
  });

  it("auto-hides after 5 distinct reports", async () => {
    const author = await login("reported");
    const thesis = await author.client.createThesis({ chain: "arc", address: TOKEN_A, body: "sketchy" });
    for (let i = 0; i < 5; i++) {
      const r = await login(`reporter${i}`);
      await r.client.report({ thesisId: thesis.id, reason: "scam" });
      // A repeat report from the same account must not count twice.
      await r.client.report({ thesisId: thesis.id, reason: "scam" });
      if (i < 4) expect((await new ApiClient({ baseUrl }).thesis(thesis.id)).id).toBe(thesis.id);
    }
    await expectApiError(new ApiClient({ baseUrl }).thesis(thesis.id), "not_found");
  });

  it("copy-buy caps the size and shows the author's entry", async () => {
    const author = await loginFunded("caller");
    await buy(author.client, TOKEN_A, "100");
    const thesis = await author.client.createThesis({ chain: "arc", address: TOKEN_A, body: "copy me" });
    const copier = await loginFunded("copier");
    const quote = await copier.client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "500", copyThesisId: thesis.id });
    expect(quote.amountInUsd).toBe("100");
    expect(quote.copy?.capUsd).toBe("100");
    expect(Number(quote.copy?.authorEntry)).toBeGreaterThan(0);
    await copier.client.executeTrade({ quoteId: quote.id, idempotencyKey: "copy-key-1", confirmed: true });
    await settle();
    await vi.waitFor(async () => {
      expect((await author.client.notifications()).items.map((n) => n.type)).toContain("copy_buy");
    });
  });
});

describe("terms", () => {
  it("won't trade until the current terms are accepted, and records when they were", async () => {
    const anon = new ApiClient({ baseUrl });
    const { token } = await anon.devLogin("newcomer");
    const client = new ApiClient({ baseUrl, getToken: () => token });
    await client.syncMe();
    expect((await client.me()).termsAccepted).toBe(false);
    await expectApiError(client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" }), "accept_terms");
    await expectApiError(client.acceptTerms("2020-01-01"), "terms_changed");
    expect((await client.acceptTerms(TERMS_VERSION)).termsAccepted).toBe(true);
    await client.paperDeposit();
    expect((await client.quote({ chain: "arc", address: TOKEN_A, side: "buy", amountUsd: "10" })).id).toBeTruthy();
    const [row] = await db().select().from(schema.auditLog).where(eq(schema.auditLog.action, "terms_accepted"));
    expect(row?.detail).toEqual({ version: TERMS_VERSION });
  });
});

describe("live position proof", () => {
  async function holdAndPost(handle: string) {
    const { client } = await loginFunded(handle);
    await setPrice("arc", TOKEN_A, "2");
    await buy(client, TOKEN_A, "100");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Holding this." });
    return { client, thesis };
  }

  it("starts as holding everything", async () => {
    const { thesis } = await holdAndPost("proofstart");
    expect(thesis.verified).toBe(true);
    expect(thesis.live).toMatchObject({ status: "holding", heldPct: 100, events: [] });
  });

  it("flips to trimmed when the author sells part, then exited when they sell the rest", async () => {
    const { client, thesis } = await holdAndPost("proofsell");
    await setPrice("arc", TOKEN_A, "3");
    await sell(client, TOKEN_A, 40);
    await syncFreshFills();
    const trimmed = await client.thesis(thesis.id);
    expect(trimmed.live.status).toBe("trimmed");
    expect(trimmed.live.heldPct).toBeCloseTo(60, 0);
    expect(trimmed.live.events.map((e) => e.action)).toEqual(["trim"]);
    expect(trimmed.outcome).toBe("pending");

    await sell(client, TOKEN_A, 100);
    await syncFreshFills();
    const exited = await client.thesis(thesis.id);
    expect(exited.live.status).toBe("exited");
    expect(exited.live.heldPct).toBe(0);
    expect(Number(exited.live.exitPriceUsd)).toBeGreaterThan(2);
    expect(exited.live.exitReturnPct).toBe(exited.returnPct);
    expect(exited.live.events.map((e) => e.action)).toEqual(["trim", "exit"]);
    expect(exited.outcome).toBe("right");
  });

  it("counts each fill once, however many times it runs", async () => {
    const { client, thesis } = await holdAndPost("proofonce");
    await sell(client, TOKEN_A, 25);
    await syncFreshFills();
    await syncFreshFills();
    await syncThesisPositions();
    await syncThesisPositions();
    const after = await client.thesis(thesis.id);
    expect(after.live.events).toHaveLength(1);
    expect(after.live.heldPct).toBeCloseTo(75, 0);
  });

  it("ignores what happened before the thesis was posted", async () => {
    const { client } = await loginFunded("proofbefore");
    await setPrice("arc", TOKEN_A, "2");
    await buy(client, TOKEN_A, "100");
    await sell(client, TOKEN_A, 50);
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Kept half." });
    await syncFreshFills();
    await syncThesisPositions();
    const after = await client.thesis(thesis.id);
    expect(after.live).toMatchObject({ status: "holding", heldPct: 100, events: [] });
  });

  it("alerts followers about a sale", async () => {
    const { client, thesis } = await holdAndPost("proofalert");
    const fan = await login("prooffan");
    await fan.client.follow("proofalert");
    await sell(client, TOKEN_A, 50);
    await syncFreshFills();
    const { items } = await fan.client.notifications();
    const alert = items.find((n) => n.type === "thesis_position");
    expect(alert?.message).toContain("proofalert sold 50%");
    expect(alert?.thesisId).toBe(thesis.id);
  });

  it("shows no live position for someone who didn't hold", async () => {
    const { client } = await login("proofnone");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Looks fun." });
    expect(thesis.live.status).toBe("none");
  });

  it("writes a change on Solana as a memo against the hash its thesis was anchored under", () => {
    const at = new Date("2026-11-07T00:00:00Z");
    const memo = positionMemo({ id: "11111111-1111-1111-1111-111111111111", action: "trim", heldBps: 6000, priceUsd: "0.012", occurredAt: at }, "a".repeat(64));
    expect(memo).toBe(`firstlight:position:v1:${"a".repeat(64)}:11111111-1111-1111-1111-111111111111:2:6000:0.012:${at.getTime() / 1000}`);
    // SPL Memo caps a memo well above this, and short memos keep the relayer's fees down.
    expect(Buffer.byteLength(memo)).toBeLessThan(200);
  });
});

describe("reputation score", () => {
  async function closeAt(client: ApiClient, buyAt: string, sellAt: string) {
    await setPrice("arc", TOKEN_A, buyAt);
    await buy(client, TOKEN_A, "100");
    await client.createThesis({ chain: "arc", address: TOKEN_A, body: `call at ${buyAt}` });
    await setPrice("arc", TOKEN_A, sellAt);
    await sell(client, TOKEN_A, 100);
  }

  it("updates as soon as a position closes, and shows it on the profile", async () => {
    const { client } = await loginFunded("scorer");
    expect((await client.profile("scorer")).reputation).toBeNull();
    await closeAt(client, "2", "3");
    const { reputation } = await client.profile("scorer");
    expect(reputation).toMatchObject({ closed: 1, wins: 1, provisional: true, attestTx: null });
    expect(reputation!.score).toBeGreaterThan(0);
    expect(reputation!.avgReturnPct).toBeGreaterThan(0);
  });

  it("counts a position once, however many theses were on it", async () => {
    const { client } = await loginFunded("onceonly");
    await setPrice("arc", TOKEN_A, "2");
    await buy(client, TOKEN_A, "100");
    await client.createThesis({ chain: "arc", address: TOKEN_A, body: "First." });
    await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Second." });
    await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Third." });
    await setPrice("arc", TOKEN_A, "3");
    await sell(client, TOKEN_A, 100);
    expect((await client.profile("onceonly")).reputation).toMatchObject({ closed: 1, wins: 1 });
  });

  it("still counts a thesis its author deleted, so a loss can't be tidied away", async () => {
    const { client } = await loginFunded("deleter");
    await setPrice("arc", TOKEN_A, "4");
    await buy(client, TOKEN_A, "100");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Oops." });
    await client.deleteThesis(thesis.id);
    await setPrice("arc", TOKEN_A, "1");
    await sell(client, TOKEN_A, 100);
    expect((await client.profile("deleter")).reputation).toMatchObject({ closed: 1, wins: 0 });
  });

  it("factors in how far the price dipped while held", async () => {
    const calm = await loginFunded("calmone");
    const wild = await loginFunded("wildone");
    await setPrice("arc", TOKEN_A, "2");
    await buy(calm.client, TOKEN_A, "100");
    await calm.client.createThesis({ chain: "arc", address: TOKEN_A, body: "Calm." });
    await buy(wild.client, TOKEN_A, "100");
    await wild.client.createThesis({ chain: "arc", address: TOKEN_A, body: "Wild." });
    await setPrice("arc", TOKEN_A, "2.1");
    await sell(calm.client, TOKEN_A, 100);
    await setPrice("arc", TOKEN_A, "1");
    await trackThesisLows();
    await setPrice("arc", TOKEN_A, "2.1");
    await sell(wild.client, TOKEN_A, 100);
    const a = (await calm.client.profile("calmone")).reputation!;
    const b = (await wild.client.profile("wildone")).reputation!;
    expect(a.avgDrawdownPct).toBe(0);
    expect(b.avgDrawdownPct).toBeCloseTo(50, 0);
    expect(a.score).toBeGreaterThan(b.score);
  });

  it("lets anyone read a score by wallet, with no account", async () => {
    const { client } = await loginFunded("walletscore");
    await closeAt(client, "2", "3");
    const me = (await client.me()).id;
    const solana = await db().query.wallets.findFirst({ where: and(eq(schema.wallets.userId, me), eq(schema.wallets.chainType, "solana")) });
    const evm = await db().query.wallets.findFirst({ where: and(eq(schema.wallets.userId, me), eq(schema.wallets.chainType, "evm")) });
    expect(solana).toBeTruthy();
    const res = await fetch(`${baseUrl}/v1/reputation/${solana!.address}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { username: string; closed: number; registry: string; wallet: string };
    expect(body.username).toBe("walletscore");
    expect(body.closed).toBe(1);
    // No relayer key in tests, so there's no on-chain publisher to name.
    expect(body.registry).toBe("");
    // An EVM address finds the same person in any letter case, and the answer names their Solana wallet.
    if (evm) {
      const byEvm = await fetch(`${baseUrl}/v1/reputation/${evm.address.toUpperCase().replace("0X", "0x")}`);
      expect(byEvm.status).toBe(200);
      expect(((await byEvm.json()) as { username: string }).username).toBe("walletscore");
    }
    // Solana addresses are case-sensitive: a changed letter is someone else.
    const flipped = solana!.address.replace(/[a-z]/, (c) => c.toUpperCase());
    if (flipped !== solana!.address) expect((await fetch(`${baseUrl}/v1/reputation/${flipped}`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/v1/reputation/0x${"9".repeat(40)}`)).status).toBe(404);
  });

  it("writes scores to Solana as a memo, in basis points", () => {
    const wallet = "AX262Th9tP2jjm6sUC74GQMvTRCkZe2iaKHwzAGMgAvo";
    const memo = reputationMemo(wallet, { score: 72, winRatePct: 60, avgReturnPct: -12.5, avgDrawdownPct: 8, avgHoldSeconds: 7200, feePct: 0.5, closed: 12 });
    expect(memo).toBe(`firstlight:reputation:v1:${wallet}:72:6000:-1250:800:7200:50:12`);
  });

  it("puts short records aside rather than ranking them", async () => {
    const { client } = await loginFunded("shortrecord");
    await closeAt(client, "2", "3");
    const board = await new ApiClient({ baseUrl }).leaderboard();
    expect(board.items.map((r) => r.user.username)).not.toContain("shortrecord");
    const row = board.provisional.find((r) => r.user.username === "shortrecord");
    expect(row?.provisional).toBe(true);
    expect(row?.score).toBeGreaterThan(0);
  });
});

describe("thesis outcomes and leaderboard", () => {
  /** One closed thesis: bought at the current price, posted, then sold out at this one. */
  async function closeOne(client: ApiClient, buyAt: string, sellAt: string) {
    await setPrice("arc", TOKEN_A, buyAt);
    await buy(client, TOKEN_A, "100");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: `call at ${buyAt}` });
    await setPrice("arc", TOKEN_A, sellAt);
    await sell(client, TOKEN_A, 100);
    return client.thesis(thesis.id);
  }

  it("ranks on realized profit, needing 5 closed theses", async () => {
    const good = await loginFunded("goodcaller");
    const few = await loginFunded("fewcalls");
    for (let i = 0; i < 5; i++) await closeOne(good.client, "2", "3");
    for (let i = 0; i < 2; i++) await closeOne(few.client, "2", "3");

    const list = await good.client.theses({ username: "goodcaller" });
    expect(list.items).toHaveLength(5);
    expect(list.items.every((t) => t.outcome === "right")).toBe(true);

    const board = await new ApiClient({ baseUrl }).leaderboard();
    expect(board.minResolved).toBe(5);
    expect(board.items.map((r) => r.user.username)).toEqual(["goodcaller"]);
    expect(board.items[0]!.accuracy).toBe(100);
    expect(Number(board.items[0]!.realizedPnlUsd)).toBeGreaterThan(0);

    const profile = await new ApiClient({ baseUrl }).profile("goodcaller");
    expect(profile.stats.accuracy).toBe(100);
    expect(profile.stats.right).toBe(5);
  });

  it("lists someone with no score yet as not scored, so new traders still show up", async () => {
    const good = await loginFunded("goodcaller");
    await closeOne(good.client, "2", "3");
    await loginFunded("brandnew");
    const board = await new ApiClient({ baseUrl }).leaderboard();
    const fresh = board.newcomers.map((n) => n.user.username);
    expect(fresh).toContain("brandnew");
    expect(fresh).not.toContain("goodcaller");
    expect(board.newcomers.find((n) => n.user.username === "brandnew")!.trades).toBe(0);
  });

  it("judges on the money made, not the price since posting", async () => {
    const { client } = await loginFunded("realcaller");
    await setPrice("arc", TOKEN_A, "2");
    await buy(client, TOKEN_A, "100");
    // Posted high: the price then falls from here, but the sale is still above what they paid.
    await setPrice("arc", TOKEN_A, "4");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Still going up." });
    await setPrice("arc", TOKEN_A, "3");
    const { trade } = await sell(client, TOKEN_A, 100);
    const after = await client.thesis(thesis.id);
    expect(after.outcome).toBe("right");
    const pnl = Number(trade.pnlUsd);
    expect(pnl).toBeGreaterThan(0);
    expect(after.returnPct).toBeCloseTo((pnl / (Number(trade.usdOut) - pnl)) * 100, 4);

    // What it was judged on stays fixed when the price moves later.
    await setPrice("arc", TOKEN_A, "1");
    expect((await client.thesis(thesis.id)).returnPct).toBe(after.returnPct);
  });

  it("marks a sale at a loss wrong, even if the price rose after posting", async () => {
    const { client } = await loginFunded("wrongcaller");
    await setPrice("arc", TOKEN_A, "4");
    await buy(client, TOKEN_A, "100");
    await setPrice("arc", TOKEN_A, "1");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Bottom is in." });
    await setPrice("arc", TOKEN_A, "2");
    await sell(client, TOKEN_A, 100);
    expect((await client.thesis(thesis.id)).outcome).toBe("wrong");
  });

  it("never closes a thesis on a timer while the position is open", async () => {
    const { client } = await loginFunded("holdforever");
    await buy(client, TOKEN_A, "100");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Holding this." });
    await db().update(schema.theses).set({ ts: new Date(Date.now() - 30 * 86_400_000) }).where(eq(schema.theses.id, thesis.id));
    await setPrice("arc", TOKEN_A, "5");
    await resolveClosedTheses();
    expect((await client.thesis(thesis.id)).outcome).toBe("pending");
    expect((await client.profile((await client.me()).username)).stats.resolved).toBe(0);
  });

  it("leaves a thesis open when the position left with no sale, since nothing was realized", async () => {
    const { client } = await loginFunded("movedout");
    await buy(client, TOKEN_A, "100");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Moving these elsewhere." });
    await db().update(schema.positions).set({ qty: "0", closedAt: new Date(Date.now() + 1000) }).where(eq(schema.positions.tokenAddr, TOKEN_A));
    await resolveClosedTheses();
    expect((await client.thesis(thesis.id)).outcome).toBe("pending");
  });

  it("doesn't count a thesis from someone who never held", async () => {
    const { client } = await login("tourist2");
    const thesis = await client.createThesis({ chain: "arc", address: TOKEN_A, body: "Looks fun." });
    await resolveClosedTheses();
    expect((await client.thesis(thesis.id)).outcome).toBe("pending");
  });

  it("scores a thesis on its own position, not a later one in the same token", async () => {
    const { client } = await loginFunded("twotimes");
    const loser = await closeOne(client, "4", "2");
    expect(loser.outcome).toBe("wrong");
    const winner = await closeOne(client, "2", "4");
    expect(winner.outcome).toBe("right");
    expect((await client.thesis(loser.id)).outcome).toBe("wrong");
  });
});

describe("the landing page's real posts", () => {
  const post = (id: string, handle: string, body: string, tokens: string[], minutesAgo: number, kind = "post") => ({
    id,
    source: "x" as const,
    authorHandle: handle,
    authorName: handle,
    authorAvatar: "https://pbs.twimg.com/a.jpg",
    kind,
    body,
    url: `https://x.com/${handle}/status/${id}`,
    tokens,
    postedAt: new Date(Date.now() - minutesAgo * 60_000),
  });

  it("only shows what someone actually posted, with the links out and a token post first", async () => {
    await db().delete(schema.trackerPosts);
    await db().insert(schema.trackerPosts).values([
      post("1", "theunipcs", "gm to everyone out there today", [], 1),
      post("2", "theunipcs", "$BONK looks strong here https://t.co/abc", ["BONK"], 5),
      post("3", "theunipcs", "a reply that mentions $WIF right here", ["WIF"], 0, "reply"),
      post("4", "frankdegods", "too old to show anymore on $PEPE", ["PEPE"], 60 * 24 * 8),
      post("5", "someoneelse", "$WIF volume is picking up fast", ["WIF"], 2),
    ]);
    const voices = await new ApiClient({ baseUrl }).landingVoices();
    expect(voices.named.theunipcs?.body).toBe("$BONK looks strong here");
    expect(voices.named.theunipcs?.url).toBe("https://x.com/theunipcs/status/2");
    expect(voices.named.frankdegods).toBeUndefined();
    expect(voices.recent.map((p) => p.authorHandle)).toEqual(["someoneelse"]);
  });
});

describe("copy trading", () => {
  const SETTING = { amountUsd: "25", dailyLimitUsd: "250", copySells: true, enabled: true };

  /** Two beta accounts, the follower funded with one-tap on and copying the leader. */
  async function pair(setting = SETTING) {
    const leader = await loginFunded("sayan");
    const follower = await loginFunded("argyporgy");
    await enableOneTap(follower.client);
    await follower.client.saveCopySetting("sayan", setting);
    return { leader, follower };
  }

  const tradesOf = async (client: ApiClient) => (await client.trades()).items;
  const inbox = async (client: ApiClient) => (await client.notifications()).items.filter((n) => n.type === "copy_trade").map((n) => n.message);

  it("copies a buy with the follower's own amount, and says so", async () => {
    const { leader, follower } = await pair();
    await buy(leader.client, TOKEN_A, "100");
    expect(await runCopyTrades()).toBe(1);
    await settle();
    const [copy] = await tradesOf(follower.client);
    expect(copy).toMatchObject({ side: "buy", status: "filled" });
    expect(Number(copy!.usdIn)).toBe(25);
    expect((await follower.client.myPosition("arc", TOKEN_A)).position).not.toBeNull();
    expect(await inbox(follower.client)).toEqual(["Copying sayan: buying AAA with $25."]);
    const [row] = await db().select().from(schema.trades).where(eq(schema.trades.id, copy!.id));
    expect(row!.copiedFromTradeId).not.toBeNull();
  });

  it("can be saved from the browser", async () => {
    const res = await fetch(`${baseUrl}/v1/copy/sayan`, { method: "OPTIONS", headers: { origin: "http://localhost:3100", "access-control-request-method": "PUT", "access-control-request-headers": "authorization,content-type" } });
    expect(res.headers.get("access-control-allow-methods")).toContain("PUT");
  });

  it("is open to everyone", async () => {
    await loginFunded("sayan");
    const outsider = await loginFunded("outsider");
    await enableOneTap(outsider.client);
    expect((await outsider.client.copySettings()).available).toBe(true);
    await outsider.client.saveCopySetting("sayan", SETTING);
  });

  it("needs one-tap on, sane amounts, and a real other person", async () => {
    await loginFunded("sayan");
    const follower = await loginFunded("argyporgy");
    await expectApiError(follower.client.saveCopySetting("sayan", SETTING), "needs_one_tap");
    await enableOneTap(follower.client);
    await expectApiError(follower.client.saveCopySetting("sayan", { ...SETTING, amountUsd: "101", dailyLimitUsd: "250" }), "copy_amount");
    await expectApiError(follower.client.saveCopySetting("sayan", { ...SETTING, amountUsd: "0.5" }), "copy_amount");
    await expectApiError(follower.client.saveCopySetting("sayan", { ...SETTING, dailyLimitUsd: "10" }), "copy_daily");
    await expectApiError(follower.client.saveCopySetting("sayan", { ...SETTING, dailyLimitUsd: "1001" }), "copy_daily");
    await expectApiError(follower.client.saveCopySetting("argyporgy", SETTING), "self_follow");
    await follower.client.saveCopySetting("sayan", SETTING);
    expect((await follower.client.profile("sayan")).isFollowing).toBe(true);
  });

  it("doesn't loop when two people copy each other", async () => {
    const { leader, follower } = await pair();
    await enableOneTap(leader.client);
    await leader.client.saveCopySetting("argyporgy", SETTING);
    await buy(leader.client, TOKEN_A, "100");
    await runCopyTrades();
    await settle();
    expect(await runCopyTrades()).toBe(0);
    await settle();
    expect(await tradesOf(leader.client)).toHaveLength(1);
    expect(await tradesOf(follower.client)).toHaveLength(1);
  });

  it("places one copy however many workers run at once", async () => {
    const { leader, follower } = await pair();
    await buy(leader.client, TOKEN_A, "100");
    await Promise.all([runCopyTrades(), runCopyTrades(), runCopyTrades()]);
    await settle();
    expect(await tradesOf(follower.client)).toHaveLength(1);
  });

  it("stops at the daily limit, spending only what's left of it", async () => {
    const { leader, follower } = await pair({ ...SETTING, amountUsd: "25", dailyLimitUsd: "30" });
    await buy(leader.client, TOKEN_A, "50");
    await runCopyTrades();
    await settle();
    await buy(leader.client, TOKEN_B, "50");
    await runCopyTrades();
    await settle();
    await buy(leader.client, TOKEN_A, "50");
    await runCopyTrades();
    await settle();
    const amounts = (await tradesOf(follower.client)).map((t) => Number(t.usdIn)).sort();
    expect(amounts).toEqual([25, 5]);
    expect((await inbox(follower.client))[0]).toMatch(/daily copy limit/);
  });

  it("skips a buy that would need someone to accept a warning, and says why", async () => {
    const { leader, follower } = await pair({ ...SETTING, amountUsd: "100", dailyLimitUsd: "250" });
    await buy(leader.client, THIN, "100");
    await runCopyTrades();
    await settle();
    expect(await tradesOf(follower.client)).toHaveLength(0);
    expect((await inbox(follower.client))[0]).toMatch(/Didn't copy sayan's THIN buy: .*liquidity/);
  });

  it("never copies a risk-flagged token", async () => {
    const { leader, follower } = await pair();
    await setPrice("arc", TOKEN_B, "10", "1000000", "BBB");
    await buy(leader.client, TOKEN_B, "50");
    const key = tokenKey("arc", TOKEN_B);
    await redis().set(KEYS.tokenInfo(key), JSON.stringify({ gecko: null, flash: { riskFlagged: true, decimals: 18, holders: 1, imageUrl: null, tradable: true } }), "EX", 60);
    await runCopyTrades();
    expect(await tradesOf(follower.client)).toHaveLength(0);
    expect((await inbox(follower.client))[0]).toMatch(/flagged/);
  });

  it("mirrors the share sold, and leaves the follower's own tokens alone", async () => {
    const { leader, follower } = await pair();
    await buy(follower.client, TOKEN_A, "75");
    await buy(leader.client, TOKEN_A, "100");
    await runCopyTrades();
    await settle();
    const qtyBefore = Number((await follower.client.myPosition("arc", TOKEN_A)).position!.qty);
    const copied = Number((await tradesOf(follower.client)).find((t) => Number(t.usdIn) === 25)!.qty);

    await sell(leader.client, TOKEN_A, 50);
    await runCopyTrades();
    await settle();
    const afterHalf = Number((await follower.client.myPosition("arc", TOKEN_A)).position!.qty);
    expect(afterHalf).toBeCloseTo(qtyBefore - copied / 2, 6);

    // The trader sells out: the rest of the copied tokens go, and the follower's own stay.
    await sell(leader.client, TOKEN_A, 100);
    await runCopyTrades();
    await settle();
    expect(Number((await follower.client.myPosition("arc", TOKEN_A)).position!.qty)).toBeCloseTo(qtyBefore - copied, 6);
  });

  it("doesn't touch tokens the follower bought themselves", async () => {
    const { leader, follower } = await pair();
    await buy(follower.client, TOKEN_A, "75");
    await buy(leader.client, TOKEN_B, "10");
    await settingOff(follower);
    await buy(leader.client, TOKEN_A, "50");
    await runCopyTrades();
    await settle();
    await follower.client.saveCopySetting("sayan", SETTING);
    await sell(leader.client, TOKEN_A, 100);
    await runCopyTrades();
    await settle();
    expect((await tradesOf(follower.client)).some((t) => t.side === "sell")).toBe(false);
  });

  async function settingOff(follower: { client: ApiClient }) {
    await runCopyTrades();
    await settle();
    await follower.client.saveCopySetting("sayan", { ...SETTING, enabled: false });
  }

  it("leaves sells alone when asked to", async () => {
    const { leader, follower } = await pair({ ...SETTING, copySells: false });
    await buy(leader.client, TOKEN_A, "100");
    await runCopyTrades();
    await settle();
    await sell(leader.client, TOKEN_A, 100);
    await runCopyTrades();
    await settle();
    expect((await tradesOf(follower.client)).some((t) => t.side === "sell")).toBe(false);
  });

  it("pauses and says so when one-tap is off", async () => {
    const { leader, follower } = await pair();
    await db().update(schema.signerGrants).set({ revokedAt: new Date() });
    await buy(leader.client, TOKEN_A, "100");
    await runCopyTrades();
    expect(await tradesOf(follower.client)).toHaveLength(0);
    expect((await inbox(follower.client))[0]).toMatch(/one-tap trading is off/);
  });

  it("won't chase a fill that's already old", async () => {
    const { leader, follower } = await pair();
    const { trade } = await buy(leader.client, TOKEN_A, "100");
    await db().update(schema.trades).set({ filledAt: new Date(Date.now() - 3 * 60_000) }).where(eq(schema.trades.id, trade.id));
    expect(await runCopyTrades()).toBe(0);
    expect(await tradesOf(follower.client)).toHaveLength(0);
  });

  it("stops when paused, stopped, unfollowed or blocked", async () => {
    const { leader, follower } = await pair();
    await follower.client.saveCopySetting("sayan", { ...SETTING, enabled: false });
    await buy(leader.client, TOKEN_A, "10");
    expect(await runCopyTrades()).toBe(0);

    await follower.client.saveCopySetting("sayan", SETTING);
    await follower.client.deleteCopySetting("sayan");
    expect((await follower.client.copySettings()).items).toHaveLength(0);

    await follower.client.saveCopySetting("sayan", SETTING);
    await follower.client.unfollow("sayan");
    expect((await follower.client.copySettings()).items).toHaveLength(0);

    await follower.client.saveCopySetting("sayan", SETTING);
    await leader.client.block("argyporgy");
    expect((await follower.client.copySettings()).items).toHaveLength(0);
    await expectApiError(follower.client.saveCopySetting("sayan", SETTING), "blocked");
  });
});

describe("profiles", () => {
  it("reports followers, PnL and follow state", async () => {
    const a = await loginFunded("profiled");
    const b = await login("viewer");
    await b.client.follow("profiled");
    await b.client.follow("profiled");
    expect((await b.client.profile("profiled")).followers).toBe(1);
    expect((await b.client.profile("profiled")).isFollowing).toBe(true);
    await buy(a.client, TOKEN_A, "10");
    await setPrice("arc", TOKEN_A, "4");
    expect(Number((await b.client.profile("profiled")).stats.allTimePnlUsd)).toBeGreaterThan(0);
    await b.client.unfollow("profiled");
    expect((await b.client.profile("profiled")).followers).toBe(0);
    await expectApiError(a.client.follow("profiled"), "self_follow");
  });

  it("404s an unknown user", async () => {
    await expectApiError(new ApiClient({ baseUrl }).profile("nobody_here"), "not_found");
  });
});

describe("paper withdraw", () => {
  it("can't overdraw", async () => {
    const { client } = await loginFunded("withdrawer");
    await client.paperWithdraw({ to: TOKEN_A, amountUsd: "400" });
    expect((await client.balance()).usdc).toBe("600");
    await expectApiError(client.paperWithdraw({ to: TOKEN_A, amountUsd: "601" }), "insufficient_balance");
  });
});

describe("platform", () => {
  it("serves config with no secrets", async () => {
    const config = await new ApiClient({ baseUrl }).config();
    expect(config.tradingMode).toBe("paper");
    expect(config.providers.flash).toBe(false);
    expect(config.providers.jupiter).toBe(true);
    const text = JSON.stringify(config);
    expect(text).not.toContain("test-secret");
    expect(text).not.toContain("test-admin");
  });

  it("geo-blocks sanctioned regions", async () => {
    const res = await app.inject({ method: "GET", url: "/v1/config", headers: { "cf-ipcountry": "IR" } });
    expect(res.statusCode).toBe(451);
    expect((await app.inject({ method: "GET", url: "/v1/config", headers: { "cf-ipcountry": "IN" } })).statusCode).toBe(200);
  });

  it("rate limits per route", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) {
      const res = await app.inject({ method: "POST", url: "/v1/auth/dev", payload: { handle: "limited" }, remoteAddress: "10.0.0.9" });
      statuses.push(res.statusCode);
    }
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
  });

  it("validates input", async () => {
    const { client } = await login("validator");
    await expectApiError(client.quote({ chain: "arc", address: "nope-not-an-address-xxxx", side: "buy", amountUsd: "1" }), "invalid_address");
    const res = await app.inject({ method: "POST", url: "/v1/auth/dev", payload: { handle: "x" }, remoteAddress: "10.0.0.10" });
    expect(res.statusCode).toBe(400);
  });

  it("guards metrics behind the admin token", async () => {
    expect((await app.inject({ method: "GET", url: "/internal/metrics" })).statusCode).toBe(404);
    const res = await app.inject({ method: "GET", url: "/internal/metrics", headers: { "x-admin-token": "test-admin" } });
    expect(res.statusCode).toBe(200);
  });

  it("reports health", async () => {
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.json()).toMatchObject({ ok: true, db: true, redis: true });
  });
});

describe("websocket", () => {
  it("delivers ticks to subscribers and private events only to their owner", async () => {
    const owner = await login("wsowner");
    const stranger = await login("wsstranger");
    const ownerMe = await owner.client.me();
    const a = socketClient(baseUrl, { auth: { token: owner.token }, transports: ["websocket"] });
    const b = socketClient(baseUrl, { auth: { token: stranger.token }, transports: ["websocket"] });
    try {
      await Promise.all([a, b].map((s) => new Promise((r) => s.on("connect", () => r(null)))));
      a.emit("sub", { chain: "arc", address: TOKEN_A });
      // The server replies right away with the last known price.
      const price = await new Promise<{ priceUsd: string }>((r) => a.once("price", r));
      expect(price.priceUsd).toBe("2");
      expect((await redis().zrange(KEYS.activeTokens, 0, -1))).toContain(tokenKey("arc", TOKEN_A));

      const tickPromise = new Promise<{ priceUsd: string }>((r) => a.once("tick", r));
      let strangerGotTick = false;
      b.on("tick", () => (strangerGotTick = true));
      await publish(CHANNELS.ticks, [{ chain: "arc", address: TOKEN_A, priceUsd: "2.5", priceChange24h: 0, liquidityUsd: null, marketCapUsd: null, volume24hUsd: 0, at: Date.now() }]);
      expect((await tickPromise).priceUsd).toBe("2.5");

      const privatePromise = new Promise<{ usdc: string }>((r) => a.once("balance", r));
      let strangerGotPrivate = false;
      b.on("balance", () => (strangerGotPrivate = true));
      await publish(CHANNELS.user(ownerMe.id), { type: "balance", usdc: "42" });
      expect((await privatePromise).usdc).toBe("42");
      await new Promise((r) => setTimeout(r, 100));
      expect(strangerGotTick).toBe(false);
      expect(strangerGotPrivate).toBe(false);
    } finally {
      a.close();
      b.close();
    }
  });
});

describe("analytics", () => {
  const publicStats = () => new ApiClient({ baseUrl }).stats();

  it("starts empty, and is open to anyone", async () => {
    const stats = await publicStats();
    expect(stats.allTime).toEqual({ volumeUsd: "0", revenueUsd: "0", trades: 0, traders: 0 });
    expect(stats.firstTradeAt).toBeNull();
    expect(stats.recent).toEqual([]);
    expect(stats.hourly).toHaveLength(24);
    expect(stats.daily).toHaveLength(30);
  });

  it("counts a buy by what went in and a sale by what came out, and says nothing about who made them", async () => {
    const { client } = await loginFunded("statsfan");
    await setPrice("arc", TOKEN_A, "1", "1000000", "AAA");
    const { trade: bought } = await buy(client, TOKEN_A, "100");
    const { trade: sold } = await sell(client, TOKEN_A, 100);
    const stats = await publicStats();
    const expected = Number(bought.usdIn) + Number(sold.usdOut);
    expect(Number(stats.allTime.volumeUsd)).toBeCloseTo(expected);
    expect(Number(stats.allTime.revenueUsd)).toBeCloseTo(Number(bought.feeUsd) + Number(sold.feeUsd));
    expect(Number(stats.allTime.revenueUsd)).toBeGreaterThan(0);
    expect(stats.allTime).toMatchObject({ trades: 2, traders: 1 });
    expect(stats.last24h).toEqual(stats.allTime);
    expect(stats.hourly.at(-1)!.trades).toBe(2);
    expect(stats.daily.at(-1)!.trades).toBe(2);
    expect(stats.byChain).toMatchObject([{ chain: "arc", trades: 2 }]);
    expect(stats.recent.map((r) => r.side)).toEqual(["sell", "buy"]);
    expect(stats.recent[0]!.token.address).toBe(TOKEN_A);
    const me = await client.me();
    const text = JSON.stringify(stats);
    expect(text).not.toContain("statsfan");
    expect(text).not.toContain(me.id);
  });

  it("leaves out a trade that didn't complete", async () => {
    const { client } = await loginFunded("statsfail");
    await setPrice("arc", TOKEN_A, "1", "1000000", "AAA");
    const { trade } = await buy(client, TOKEN_A, "100");
    await db().update(schema.trades).set({ status: "failed" }).where(eq(schema.trades.id, trade.id));
    await statsChanged();
    expect((await publicStats()).allTime.trades).toBe(0);
  });

  it("serves new numbers and tells open dashboards as soon as a trade fills", async () => {
    const { client } = await loginFunded("statslive");
    await setPrice("arc", TOKEN_A, "1", "1000000", "AAA");
    expect((await publicStats()).allTime.trades).toBe(0);
    const viewer = socketClient(baseUrl, { transports: ["websocket"] });
    try {
      await new Promise((r) => viewer.on("connect", () => r(null)));
      const told = new Promise((r) => viewer.once("stats", () => r(true)));
      await buy(client, TOKEN_A, "50");
      expect(await told).toBe(true);
      expect((await publicStats()).allTime.trades).toBe(1);
    } finally {
      viewer.close();
    }
  });
});

describe("withdrawing to a Solana address", () => {
  it("is refused in paper mode, where the paper withdraw is the way out", async () => {
    const { client } = await loginFunded("solwithdraw");
    await expectApiError(client.prepareWithdrawal({ to: "AX262Th9tP2jjm6sUC74GQMvTRCkZe2iaKHwzAGMgAvo", amountUsd: "1" }), "paper_mode");
  });

  it("only accepts a transaction it issued", async () => {
    const { client } = await loginFunded("solsubmit");
    await expectApiError(client.submitSolanaTx("A".repeat(200)), "bad_transaction");
  });
});
