import { CHAINS, FLASH_ALLOWANCE, HOME_USDC, TWO_STEP_CONNECTORS, type BasketToken } from "@dawn/core";
import { mixBasket } from "../src/market/basket";
import { encodeFunctionData, erc20Abi } from "viem";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgres://localhost/unused";
  process.env.REDIS_URL ??= "redis://localhost:6379/15";
});

import { canonicalThesis, isThesisSpecificFailure, thesisHash, thesisMemo } from "../src/anchoring";
import { SolanaRpcError } from "../src/solana";
import { closeDb, db } from "../src/db/client";
import { appOrigins, assertSafeForProduction, resetEnvForTests, type Env } from "../src/env";
import { fillBuckets } from "../src/stats";
import { buildXQuery, extractTokens, isRelevant, newestXId, parseTelegramPage, parseXResponse, followPost, newFollows, X_ACCOUNTS, xAccountGroups } from "../src/trackers";
import { pickWinner } from "../src/routing/engine";
import type { ProviderQuote } from "../src/providers/types";
import { gaslessEnabled, sponsorshipConfigured } from "../src/trading/sponsor";
import { pairToSnapshot, bestSnapshot, type DexPair } from "../src/market/dexscreener";
import { assertApprovalMatches, assertOrderMatches, buildFlashParams, firstLegRequest, flashStatusToUpdate, isNoBridgeRoute, secondLegRequest } from "../src/providers/flash";
import { providersFor } from "../src/providers";
import { isCrossChain, spentChain } from "../src/providers/types";
import { lifiStatusToUpdate } from "../src/providers/lifi";
import { friendlyFailure } from "../src/trading/service";
import { isSponsorshipOff, needsSol } from "../src/trading/signer";
import { paperFill, syntheticQuote } from "../src/providers/paper";
import type { RouteRequest } from "../src/providers/types";
import { HttpError, RateLimiter, settleWithinWindow } from "../src/http";
import { withinTolerance } from "../src/routing/engine";
import type { Blockhash } from "@solana/kit";

const WALLET = "0xf4f0f84e00000000000000000000000000000001";
const TOKEN = "0xbc43ce8dec648ea298c4275559b81d6261c90b67";
const BASE_USDC = CHAINS.base.usdc!;
const flashTyped = (overrides: Record<string, unknown> = {}, domain: Record<string, unknown> = {}) =>
  JSON.stringify({
    domain: { name: "DefinitiveFlashAllowance", version: "1", chainId: "8453", verifyingContract: FLASH_ALLOWANCE, ...domain },
    primaryType: "FlashOrder",
    types: {},
    message: { swapper: WALLET, fromToken: TOKEN, fromAmount: "5000000", recipient: "0xB41d6e009562B91CaaCE7373f2E481386519e7d9", ...overrides },
  });

describe("Flash signing checks", () => {
  // Selling a token bought on Base back to Solana USDC: the EVM wallet signs a FlashOrder on Base.
  const expected = { funder: WALLET, spentToken: TOKEN, fromAmount: 5_000_000n, chainId: 8453 };

  it("accepts a payload that matches the quote", () => {
    expect(() => assertOrderMatches(flashTyped(), expected)).not.toThrow();
  });

  it("allows a bridge recipient, which cross-chain FlashOrders use by design", () => {
    expect(() => assertOrderMatches(flashTyped({ recipient: "0x000000000000000000000000000000000000dEaD" }), expected)).not.toThrow();
  });

  it.each([
    ["wrong wallet", { swapper: "0x000000000000000000000000000000000000dEaD" }, {}],
    ["wrong token", { fromToken: BASE_USDC }, {}],
    ["inflated amount", { fromAmount: "5000001" }, {}],
    ["wrong chain", {}, { chainId: "42161" }],
    ["wrong domain", {}, { name: "SomethingElse" }],
  ])("refuses to sign with %s", (_name, message, domain) => {
    expect(() => assertOrderMatches(flashTyped(message, domain), expected)).toThrow(/Refusing to sign/);
  });

  const approveData = (spender: string) =>
    encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender as `0x${string}`, 2n ** 256n - 1n] });

  it("accepts an approval to the known spender", () => {
    expect(() => assertApprovalMatches({ to: TOKEN, data: approveData(FLASH_ALLOWANCE) }, TOKEN, [FLASH_ALLOWANCE])).not.toThrow();
  });

  it("refuses an approval to an unknown spender", () => {
    expect(() =>
      assertApprovalMatches({ to: TOKEN, data: approveData("0x000000000000000000000000000000000000dEaD") }, TOKEN, [FLASH_ALLOWANCE]),
    ).toThrow(/unknown spender/);
  });

  it("refuses an approval of the wrong token", () => {
    expect(() => assertApprovalMatches({ to: BASE_USDC, data: approveData(FLASH_ALLOWANCE) }, TOKEN, [FLASH_ALLOWANCE])).toThrow(/wrong token/);
  });

  it("refuses a transfer dressed up as setup", () => {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [WALLET as `0x${string}`, 1n] });
    expect(() => assertApprovalMatches({ to: TOKEN, data }, TOKEN, [FLASH_ALLOWANCE])).toThrow(/isn't an approval/);
  });
});

const SOL_WALLET = "AX262Th9tP2jjm6sUC74GQMvTRCkZe2iaKHwzAGMgAvo";
const baseReq: RouteRequest = {
  side: "buy",
  chain: "base",
  address: TOKEN,
  decimals: 18,
  usdcIn: "25",
  evmAddress: WALLET,
  solanaAddress: SOL_WALLET,
  priceUsd: "2",
  notionalUsd: "25",
};

