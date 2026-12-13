/**
 * Tests every key in .env against its real service.
 *   pnpm keys:check
 *
 * Read-only: nothing is signed, sent or created, and no funds move. Key values are never printed,
 * and anything a service sends back is scrubbed of them before it's shown.
 */
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { CHAINS, JUPITER_LEND, KAMINO, PACIFICA, SOLANA_USDC, type ChainKey } from "@firstlight/core";
import { PrivyClient } from "@privy-io/node";
import { privateKeyToAddress } from "viem/accounts";
import webpush from "web-push";
import { appOrigins, env } from "../src/env";
import { fetchJson, HttpError } from "../src/http";
import { fetchTokenInfo, GeckoBusyError, geckoPlan, trendingPools } from "../src/market/geckoterminal";
import { evmClient } from "../src/onchain";
import { flashProvider } from "../src/providers/flash";
import { jupiterProvider } from "../src/providers/jupiter";
import { lifiProvider } from "../src/providers/lifi";
import type { RouteRequest } from "../src/providers/types";
import { closeRedis } from "../src/redis";
import { lamportsOf, solanaKeyAddress, solanaRpc } from "../src/solana";
import { normalizePrivateKey } from "../src/trading/signer";

type State = "ok" | "warn" | "fail" | "missing";

const LABEL: Record<State, string> = { ok: "OK     ", warn: "WARN   ", fail: "FAIL   ", missing: "not set" };

const e = env();

const SECRETS = [
  e.PRIVY_APP_SECRET,
  e.PRIVY_AUTHORIZATION_KEY,
  e.PRIVY_JWT_VERIFICATION_KEY,
  e.FLASH_API_KEY,
  e.LIFI_API_KEY,
  e.JUPITER_API_KEY,
  e.PYTH_API_KEY,
  e.COINGECKO_API_KEY,
  e.GAS_TOPUP_PRIVATE_KEY,
  e.GAS_TOPUP_SOLANA_PRIVATE_KEY,
  e.SOLANA_FEE_PAYER_PRIVATE_KEY,
  e.ANCHOR_RELAYER_SOLANA_PRIVATE_KEY,
  e.PIMLICO_API_KEY,
  e.OPENROUTER_API_KEY,
  e.TWITTERAPI_IO_KEY,
  e.VAPID_PRIVATE_KEY,
  e.DEV_JWT_SECRET,
  e.ADMIN_TOKEN,
  e.PIMLICO_SPONSORSHIP_POLICY_ID,
  // RPC providers put the key in the URL's path or query, so the whole URL is a secret.
  e.SOLANA_RPC_URL,
  e.ARC_RPC_URL,
  e.ROBINHOOD_RPC_URL,
  e.BASE_RPC_URL,
  e.ARBITRUM_RPC_URL,
  e.ETHEREUM_RPC_URL,
  e.BSC_RPC_URL,
  e.HYPEREVM_RPC_URL,
  e.DATABASE_URL,
  e.REDIS_URL,
].filter((v): v is string => !!v);

/**
 * Hides every configured secret, then cuts any URL that's left down to its host: libraries like viem put the
 * request URL, key and all, into their error messages.
 */