describe("Flash request building", () => {
  it("spends Solana USDC on a buy elsewhere, from the Solana wallet, and lands it in the EVM wallet", () => {
    const p = buildFlashParams({ ...baseReq, chain: "arbitrum" }, 0);
    expect(p).toMatchObject({ targetChain: "arbitrum", contraChain: "solana", contraAsset: HOME_USDC, side: "buy", qty: "25", funderAddress: SOL_WALLET, recipientAddress: WALLET });
    expect(p.maxSlippage).toBe("0.2");
    expect(p.maxPriceImpact).toBe("0.5");
  });

  it("sells from the EVM wallet and settles back to Solana USDC in the Solana wallet", () => {
    const p = buildFlashParams({ ...baseReq, side: "sell", usdcIn: undefined, qtyIn: "100" }, 0);
    expect(p).toMatchObject({ targetChain: "base", contraChain: "solana", contraAsset: HOME_USDC, side: "sell", qty: "100", funderAddress: WALLET, recipientAddress: SOL_WALLET });
  });

  it("keeps a Solana token same-chain: funded by and landing in the Solana wallet, with no recipient", () => {
    const p = buildFlashParams({ ...baseReq, chain: "solana", address: "So11111111111111111111111111111111111111112", decimals: 9 }, 0);
    expect(p.funderAddress).toBe(SOL_WALLET);
    expect(p.recipientAddress).toBeUndefined();
    expect(p.maxSlippage).toBe("0.05");
  });

  it("sends the fee only when one is set", () => {
    expect(buildFlashParams(baseReq, 0).flashIntegratorFeeBps).toBeUndefined();
    expect(buildFlashParams(baseReq, 50).flashIntegratorFeeBps).toBe("50");
  });

  it("errors clearly when a Solana wallet is missing, since every trade settles there", () => {
    expect(() => buildFlashParams({ ...baseReq, solanaAddress: null }, 0)).toThrow(/no Solana wallet/);
  });
});

describe("Flash status mapping", () => {
  const order = (status: string, extra: object = {}) => ({ order: { status, closeReason: null, ...extra }, fills: [] });

  it("maps a buy fill", () => {
    const u = flashStatusToUpdate(
      {
        order: { status: "ORDER_STATUS_FILLED", closeReason: "REASON_FULLY_FILLED", filled: { targetAmount: "10", contraAmount: "25", averageNotionalPrice: "2.5" } },
        fills: [{ transactionId: "0xsrc", feeNotional: "0.1" }, { transactionId: "0xdst", feeNotional: "0.2" }],
      },
      { side: "buy" },
    );
    expect(u).toMatchObject({ status: "filled", qty: "10", usdIn: "25", priceUsd: "2.5", srcTx: "0xsrc", dstTx: "0xdst" });
    expect(Number(u.feeUsd)).toBeCloseTo(0.3);
  });

  it("maps a sell fill to USD out", () => {
    const u = flashStatusToUpdate({ order: { status: "ORDER_STATUS_FILLED", closeReason: null, filled: { targetAmount: "10", contraAmount: "30" } }, fills: [] }, { side: "sell" });
    expect(u).toMatchObject({ status: "filled", qty: "10", usdOut: "30", priceUsd: "3" });
  });

  it("calls it failed when nothing moved", () => {
    expect(flashStatusToUpdate({ order: { status: "ORDER_STATUS_REJECTED", closeReason: "REASON_MAXIMUM_SLIPPAGE_EXCEEDED" }, fills: [] }, { side: "buy" })).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/slippage/),
    });
  });

  it("calls it refunded when funds left the source chain and the order still closed", () => {
    expect(flashStatusToUpdate({ order: { status: "ORDER_STATUS_TERMINATED", closeReason: null }, fills: [{ transactionId: "0xsrc" }] }, { side: "buy" }).status).toBe("refunded");
  });

  it("tracks progress", () => {
    expect(flashStatusToUpdate(order("ORDER_STATUS_ACCEPTED"), { side: "buy" }).status).toBe("pending");
    expect(flashStatusToUpdate({ order: { status: "ORDER_STATUS_ACCEPTED", closeReason: null }, fills: [{ transactionId: "0xsrc" }] }, { side: "buy" }).status).toBe("source_confirmed");
  });
});

describe("LI.FI status mapping", () => {
  const req = { side: "buy" as const, usdcIn: "25", priceUsd: "2" };
  it("maps a completed buy", () => {
    const u = lifiStatusToUpdate({ status: "DONE", substatus: "COMPLETED", receiving: { amount: "10000000000000000000", txHash: "0xd", token: { decimals: 18 } } }, req, "0xs");
    expect(u).toMatchObject({ status: "filled", qty: "10", usdIn: "25", priceUsd: "2.5", dstTx: "0xd" });
  });
  it("detects a refund", () => {
    expect(lifiStatusToUpdate({ status: "DONE", substatus: "REFUNDED" }, req, "0xs").status).toBe("refunded");
  });
  it("maps failures and progress", () => {
    expect(lifiStatusToUpdate({ status: "FAILED" }, req, "0xs").status).toBe("failed");
    expect(lifiStatusToUpdate({ status: "PENDING" }, req, "0xs").status).toBe("source_confirmed");
    expect(lifiStatusToUpdate({ status: "NOT_FOUND" }, req, "0xs").status).toBe("pending");
  });
});

describe("paper fills", () => {
  it("fills at exactly what the quote promised", () => {
    const quote = syntheticQuote(baseReq, "100000");
    const fill = paperFill(baseReq, quote);
    expect(fill.status).toBe("filled");
    expect(fill.qty).toBe(quote.expectedOut);
    expect(fill.usdIn).toBe("25");
  });
  it("costs more when the pool is thin", () => {
    expect(Number(syntheticQuote(baseReq, "1000").expectedOut)).toBeLessThan(Number(syntheticQuote(baseReq, "1000000").expectedOut));
  });
});

describe("re-quote tolerance", () => {
  it("accepts a small move and rejects a large one", () => {
    expect(withinTolerance("100", "99.5", 0.01)).toBe(true);
    expect(withinTolerance("100", "98.9", 0.01)).toBe(false);
    expect(withinTolerance("100", "105", 0.01)).toBe(true);
  });
});

describe("DexScreener normalization", () => {
  const pair = (over: Partial<DexPair>): DexPair => ({
    chainId: "arc",
    dexId: "uniswap",
    pairAddress: "0xpool",
    baseToken: { address: TOKEN, name: "Token", symbol: "TKN" },
    quoteToken: { address: BASE_USDC, name: "USDC", symbol: "USDC" },
    priceUsd: "2",
    marketCap: 1000,
    liquidity: { usd: 100 },
    volume: { h24: 10 },
    txns: { h24: { buys: 1, sells: 2 } },
    ...over,
  });

  it("doesn't use the pair's price when the token is the quote side", () => {
    const snap = pairToSnapshot("arc", BASE_USDC, pair({}));
    expect(snap.priceUsd).toBeNull();
    expect(snap.marketCapUsd).toBeNull();
    expect(snap.symbol).toBe("USDC");
  });

  it("prices from the deepest pool and sums volume across pools", () => {
    const snap = bestSnapshot("arc", TOKEN, [pair({ priceUsd: "1", liquidity: { usd: 50 } }), pair({ priceUsd: "2", liquidity: { usd: 500 }, pairAddress: "0xdeep" })])!;
    expect(snap.priceUsd).toBe("2");
    expect(snap.pairAddress).toBe("0xdeep");
    expect(snap.volumeUsd.h24).toBe(20);
    expect(snap.txns.h24).toEqual({ buys: 2, sells: 4 });
  });

  it("returns null with no pools", () => {
    expect(bestSnapshot("arc", TOKEN, [])).toBeNull();
  });
});

describe("production guard", () => {
  const prod = {
    NODE_ENV: "production",
    AUTH_MODE: "privy",
    TRADING_MODE: "live",
    PRIVY_APP_ID: "a",
    PRIVY_APP_SECRET: "b",
    FLASH_API_KEY: "c",
    SOLANA_RPC_URL: "https://mainnet.helius-rpc.com/?api-key=x",
    APP_ORIGIN: "https://app.example.com",
  } as Env;

  it("passes a real production config", () => {
    expect(() => assertSafeForProduction(prod)).not.toThrow();
  });
  it("refuses to run on Solana's public RPC in production", () => {
    expect(() => assertSafeForProduction({ ...prod, SOLANA_RPC_URL: undefined })).toThrow(/SOLANA_RPC_URL/);
  });
  it("refuses dev login in production", () => {
    expect(() => assertSafeForProduction({ ...prod, AUTH_MODE: "dev" })).toThrow(/AUTH_MODE=dev/);
  });
  it("refuses paper trading in production", () => {
    expect(() => assertSafeForProduction({ ...prod, TRADING_MODE: "paper" })).toThrow(/TRADING_MODE=paper/);
  });
  it("refuses missing keys and plain http", () => {
    expect(() => assertSafeForProduction({ ...prod, FLASH_API_KEY: undefined })).toThrow(/FLASH_API_KEY/);
    expect(() => assertSafeForProduction({ ...prod, APP_ORIGIN: "http://x" })).toThrow(/https/);
  });
  it("doesn't apply outside production", () => {
    expect(() => assertSafeForProduction({ ...prod, NODE_ENV: "development", AUTH_MODE: "dev", TRADING_MODE: "paper" })).not.toThrow();
  });
  it("accepts several https origins but refuses a list with any http one", () => {
    const list = "https://tryfrontrun.xyz, https://www.tryfrontrun.xyz/";
    expect(() => assertSafeForProduction({ ...prod, APP_ORIGIN: list })).not.toThrow();
    expect(appOrigins({ ...prod, APP_ORIGIN: list })).toEqual(["https://tryfrontrun.xyz", "https://www.tryfrontrun.xyz"]);
    expect(() => assertSafeForProduction({ ...prod, APP_ORIGIN: "https://tryfrontrun.xyz,http://tryfrontrun.xyz" })).toThrow(/https/);
  });
  it("allows both localhost and 127.0.0.1 in development only", () => {
    expect(appOrigins({ ...prod, NODE_ENV: "development", APP_ORIGIN: "http://localhost:3000" })).toEqual(["http://localhost:3000", "http://127.0.0.1:3000"]);
    expect(appOrigins({ ...prod, APP_ORIGIN: "https://tryfrontrun.xyz" })).toEqual(["https://tryfrontrun.xyz"]);
  });
});

describe("rate limiter", () => {
  it("lets a burst through, then makes callers wait", async () => {
    const limiter = new RateLimiter(600, 2);
    const started = Date.now();
    await Promise.all([limiter.acquire(), limiter.acquire()]);
    expect(Date.now() - started).toBeLessThan(50);
    await limiter.acquire();
    expect(Date.now() - started).toBeGreaterThanOrEqual(60);
  });
});