function scrub(text: string): string {
  const hidden = SECRETS.reduce((out, secret) => out.split(secret).join("[hidden]"), text);
  return hidden.replace(/\b((?:https?|wss?|postgres(?:ql)?|rediss?):\/\/)(?:[^@\s/]*@)?([^/\s?#]+)[^\s]*/gi, "$1$2/…");
}

let failures = 0;

function line(state: State, name: string, detail: string) {
  if (state === "fail") failures++;
  console.log(`  ${LABEL[state]}  ${name.padEnd(26)} ${scrub(detail)}`);
}

function section(title: string) {
  console.log(`\n${title}`);
}

function reason(err: unknown): string {
  if (err instanceof HttpError) return `HTTP ${err.status}`;
  // The first line says what went wrong. Libraries add the request details (URL, body) on the lines after it.
  return err instanceof Error ? (err.message.split("\n")[0] ?? "").slice(0, 140) : "unknown error";
}

/** Hash of the shared key in Flash's docs, so it can be recognized without storing it here. */
const FLASH_DOCS_KEY_SHA256 = "60e0e493178ca75739cc05aafc54d47a5efc2578fa3a8c1857b97d8ef6a38f17";

const BURN = "0x000000000000000000000000000000000000dEaD";
/** Solana's incinerator: a real address nobody can sign for, so quotes have a wallet to name. */
const SOLANA_BURN = "1nc1nerator11111111111111111111111111111111";
const BASE_WETH = "0x4200000000000000000000000000000000000006";
const WSOL = "So11111111111111111111111111111111111111112";
/** Mainnet's genesis hash: an RPC that answers with anything else is pointed at devnet or testnet. */
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

const sampleBuy = (over: Partial<RouteRequest>): RouteRequest => ({
  side: "buy",
  chain: "base",
  address: BASE_WETH,
  decimals: 18,
  usdcIn: "1",
  evmAddress: BURN,
  solanaAddress: SOLANA_BURN,
  priceUsd: "2400",
  notionalUsd: "1",
  ...over,
});

const sol = (lamports: bigint) => (Number(lamports) / 1e9).toFixed(4);

async function checkMarketData() {
  section("Market data");
  const plan = geckoPlan();
  const name = `CoinGecko (${plan} plan)`;
  if (!e.COINGECKO_API_KEY) {
    line("missing", "CoinGecko", "Keyless: about 5 calls a minute, so charts and lists lag. A free Demo key fixes this.");
  } else {
    try {
      const pools = await trendingPools("solana");
      line("ok", name, `${pools.length} trending Solana tokens`);
      const info = await fetchTokenInfo("solana", WSOL).catch(() => null);
      if (info) line("ok", "  holder data", `${info.holderCount ?? "?"} holders, top 10 hold ${info.top10Pct ?? "?"}%`);
      else line("warn", "  holder data", "Not available on this plan, so holder risk flags won't show.");
    } catch (err) {
      if (err instanceof GeckoBusyError) line("warn", name, "Rate limited right now. Run this again in a minute.");
      else line("fail", name, `${reason(err)}. If this is a paid key, set COINGECKO_PLAN=pro. If it's free, use demo.`);
    }
  }
  try {
    const genesis = await solanaRpc<string>("getGenesisHash", []);
    if (genesis !== MAINNET_GENESIS) line("fail", "Solana RPC", "Answers, but isn't Solana mainnet. Every trade settles on mainnet.");
    else if (!e.SOLANA_RPC_URL || e.SOLANA_RPC_URL === CHAINS.solana.defaultRpc) line("warn", "Solana RPC", "Public endpoint works, but it rate-limits hard and can't take production load.");
    else line("ok", "Solana RPC", "Private mainnet endpoint");
  } catch (err) {
    line("fail", "Solana RPC", reason(err));
  }
  if (!e.PYTH_API_KEY) line("missing", "Pyth Hermes", "Keyless Hermes works but is rate limited. Stock prices fall back to it.");
  try {
    const res = await fetchJson<unknown[]>(`${e.PYTH_HERMES_URL}/v2/price_feeds?query=AAPL&asset_type=equity`, { timeoutMs: 6_000 });
    line("ok", "Pyth Hermes", `${res.length} AAPL equity feeds found`);
  } catch (err) {
    line("warn", "Pyth Hermes", `${reason(err)}. Stock prices and market hours lean on it.`);
  }
  const optional: Array<[ChainKey, string | undefined]> = [
    ["arc", e.ARC_RPC_URL],
    ["robinhood", e.ROBINHOOD_RPC_URL],
    ["base", e.BASE_RPC_URL],
    ["arbitrum", e.ARBITRUM_RPC_URL],
    ["ethereum", e.ETHEREUM_RPC_URL],
    ["bsc", e.BSC_RPC_URL],
    ["hyperevm", e.HYPEREVM_RPC_URL],
  ];
  for (const [chain, url] of optional) {
    if (!url) continue;
    try {
      const chainId = await evmClient(chain).getChainId();
      if (chainId === CHAINS[chain].chainId) line("ok", `${CHAINS[chain].name} RPC`, `chain ${chainId}`);
      else line("fail", `${CHAINS[chain].name} RPC`, `Answered as chain ${chainId}, expected ${CHAINS[chain].chainId}.`);
    } catch (err) {
      line("fail", `${CHAINS[chain].name} RPC`, reason(err));
    }
  }
}

async function checkRouting() {
  section("Trade routing (quotes only)");
  try {
    const started = Date.now();
    const quote = await jupiterProvider.quote(sampleBuy({ chain: "solana", address: WSOL, decimals: 9, priceUsd: "150" }));
    line(e.JUPITER_API_KEY ? "ok" : "warn", e.JUPITER_API_KEY ? "Jupiter (your key)" : "Jupiter (keyless)", `$1 USDC quotes ${Number(quote.expectedOut).toFixed(6)} SOL in ${Date.now() - started}ms${e.JUPITER_API_KEY ? "" : ". Keyless is rate limited; set JUPITER_API_KEY before launch."}`);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 0;
    line(status === 401 || status === 403 ? "fail" : "warn", "Jupiter", status === 401 || status === 403 ? `Key rejected (HTTP ${status}).` : reason(err));
  }
  if (!e.FLASH_API_KEY) {
    line("missing", "Flash", "Other chains fall back to LI.FI only. Solana tokens still route through Jupiter.");
  } else {
    const isDocsKey = createHash("sha256").update(e.FLASH_API_KEY).digest("hex") === FLASH_DOCS_KEY_SHA256;
    try {
      const started = Date.now();
      await flashProvider.quote(sampleBuy({}));
      const detail = `$1 Solana USDC to Base WETH quoted in ${Date.now() - started}ms`;
      if (isDocsKey) line("warn", "Flash", `Works, but this is the shared key from Flash's docs. Get your own: it's rate limited. ${detail}`);
      else line("ok", "Flash", detail);
    } catch (err) {
      line("fail", "Flash", reason(err));
    }
  }
  try {
    // LI.FI's routes have a minimum above $1, so this uses a size it can actually serve.
    await lifiProvider.quote(sampleBuy({ usdcIn: "5", notionalUsd: "5" }));
    line("ok", e.LIFI_API_KEY ? "LI.FI (your key)" : "LI.FI (no key needed)", "Cross-chain fallback quoted");
  } catch (err) {
    line(e.LIFI_API_KEY ? "fail" : "warn", "LI.FI", reason(err));
  }
  if (!e.PIMLICO_API_KEY) {
    line("missing", "Pimlico", "Sells of tokens on other EVM chains aren't gasless, so they need the EVM gas wallet funded.");
  } else {
    try {
      const res = await fetchJson<{ result?: unknown; error?: { message?: string } }>(`https://api.pimlico.io/v2/${CHAINS.base.chainId}/rpc?apikey=${e.PIMLICO_API_KEY}`, {
        method: "POST",
        body: { jsonrpc: "2.0", id: 1, method: "pimlico_getUserOperationGasPrice", params: [] },
        timeoutMs: 8_000,
      });
      if (res.error) line("fail", "Pimlico", res.error.message ?? "The key was refused.");
      else line("ok", "Pimlico", "Key works on Base, for sells of tokens bought on other EVM chains.");
    } catch (err) {
      line("fail", "Pimlico", err instanceof HttpError ? `HTTP ${err.status}. The key may be wrong.` : "Couldn't reach Pimlico.");
    }
  }
}

async function checkVenues() {
  section("Solana venues (read-only)");
  try {
    const info = await fetchJson<{ success?: boolean; data?: Array<{ symbol: string }> }>(`${PACIFICA.api}/info`, { timeoutMs: 8_000 });
    const markets = info.data ?? [];
    if (!markets.length) line("fail", "Pacifica perps", "Answered, but listed no markets.");
    else line("ok", "Pacifica perps", `${markets.length} markets, e.g. ${markets.slice(0, 4).map((m) => m.symbol).join(", ")}`);
  } catch (err) {
    line("fail", "Pacifica perps", `${reason(err)}. Perps can't open or close while Pacifica is unreachable.`);
  }
  if (!e.PACIFICA_BUILDER_CODE) line("missing", "  builder code", "Perps work, but earn the app no fee. Register one with Pacifica and set PACIFICA_BUILDER_CODE.");
  else line("ok", "  builder code", `${e.PACIFICA_BUILDER_CODE}, ${(Number(e.PACIFICA_BUILDER_FEE_RATE) * 10_000).toFixed(1)} bps. Users approve it once, on their first perp.`);
  for (const [name, market] of [["Kamino main", KAMINO.mainMarket], ["Kamino xStocks", KAMINO.xStocksMarket]] as const) {
    try {
      const reserves = await fetchJson<Array<{ reserve: string; liquidityTokenMint?: string }>>(`${KAMINO.api}/kamino-market/${market}/reserves/metrics`, { timeoutMs: 8_000 });
      const usdc = reserves.find((r) => r.liquidityTokenMint === SOLANA_USDC);
      line(usdc ? "ok" : "warn", name, `${reserves.length} reserves${usdc ? ", USDC among them" : ", but no USDC reserve, so it won't be offered"}`);
    } catch (err) {
      line("fail", name, `${reason(err)}. Lending shows the other venues while Kamino is unreachable.`);
    }
  }
  try {
    const tokens = await fetchJson<Array<{ asset?: { address?: string }; address?: string }>>(`${JUPITER_LEND.api}/earn/tokens`, { timeoutMs: 8_000 });
    line("ok", "Jupiter Lend", `${tokens.length} earn vaults`);
  } catch (err) {
    line("fail", "Jupiter Lend", reason(err));
  }
}

function publicKeyBody(key: string): string {
  return key.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
}

async function checkPrivy() {
  section("Login and one-tap signing (Privy)");
  if (!e.PRIVY_APP_ID || !e.PRIVY_APP_SECRET) {
    line("missing", "Privy app", "Dev login stays in use until PRIVY_APP_ID and PRIVY_APP_SECRET are set.");
    if (e.PRIVY_APP_ID || e.PRIVY_APP_SECRET) line("fail", "Privy app", "Only one of the id and secret is set. Both are needed.");
    return;
  }
  const client = new PrivyClient({ appId: e.PRIVY_APP_ID, appSecret: e.PRIVY_APP_SECRET });
  try {
    const settings = await client.apps().getSettings();
    line("ok", "Privy app", `Connected to "${settings.name}"`);
    if (!settings.google_oauth) line("warn", "  Google login", "Off. Turn it on: Dashboard > Login methods.");
    else line("ok", "  Google login", "On");
    for (const origin of appOrigins(e)) {
      const host = new URL(origin).host;
      if (settings.allowed_domains.length && !settings.allowed_domains.some((d) => d.includes(host))) {
        line("warn", "  allowed domains", `${host} isn't listed, so login from this address will be refused.`);
      }
    }
  } catch (err) {
    line("fail", "Privy app", `${reason(err)}. Check the app id and secret.`);
    return;
  }

  if (e.PRIVY_JWT_VERIFICATION_KEY) {
    try {
      createPublicKey(e.PRIVY_JWT_VERIFICATION_KEY.replace(/\\n/g, "\n"));
      line("ok", "JWT verification key", "Valid format");
    } catch {
      line("fail", "JWT verification key", "Can't be parsed. Paste it as one line with \\n between lines, in quotes.");
    }
  }

  if (!e.PRIVY_AUTHORIZATION_KEY || !e.PRIVY_SIGNER_ID) {
    line("missing", "App signer", "One-tap stays off: every trade asks for a wallet confirm.");
    return;
  }
  let derivedPublic: string;
  try {
    const body = e.PRIVY_AUTHORIZATION_KEY.replace(/^wallet-auth:/, "");
    const key = createPrivateKey({ key: Buffer.from(body, "base64"), format: "der", type: "pkcs8" });
    if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1") throw new Error("wrong curve");
    derivedPublic = createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64");
    line("ok", "Authorization key", "Valid P-256 key");
  } catch {
    line("fail", "Authorization key", "Can't be parsed. It should look like wallet-auth:... from the dashboard.");
    return;
  }
  try {
    const quorum = await client.keyQuorums().get(e.PRIVY_SIGNER_ID);
    const member = quorum.authorization_keys.some((k) => publicKeyBody(k.public_key) === derivedPublic);
    if (member) line("ok", "Signer id", "Matches the authorization key");
    else line("fail", "Signer id", "Found, but your authorization key isn't part of it. They came from different keys.");
  } catch (err) {
    line("fail", "Signer id", reason(err));
  }

  const checkPolicies = async (name: string, ids: string | undefined, chainType: string, missing: string) => {
    if (!ids) {
      line("missing", name, missing);
      return;
    }
    for (const id of ids.split(",").map((p) => p.trim()).filter(Boolean)) {
      try {
        const policy = await client.policies().get(id);
        if (policy.chain_type === chainType) line("ok", name, `"${policy.name}", ${policy.rules.length} rules`);
        else line("fail", name, `This policy is for ${policy.chain_type}, expected ${chainType}.`);
      } catch (err) {
        line("fail", name, reason(err));
      }
    }
  };
  await checkPolicies("Solana signer policy", e.PRIVY_SOLANA_POLICY_IDS, "solana", "One-tap stays off until this is set: trades, perps and lending settle on Solana. Create it with: pnpm privy:policy");
  await checkPolicies("EVM signer policy", e.PRIVY_POLICY_IDS, "ethereum", "Tokens bought on other chains will ask for a wallet confirm to sell. Create it with: pnpm privy:policy");
}

async function checkSolanaKey(name: string, secret: string | undefined, missing: string, minSol: number, use: string) {
  if (!secret) {
    line("missing", name, missing);
    return;
  }
  let address: string;
  try {
    address = await solanaKeyAddress(secret);
  } catch {
    line("fail", name, "Not a valid Solana secret key. Use the 64-byte keypair as base58 or a JSON byte array.");
    return;
  }
  try {
    const balance = await lamportsOf(address);
    const enough = Number(balance) / 1e9 >= minSol;
    line(enough ? "ok" : "warn", name, `${address}, ${sol(balance)} SOL. ${enough ? use : `Fund it with at least ${minSol} SOL: ${use.toLowerCase()}`}`);
  } catch (err) {
    line("warn", name, `${address}, balance unknown (${reason(err)}).`);
  }
}

async function checkOther() {
  section("Solana keys the server holds");
  await checkSolanaKey("Fee payer", e.SOLANA_FEE_PAYER_PRIVATE_KEY, "Users pay their own Solana fees, so a wallet with no SOL can't trade until it's topped up.", 0.5, "It co-signs as fee payer, so users don't need SOL to swap.");
  await checkSolanaKey("SOL top-up wallet", e.GAS_TOPUP_SOLANA_PRIVATE_KEY, "Lending and perp deposits pay their own fees and rent. Without this, a wallet with no SOL can't do them.", 0.5, "It tops wallets up with SOL for fees and rent.");
  await checkSolanaKey("Proof relayer", e.ANCHOR_RELAYER_SOLANA_PRIVATE_KEY, "Theses, positions and reputation aren't written on-chain, so profiles show no proof.", 0.05, "It writes thesis, position and reputation memos.");

  section("Other");
  if (!e.VAPID_PUBLIC_KEY || !e.VAPID_PRIVATE_KEY) {
    line("missing", "Web push", "Push notifications stay off. Generate keys with: pnpm exec web-push generate-vapid-keys");
  } else {
    try {
      webpush.setVapidDetails(e.VAPID_SUBJECT, e.VAPID_PUBLIC_KEY, e.VAPID_PRIVATE_KEY);
      if (e.VAPID_SUBJECT.includes("example.com")) line("warn", "Web push", "Keys are valid. Put a real contact in VAPID_SUBJECT before launch.");
      else line("ok", "Web push", "Keys are valid");
    } catch (err) {
      line("fail", "Web push", reason(err));
    }
  }
  if (!e.GAS_TOPUP_PRIVATE_KEY) {
    line("missing", "EVM gas wallet", "Optional. Sells of tokens on EVM chains Pimlico can't sponsor need it.");
  } else {
    try {
      line("ok", "EVM gas wallet", `Address ${privateKeyToAddress(normalizePrivateKey(e.GAS_TOPUP_PRIVATE_KEY))}. Keep a little gas on each EVM chain you trade.`);
    } catch {
      line("fail", "EVM gas wallet", "Not a valid private key.");
    }
  }
}

function summary() {
  section("Where this leaves you");
  const hasPrivy = !!(e.PRIVY_APP_ID && e.PRIVY_APP_SECRET);
  const login = e.AUTH_MODE === "privy" ? "real Privy login" : "stand-in dev login";
  const fills = e.TRADING_MODE === "live" ? "REAL TRADES WITH REAL FUNDS" : "simulated fills, no real funds";
  console.log(`  Running with: ${login}, ${fills}.`);
  if (hasPrivy && e.AUTH_MODE === "dev") {
    console.log("  Next: set AUTH_MODE=privy in .env for real Google login. Fills stay simulated.");
  }
  if (e.AUTH_MODE === "privy" && e.TRADING_MODE === "paper" && !failures) {
    console.log("  Real money only starts when TRADING_MODE=live. Follow the $1-2 test in docs/GO_LIVE.md first.");
  }
  if (failures) console.log(`\n  ${failures} check${failures === 1 ? "" : "s"} failed. Fix those and run this again.`);
  else console.log("\n  No failures. Restart the API and workers so they pick up any new values.");
}

async function main() {
  console.log("Key check. Read-only: nothing is signed or sent, and key values are never printed.");
  await checkMarketData();
  await checkRouting();
  await checkVenues();
  await checkPrivy();
  await checkOther();
  summary();
}

main()
  .catch((err) => {
    failures++;
    console.error(scrub(err instanceof Error ? err.message : String(err)));
  })
  .finally(async () => {
    await closeRedis().catch(() => {});
    process.exit(failures ? 1 : 0);
  });