describe("quote race window", () => {
  const after = <T>(ms: number, value: T) => new Promise<T>((r) => setTimeout(() => r(value), ms));
  const failAfter = (ms: number) => new Promise<string>((_, reject) => setTimeout(() => reject(new Error("boom")), ms));

  it("returns as soon as everything has answered", async () => {
    const started = Date.now();
    const results = await settleWithinWindow([after(5, "a"), after(10, "b")], 100, 300);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(Date.now() - started).toBeLessThan(90);
  });

  it("drops a straggler once the window closes and a quote is in", async () => {
    const started = Date.now();
    const results = await settleWithinWindow([after(5, "fast"), after(1000, "slow")], 50, 300);
    expect(results[0]).toEqual({ status: "fulfilled", value: "fast" });
    expect(results[1]!.status).toBe("rejected");
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("keeps waiting past the window when nothing has answered yet", async () => {
    const results = await settleWithinWindow([after(100, "late")], 20, 500);
    expect(results[0]).toEqual({ status: "fulfilled", value: "late" });
  });

  it("gives up at the hard limit", async () => {
    const started = Date.now();
    const results = await settleWithinWindow([after(1000, "never")], 20, 80);
    expect(results[0]!.status).toBe("rejected");
    expect(Date.now() - started).toBeLessThan(300);
  });

  it("reports errors without hanging", async () => {
    const results = await settleWithinWindow([failAfter(5), after(10, "ok")], 100, 300);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
  });

  it("handles no providers", async () => {
    expect(await settleWithinWindow([], 10, 20)).toEqual([]);
  });
});

describe("thesis anchoring", () => {
  const input = {
    id: "11111111-1111-1111-1111-111111111111",
    author: "AX262Th9tP2jjm6sUC74GQMvTRCkZe2iaKHwzAGMgAvo",
    chain: "base",
    token: "0xFA8864f4CC3DE8e659EF16ee3FcA726408cb186a",
    body: "Volume is real",
    priceAtPost: "0.001673000000000000",
    positionUsdAtPost: "24.740000000000000000",
    postedAt: 1_793_880_000,
  };

  it("hashes the same thesis the same way every time, whatever the key order given", () => {
    const shuffled = { body: input.body, postedAt: input.postedAt, id: input.id, token: input.token, chain: input.chain, author: input.author, positionUsdAtPost: input.positionUsdAtPost, priceAtPost: input.priceAtPost };
    expect(canonicalThesis(shuffled)).toBe(canonicalThesis(input));
    expect(thesisHash(canonicalThesis(input))).toBe(thesisHash(canonicalThesis(shuffled)));
  });

  it("changes the hash if anything in the thesis changes", () => {
    const base = thesisHash(canonicalThesis(input));
    expect(thesisHash(canonicalThesis({ ...input, body: "Volume is fake" }))).not.toBe(base);
    expect(thesisHash(canonicalThesis({ ...input, priceAtPost: "0.002" }))).not.toBe(base);
    expect(thesisHash(canonicalThesis({ ...input, positionUsdAtPost: "2474" }))).not.toBe(base);
  });

  it("treats an EVM address the same in any letter case, but keeps Solana addresses exact", () => {
    expect(canonicalThesis({ ...input, token: input.token.toLowerCase() })).toBe(canonicalThesis(input));
    expect(canonicalThesis({ ...input, author: input.author.toLowerCase() })).not.toBe(canonicalThesis(input));
  });

  it("keeps a thesis's retries through outages, and spends them only on its own failures", () => {
    expect(isThesisSpecificFailure(new SolanaRpcError("sendTransaction", "Node is behind"))).toBe(false);
    expect(isThesisSpecificFailure(new HttpError(503, "busy", "https://api.mainnet-beta.solana.com"))).toBe(false);
    expect(isThesisSpecificFailure(new Error("fetch failed"))).toBe(false);
    expect(isThesisSpecificFailure(new Error("The memo hasn't landed yet"))).toBe(false);
    expect(isThesisSpecificFailure(new Error("Bad number in the thesis"))).toBe(true);
  });

  it("writes a short, prefixed memo that names only the hash", () => {
    const hash = thesisHash(canonicalThesis(input));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(thesisMemo(hash)).toBe(`dawn:thesis:v1:${hash}`);
    expect(Buffer.byteLength(thesisMemo(hash))).toBeLessThan(566);
  });
});

describe("forbidden endpoint", () => {
  it("is not called anywhere in the code", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join, resolve } = await import("node:path");
    const banned = ["definitive.fi/api", "/leads"].join("");
    const root = resolve(__dirname, "../../..");
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        if (["node_modules", ".next", "dist", ".redis"].includes(name)) return [];
        const path = join(dir, name);
        return statSync(path).isDirectory() ? walk(path) : [path];
      });
    const hits = ["apps", "packages"].flatMap((d) => walk(join(root, d))).filter((f) => /\.(ts|tsx|js|json)$/.test(f) && readFileSync(f, "utf8").includes(banned));
    expect(hits).toEqual([]);
  });
});

describe("gas sponsorship", () => {
  const withEnv = (vars: Record<string, string>, run: () => void) => {
    const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    resetEnvForTests();
    try {
      run();
    } finally {
      for (const [k, v] of Object.entries(before)) process.env[k] = v ?? "";
      resetEnvForTests();
    }
  };

  it("pays Solana fees for users only once the app has a fee payer or top-up key", () => {
    withEnv({ SOLANA_FEE_PAYER_PRIVATE_KEY: "", GAS_TOPUP_SOLANA_PRIVATE_KEY: "" }, () => expect(gaslessEnabled()).toBe(false));
  });

  it("sponsors EVM sells through Pimlico on the chains where wallets can upgrade, and nowhere else", () => {
    withEnv({ PIMLICO_API_KEY: "" }, () => expect(sponsorshipConfigured("base")).toBe(false));
    withEnv({ PIMLICO_API_KEY: "test-key" }, () => {
      for (const chain of ["robinhood", "base", "arbitrum", "ethereum", "bsc"] as const) expect(sponsorshipConfigured(chain)).toBe(true);
      expect(sponsorshipConfigured("hyperevm")).toBe(false);
      expect(sponsorshipConfigured("arc")).toBe(false);
      expect(sponsorshipConfigured("solana")).toBe(false);
    });
  });
});

describe("the landing page's basket", () => {
  const token = (symbol: string, group: BasketToken["group"]) => ({ group, chain: "base", address: symbol, symbol, imageUrl: "x", change24h: 1 }) as BasketToken;

  it("keeps trending mixed in among the curated tokens", () => {
    const mixed = mixBasket([token("NVDA", "stock"), token("BTC", "crypto"), token("PEPE", "meme"), token("TSLA", "stock")], [token("A", "trending"), token("B", "trending"), token("C", "trending")]);
    expect(mixed.map((t) => t.symbol)).toEqual(["NVDA", "BTC", "A", "PEPE", "TSLA", "B", "C"]);
  });
});

describe("Solana setup fees", () => {
  it("recognises Privy saying sponsorship is off, and nothing else", () => {
    expect(isSponsorshipOff(new Error('400 {"error":"Gas sponsorship is not enabled.","code":"invalid_data"}'))).toBe(true);
    expect(isSponsorshipOff(new Error("400 policy_violation"))).toBe(false);
    expect(isSponsorshipOff("Gas sponsorship is not enabled")).toBe(false);
  });

  it("tells the person exactly what's needed, and where to send it", () => {
    const message = friendlyFailure(needsSol("AX262Th9tP2jjm6sUC74GQMvTRCkZe2iaKHwzAGMgAvo"));
    expect(message).toContain("AX262Th9tP2jjm6sUC74GQMvTRCkZe2iaKHwzAGMgAvo");
    expect(message).toContain("Your funds are safe");
  });
});

describe("routing", () => {
  const stock = { chain: "robinhood", address: TOKEN, decimals: 18, evmAddress: WALLET, solanaAddress: null, priceUsd: "186", notionalUsd: "4" } as const;
  const usdg = TWO_STEP_CONNECTORS.robinhood!;

  it("sends Solana tokens through Jupiter alone, and other chains through Flash", () => {
    const before = process.env.FLASH_API_KEY;
    process.env.FLASH_API_KEY = "test-key";
    resetEnvForTests();
    try {
      const sol = { ...stock, chain: "solana", address: "So11111111111111111111111111111111111111112", decimals: 9, solanaAddress: SOL_WALLET } as const;
      expect(providersFor({ ...sol, side: "buy", usdcIn: "4" }).map((p) => p.id)).toEqual(["jupiter"]);
      expect(providersFor({ ...stock, side: "sell", qtyIn: "1", solanaAddress: SOL_WALLET }).map((p) => p.id)[0]).toBe("flash");
    } finally {
      process.env.FLASH_API_KEY = before ?? "";
      resetEnvForTests();
    }
  });

  it("only falls back to two steps when Flash says it has no bridge", () => {
    expect(isNoBridgeRoute(new HttpError(404, '{"error":{"message":"flash quote failed: no bridge routes available for this cross-chain transfer"}}', "https://flash.definitive.fi"))).toBe(true);
    expect(isNoBridgeRoute(new HttpError(404, '{"error":{"message":"token not found"}}', "https://flash.definitive.fi"))).toBe(false);
    expect(isNoBridgeRoute(new HttpError(500, "no bridge routes", "https://flash.definitive.fi"))).toBe(false);
  });

  it("builds a sell as token to stablecoin, then stablecoin to Solana USDC", () => {
    const sell = { ...stock, side: "sell", qtyIn: "0.02", solanaAddress: SOL_WALLET } as const;
    const first = buildFlashParams(firstLegRequest(sell, usdg), 0);
    expect(first).toMatchObject({ targetChain: "robinhood", contraChain: "robinhood", targetAsset: TOKEN, contraAsset: usdg.address, side: "sell", qty: "0.02", maxSlippage: "0.05" });
    expect(first.recipientAddress).toBeUndefined();
    const second = buildFlashParams(secondLegRequest(sell, usdg, "3.6"), 50);
    expect(second).toMatchObject({ contraChain: "solana", targetAsset: usdg.address, contraAsset: HOME_USDC, side: "sell", qty: "3.6", funderAddress: WALLET, recipientAddress: SOL_WALLET, flashIntegratorFeeBps: "50" });
  });

  it("builds a buy as Solana USDC to stablecoin, then stablecoin to token", () => {
    const buy = { ...stock, side: "buy", usdcIn: "4", solanaAddress: SOL_WALLET } as const;
    expect(buildFlashParams(firstLegRequest(buy, usdg), 50)).toMatchObject({ contraChain: "solana", targetAsset: usdg.address, contraAsset: HOME_USDC, side: "buy", qty: "4", funderAddress: SOL_WALLET, recipientAddress: WALLET });
    const second = secondLegRequest(buy, usdg, "3.9");
    expect(buildFlashParams(second, 0)).toMatchObject({ contraChain: "robinhood", targetAsset: TOKEN, contraAsset: usdg.address, side: "buy", qty: "3.9" });
    expect(spentChain(second)).toBe("robinhood");
    expect(isCrossChain(second)).toBe(false);
  });

  it("says plainly that nothing moved when the signer policy refuses", () => {
    const message = friendlyFailure(new Error('400 {"error":"RPC request denied due to policy violation","code":"policy_violation"}'));
    expect(message).toMatch(/Nothing was sent/);
  });
});

describe("the app's fee", () => {
  const quote = (provider: string) => ({ provider }) as ProviderQuote;

  it("skips a route that can't collect the fee when another can do the trade", () => {
    expect(pickWinner([quote("lifi"), quote("flash")], false)?.provider).toBe("flash");
  });

  it("still uses that route when it's the only way to trade", () => {
    expect(pickWinner([quote("lifi")], false)?.provider).toBe("lifi");
  });

  it("lets it compete on price once it can collect", () => {
    expect(pickWinner([quote("lifi"), quote("flash")], true)?.provider).toBe("lifi");
  });

  it("sends the fee to Flash on quotes and orders", () => {
    const request = { side: "buy", chain: "base", address: TOKEN, decimals: 18, usdcIn: "10", evmAddress: WALLET, solanaAddress: SOL_WALLET, priceUsd: "1", notionalUsd: "10" } as const;
    expect(buildFlashParams(request, 50).flashIntegratorFeeBps).toBe("50");
  });
});

describe("database connection", () => {
  it("survives losing an idle connection", async () => {
    const pool = (db() as unknown as { $client: { emit(event: string, ...args: unknown[]): boolean } }).$client;
    const drop = Object.assign(new Error("read EADDRNOTAVAIL"), { code: "EADDRNOTAVAIL" });
    expect(() => pool.emit("error", drop, {} as never)).not.toThrow();
    await closeDb();
  });
});

describe("analytics", () => {
  const hour = 3_600_000;
  const start = Date.UTC(2026, 10, 6, 10);

  it("lays rows on a full timeline, so quiet hours show as gaps", () => {
    const row = { at: "2026-11-06T11:00:00Z", volumeUsd: "5", revenueUsd: "0.025", trades: 2 };
    const buckets = fillBuckets([row], start, start + 2 * hour, hour);
    expect(buckets.map((b) => [b.at, b.volumeUsd, b.trades])).toEqual([
      ["2026-11-06T10:00:00.000Z", "0", 0],
      ["2026-11-06T11:00:00Z", "5", 2],
      ["2026-11-06T12:00:00.000Z", "0", 0],
    ]);
  });

  it("drops a row outside the window, and copes with nothing at all", () => {
    expect(fillBuckets([{ at: "2026-11-05T00:00:00Z", volumeUsd: "9", revenueUsd: "0", trades: 1 }], start, start, hour)[0]!.trades).toBe(0);
    expect(fillBuckets([], start, start + hour, hour)).toHaveLength(2);
  });

  it("counts Flash's reported fee as revenue on a market fill", () => {
    const filled = { status: "ORDER_STATUS_FILLED", filled: { targetAmount: "1", contraAmount: "10" } };
    const update = flashStatusToUpdate({ order: filled, fills: [{ feeNotional: "0.05" }] } as never, { side: "buy" });
    expect(update.revenueUsd).toBe("0.05");
    expect(flashStatusToUpdate({ order: filled, fills: [] } as never, { side: "buy" }).revenueUsd).toBe("0");
  });
});

describe("trackers", () => {
  it("keeps posts that name a token or are about crypto, and drops the rest", () => {
    expect(isRelevant("Just bought more $WIF, looks strong")).toBe(true);
    expect(isRelevant("Bitcoin ETF flows are picking up again")).toBe(true);
    expect(isRelevant("Check 0x4200000000000000000000000000000000000006 today")).toBe(true);
    expect(isRelevant("great to see canadian stablecoins expanding")).toBe(true);
    expect(isRelevant("Had a great dinner with friends tonight")).toBe(false);
    expect(isRelevant("gm")).toBe(false);
  });

  it("finds tickers and addresses in a post", () => {
    expect(extractTokens("$wif and $BONK on 0x4200000000000000000000000000000000000006")).toEqual(["$WIF", "$BONK", "0x4200000000000000000000000000000000000006"]);
    expect(extractTokens("Costs $100 today")).toEqual([]);
  });

  describe("X", () => {
    const createdAt = "Tue Dec 10 07:00:30 +0000 2024";
    const author = { userName: "ann", name: "Ann", profilePicture: "https://pbs.twimg.com/ann.jpg" };

    it("reads the response, labels each kind and builds its own link", () => {
      const posts = parseXResponse({
        tweets: [
          { id: "1", text: "Tom &amp; Jerry", createdAt, author },
          { id: "2", text: "quoted", createdAt, author, quoted_tweet: { text: "the original", author: { userName: "bob" } } },
          { id: "3", text: "a reply", createdAt, author, isReply: true },
          { id: "4", text: "RT @bob: cut sho…", createdAt, author, retweeted_tweet: { text: "cut short here &amp; there", author: { userName: "bob" } }, quoted_tweet: null },
        ],
      });
      expect(posts.map((p) => [p.id, p.kind, p.url])).toEqual([
        ["x:1", "post", "https://x.com/ann/status/1"],
        ["x:2", "quote", "https://x.com/ann/status/2"],
        ["x:3", "reply", "https://x.com/ann/status/3"],
        ["x:4", "repost", "https://x.com/ann/status/4"],
      ]);
      expect(posts[0]).toMatchObject({ body: "Tom & Jerry", authorAvatar: author.profilePicture });
      expect(posts[1]!.body).toBe("quoted\n\nQuoting @bob: the original");
      expect(posts[3]!.body).toBe("@bob: cut short here & there");
      expect(posts[0]!.postedAt.toISOString()).toBe("2024-12-10T07:00:30.000Z");
    });

    it("skips anything that couldn't make a safe link or a real date", () => {
      const posts = parseXResponse({
        tweets: [
          { id: "1", text: "no author", createdAt },
          { id: "2", text: "bad handle", createdAt, author: { ...author, userName: "../evil" } },
          { id: "../3", text: "bad id", createdAt, author },
          { id: "4", text: "bad date", createdAt: "soon", author },
        ],
      });
      expect(posts).toEqual([]);
    });

    it("drops an avatar that isn't https", () => {
      const [post] = parseXResponse({ tweets: [{ id: "1", text: "hello", createdAt, author: { ...author, profilePicture: "http://example.com/a.jpg" } }] });
      expect(post!.authorAvatar).toBeNull();
    });

    it("copes with an empty response", () => {
      expect(parseXResponse({})).toEqual([]);
      expect(newestXId({})).toBeNull();
    });

    it("finds the newest id, even past what a plain number can hold", () => {
      const tweet = (id: string) => ({ id, text: "x", createdAt, author });
      expect(newestXId({ tweets: [tweet("1867000000000000001"), tweet("1867000000000000009"), tweet("1867000000000000005"), tweet("bad")] })).toBe("1867000000000000009");
    });

    it("asks only for new posts once it has seen some", () => {
      expect(buildXQuery(["a", "b"], null)).toBe("(from:a OR from:b) include:nativeretweets");
      expect(buildXQuery(["a"], "42")).toBe("(from:a) include:nativeretweets since_id:42");
    });

    it("covers every account once, with every search inside the length limit", () => {
      const groups = xAccountGroups();
      for (const group of groups) expect(buildXQuery(group, "2118494077075537967").length).toBeLessThanOrEqual(512);
      expect(groups.flat()).toEqual(X_ACCOUNTS.map((a) => a.handle));
    });

    it("tracks only well-formed handles, each one once", () => {
      const handles = X_ACCOUNTS.map((a) => a.handle.toLowerCase());
      expect(new Set(handles).size).toBe(handles.length);
      for (const h of handles) expect(h).toMatch(/^\w{1,15}$/);
    });

    describe("follows", () => {
      const user = (id: number) => ({ id, name: `User ${id}`, userName: `user${id}` });

      it("sees only what's above the first known follow", () => {
        expect(newFollows([user(3), user(2), user(1)], new Set(["1", "2"])).map((u) => u.id)).toEqual([3]);
        expect(newFollows([user(2), user(1)], new Set(["1", "2"]))).toEqual([]);
      });

      it("doesn't mistake an older follow sliding up after an unfollow for a new one", () => {
        expect(newFollows([user(2), user(1), user(0)], new Set(["2", "1"]))).toEqual([]);
      });

      it("reports nothing on the first look, or when nothing on the page is known", () => {
        expect(newFollows([user(2), user(1)], new Set())).toEqual([]);
        expect(newFollows([user(9), user(8)], new Set(["1"]))).toEqual([]);
      });

      it("writes a follow as a post that links to the profile, and skips a bad handle", () => {
        const seenAt = new Date("2026-11-06T00:00:00Z");
        const account = { handle: "ann", name: "Ann" };
        const post = followPost(account, null, { id: 7, name: "Bob", userName: "bob", description: "builder" }, seenAt);
        expect(post).toMatchObject({ id: "x:follow:ann:7", kind: "follow", body: "Followed Bob (@bob)\n\nbuilder", url: "https://x.com/bob", postedAt: seenAt });
        expect(followPost(account, null, { id: 8, name: "Bad", userName: "../evil" }, seenAt)).toBeNull();
      });
    });
  });

  it("reads Telegram's preview page as plain text, with no markup left", () => {
    const html = `<meta property="og:title" content="Guru &amp; Co">
      <div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="guru/42">
      <div class="tgme_widget_message_text js-message_text" dir="auto"><b>JUST IN:</b> $BTC &gt; 100k<br/>wow <script>alert(1)</script></div>
      <div class="tgme_widget_message_footer"><time datetime="2026-11-06T01:02:03+00:00">x</time></div></div></div>`;
    const [post] = parseTelegramPage(html, "guru");
    expect(post).toMatchObject({ id: "telegram:guru:42", authorName: "Guru & Co", url: "https://t.me/guru/42" });
    expect(post!.body.startsWith("JUST IN: $BTC > 100k\nwow")).toBe(true);
    expect(post!.body).not.toContain("<");
  });
});

describe("market data key", () => {
  it("tells a spent monthly quota apart from a brief rate limit", async () => {
    const { isKeyQuotaSpent } = await import("../src/market/geckoterminal");
    const { HttpError } = await import("../src/http");
    const spent = new HttpError(429, JSON.stringify({ status: { error_code: 10006, error_message: "You've reached 10,000 calls limit." } }), "https://api.coingecko.com/api/v3/onchain/x");
    const busy = new HttpError(429, JSON.stringify({ status: { error_code: 429, error_message: "Throttled" } }), "https://api.coingecko.com/api/v3/onchain/x");
    expect(isKeyQuotaSpent(spent)).toBe(true);
    expect(isKeyQuotaSpent(busy)).toBe(false);
    expect(isKeyQuotaSpent(new Error("network"))).toBe(false);
  });
});

describe("Flash's Solana transactions", async () => {
  const kit = await import("@solana/kit");
  const { SOLANA_PROGRAMS: P, SOLANA_USDC: USDC } = await import("@dawn/core");
  const { assertFlashSolanaTx, capFlashDelegation } = await import("../src/providers/flash");
  const { associatedTokenAddress, computeBudgetInstructions, createAtaIdempotentInstruction, transferCheckedInstruction } = await import("../src/solana");

  const OWNER = "AX262Th9tP2jjm6sUC74GQMvTRCkZe2iaKHwzAGMgAvo";
  const FLASH_PAYER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const DELEGATE = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const ownUsdc = await associatedTokenAddress(OWNER, USDC, P.token);

  const build = (instructions: Parameters<typeof kit.appendTransactionMessageInstructions>[0]) =>
    kit.getBase64EncodedWireTransaction(
      kit.compileTransaction(
        kit.pipe(
          kit.createTransactionMessage({ version: 0 }),
          (m) => kit.setTransactionMessageFeePayer(kit.address(FLASH_PAYER), m),
          (m) => kit.setTransactionMessageLifetimeUsingBlockhash({ blockhash: "11111111111111111111111111111111" as Blockhash, lastValidBlockHeight: 1n }, m),
          (m) => kit.appendTransactionMessageInstructions(instructions, m),
        ),
      ),
    );
  const approve = (source: string, amount: bigint) => {
    const data = new Uint8Array(9);
    data[0] = 4;
    new DataView(data.buffer).setBigUint64(1, amount, true);
    return {
      programAddress: kit.address(P.token),
      accounts: [
        { address: kit.address(source), role: kit.AccountRole.WRITABLE },
        { address: kit.address(DELEGATE), role: kit.AccountRole.READONLY },
        { address: kit.address(OWNER), role: kit.AccountRole.READONLY_SIGNER },
      ],
      data,
    };
  };

  it("signs a delegation of the order's own USDC, up to what it spends", async () => {
    const tx = build([...computeBudgetInstructions(20_000), approve(ownUsdc, 25_000_000n)]);
    await expect(assertFlashSolanaTx(tx, OWNER, { kind: "delegate", mint: USDC, maxAmount: 25_000_000n })).resolves.toBeUndefined();
  });

  it("refuses a delegation for far more than the order spends", async () => {
    const tx = build([approve(ownUsdc, 1_000_000_000n)]);
    await expect(assertFlashSolanaTx(tx, OWNER, { kind: "delegate", mint: USDC, maxAmount: 25_000_000n })).rejects.toThrow(/more than this order spends/);
  });

  it("refuses a delegation of a different token account", async () => {
    const other = await associatedTokenAddress(OWNER, "So11111111111111111111111111111111111111112", P.token);
    await expect(assertFlashSolanaTx(build([approve(other, 1n)]), OWNER, { kind: "delegate", mint: USDC, maxAmount: 25_000_000n })).rejects.toThrow(/different token/);
  });

  it("refuses a delegation that also moves USDC out", async () => {
    const tx = build([approve(ownUsdc, 25_000_000n), transferCheckedInstruction({ source: ownUsdc, mint: USDC, destination: DELEGATE, owner: OWNER, amount: 1n, decimals: 6, tokenProgram: P.token })]);
    await expect(assertFlashSolanaTx(tx, OWNER, { kind: "delegate", mint: USDC, maxAmount: 25_000_000n })).rejects.toThrow(/Refusing to sign/);
  });

  it("lets setup open token accounts, and nothing else", async () => {
    const setup = { kind: "setup" as const, mint: USDC, maxAmount: 25_000_000n };
    const ata = createAtaIdempotentInstruction(FLASH_PAYER, ownUsdc, OWNER, USDC, P.token);
    await expect(assertFlashSolanaTx(build([ata]), OWNER, setup)).resolves.toBeUndefined();
    const jupiter = { programAddress: kit.address(P.jupiterV6), accounts: [], data: new Uint8Array(1) };
    await expect(assertFlashSolanaTx(build([jupiter]), OWNER, setup)).rejects.toThrow(/program it shouldn't/);
  });

  it("lowers Flash's unlimited delegation to what the order spends, then passes the check", async () => {
    const setup = { kind: "setup" as const, mint: USDC, maxAmount: 25_000_000n };
    const unlimited = build([...computeBudgetInstructions(20_000), approve(ownUsdc, 0xffff_ffff_ffff_ffffn)]);
    await expect(assertFlashSolanaTx(unlimited, OWNER, setup)).rejects.toThrow(/unlimited access/);
    const capped = capFlashDelegation(unlimited, OWNER, 25_000_000n);
    const { decodeTransaction } = await import("../src/solana");
    const ix = decodeTransaction(capped).instructions.find((i) => i.data[0] === 4)!;
    expect(new DataView(ix.data.buffer, ix.data.byteOffset).getBigUint64(1, true)).toBe(25_500_000n);
    await expect(assertFlashSolanaTx(capped, OWNER, setup)).resolves.toBeUndefined();
    // Nothing else in the transaction changes.
    expect(decodeTransaction(capped).instructions.length).toBe(decodeTransaction(unlimited).instructions.length);
    expect(capFlashDelegation(capped, OWNER, 25_000_000n)).toBe(capped);
  });

  it("leaves a transaction someone already signed alone", async () => {
    const { decodeTransaction, encodeTransaction } = await import("../src/solana");
    const tx = decodeTransaction(build([approve(ownUsdc, 0xffff_ffff_ffff_ffffn)]));
    tx.signatures[0] = new Uint8Array(64).fill(7);
    const signed = encodeTransaction(tx);
    expect(capFlashDelegation(signed, OWNER, 25_000_000n)).toBe(signed);
  });

  it("holds a delegation folded into setup to the same limits as its own step", async () => {
    const setup = { kind: "setup" as const, mint: USDC, maxAmount: 25_000_000n };
    const ata = createAtaIdempotentInstruction(FLASH_PAYER, ownUsdc, OWNER, USDC, P.token);
    await expect(assertFlashSolanaTx(build([ata, approve(ownUsdc, 25_000_000n)]), OWNER, setup)).resolves.toBeUndefined();
    await expect(assertFlashSolanaTx(build([ata, approve(ownUsdc, 30_000_000n)]), OWNER, setup)).rejects.toThrow(/more than this order spends/);
    // What Flash actually sends today: a delegation of the largest possible amount.
    await expect(assertFlashSolanaTx(build([ata, approve(ownUsdc, 0xffff_ffff_ffff_ffffn)]), OWNER, setup)).rejects.toThrow(/unlimited access/);
    const other = await associatedTokenAddress(OWNER, "So11111111111111111111111111111111111111112", P.token);
    await expect(assertFlashSolanaTx(build([ata, approve(other, 1n)]), OWNER, setup)).rejects.toThrow(/different token/);
  });
});

describe("Jupiter payer refund", () => {
  const TAKER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const PAYER = "4e1y9WB2DFAxQqGCxuX4zA32fo4XBR1uFM8U5ULQY1sF";
  const STRANGER = "AK9funqez7KXpf5MQb7ygvmPtw7AuukLX84cadtwyccV";
  const transfer = (to: number, lamports: bigint) => {
    const data = new Uint8Array(12);
    const view = new DataView(data.buffer);
    view.setUint32(0, 2, true);
    view.setBigUint64(4, lamports, true);
    return { programId: "11111111111111111111111111111111", accountIndexes: [0, to], data };
  };
  const tx = (...instructions: ReturnType<typeof transfer>[]) =>
    ({ staticAccounts: [TAKER, PAYER, STRANGER], instructions }) as unknown as import("../src/solana").DecodedTransaction;

  it("allows the small repayment Jupiter adds when the app's payer covers fees", async () => {
    const { payerRefundLamports } = await import("../src/providers/jupiter");
    expect(payerRefundLamports(tx(transfer(1, 754_475n)), TAKER, PAYER)).toBe(754_475n);
    expect(payerRefundLamports(tx(transfer(2, 754_475n)), TAKER, PAYER)).toBe(0n);
  });

  it("refuses a repayment over the cap", async () => {
    const { payerRefundLamports } = await import("../src/providers/jupiter");
    expect(() => payerRefundLamports(tx(transfer(1, 6_000_000n), transfer(1, 6_000_000n)), TAKER, PAYER)).toThrow(/more SOL toward fees/);
  });
});
