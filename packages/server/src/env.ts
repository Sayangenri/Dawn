import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { config as loadDotenv } from "dotenv";
import { z } from "zod";

function loadRootEnv() {
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, ".env");
    if (existsSync(candidate)) {
      loadDotenv({ path: candidate, quiet: true });
      return;
    }
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}
loadRootEnv();

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_ORIGIN: z.string().default("http://localhost:3100"),
  API_PORT: z.coerce.number().default(4100),
  LOG_LEVEL: z.string().default("info"),

  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),

  AUTH_MODE: z.enum(["privy", "dev"]).default("privy"),
  TRADING_MODE: z.enum(["live", "paper"]).default("live"),
  DEV_JWT_SECRET: optional,

  PRIVY_APP_ID: optional,
  PRIVY_APP_SECRET: optional,
  PRIVY_JWT_VERIFICATION_KEY: optional,
  PRIVY_AUTHORIZATION_KEY: optional,
  PRIVY_SIGNER_ID: optional,
  PRIVY_POLICY_IDS: optional,
  PRIVY_SOLANA_POLICY_IDS: optional,

  FLASH_API_KEY: optional,
  /**
   * The app's fee on every trade, in basis points. Flash takes it as its integrator fee. Jupiter takes it as a
   * referral fee, which it only accepts between 50 and 255 bps (and keeps 20% of), so outside that range Jupiter
   * trades carry no app fee.
   */
  FLASH_INTEGRATOR_FEE_BPS: z.coerce.number().min(0).max(1000).default(50),
  /** Set to 0.005 once a fee wallet is set up at portal.li.fi. Until then LI.FI is only a last resort. */
  LIFI_FEE: optional,
  LIFI_API_KEY: optional,

  /** Jupiter's API key (portal.jup.ag). Without one, swaps use the keyless lite host, which is heavily rate limited. */
  JUPITER_API_KEY: optional,
  /** What the Jupiter key allows, per process. The free tier is about 30 a minute; raise this on a paid plan. */
  JUPITER_REQUESTS_PER_MINUTE: z.coerce.number().min(1).default(24),
  /** Jupiter referral account that collects the app fee. Its fee token accounts (USDC, SOL) must be initialised first. */
  JUPITER_REFERRAL_ACCOUNT: optional,
  /**
   * Co-signs Jupiter swaps as the fee payer, so users never need SOL to trade. Keep only SOL in it. Falls back to
   * GAS_TOPUP_SOLANA_PRIVATE_KEY. Base58, or the JSON byte array Solana tools export.
   */
  SOLANA_FEE_PAYER_PRIVATE_KEY: optional,
  /** Most SOL the fee payer spends on one user's swaps in a day (fees plus new token accounts' rent), in lamports. */
  SOLANA_PAYER_DAILY_LAMPORTS_PER_USER: z.coerce.number().int().min(0).default(20_000_000),
  /** Most SOL the fee payer may lose on a single swap, checked by simulation before it signs, in lamports. */
  SOLANA_PAYER_MAX_LAMPORTS_PER_TX: z.coerce.number().int().min(0).default(6_000_000),

  /** Pacifica builder code, if the app has one approved: users approve it once and pay its fee on each order. */
  PACIFICA_BUILDER_CODE: optional,
  /** The builder fee each user approves, as a fraction (0.0005 is 5 bps). */
  PACIFICA_BUILDER_FEE_RATE: z.string().regex(/^0?\.\d+$/).default("0.0005"),

  /** Pyth Hermes, for share prices. Pyth now requires a key for prices; without one, share prices come from Pacifica's oracle. */
  PYTH_HERMES_URL: z.string().default("https://hermes.pyth.network"),
  PYTH_API_KEY: optional,
  LIFI_INTEGRATOR: z.string().default("dawn-markets"),
  COINGECKO_API_KEY: optional,
  COINGECKO_PLAN: z.enum(["demo", "pro"]).default("demo"),
  /** The key's monthly call credit, spread over the days. Defaults to 10,000 on demo and 100,000 on pro. */
  COINGECKO_MONTHLY_CALLS: optional.transform((v) => {
    const n = Number(v);
    return v && Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  }),

  ARC_RPC_URL: z.string().default("https://rpc.mainnet.arc.io"),
  ROBINHOOD_RPC_URL: optional,
  BASE_RPC_URL: optional,
  ARBITRUM_RPC_URL: optional,
  ETHEREUM_RPC_URL: optional,
  BSC_RPC_URL: optional,
  HYPEREVM_RPC_URL: optional,
  SOLANA_RPC_URL: optional,

  /** Funds small native top-ups on EVM chains, so a first sell of an EVM token can be approved. Leave unset to disable. */
  GAS_TOPUP_PRIVATE_KEY: optional,
  /**
   * The Solana gas vault: sends a little SOL to wallets for the transactions the fee payer doesn't co-sign
   * (lending, perps deposits, withdrawals). Base58, or the JSON byte array that Solana tools export.
   */
  GAS_TOPUP_SOLANA_PRIVATE_KEY: optional,

  /** Pays gas for users through Pimlico's paymaster. While unset, every step falls back to the old path. */
  PIMLICO_API_KEY: optional,
  /** Optional spending limits, set up in Pimlico's dashboard. */
  PIMLICO_SPONSORSHIP_POLICY_ID: optional,

  /** Reads the X tracker's accounts through TwitterAPI.io, billed per post read. While unset, that tab says it isn't connected. */
  TWITTERAPI_IO_KEY: optional,
  /** One gateway for every AI agent's model, so agents can run on any provider or open-source model. */
  OPENROUTER_API_KEY: optional,
  /** Stops agents thinking for the day once their model bills reach this, across all of them. */
  AGENT_DAILY_BUDGET_USD: z.coerce.number().min(0).default(10),
  /** Seconds between X tracker requests. Lower is fresher and costs more. Free accounts are limited to one every 5 seconds. */
  X_TRACKER_INTERVAL_SECONDS: z.coerce.number().min(5).default(20),

  /**
   * Writes proofs (thesis anchors, position history, reputation) as SPL Memos on Solana. While unset, nothing is
   * anchored. Use a dedicated key: its memo history is the public record. Base58 or a JSON byte array.
   */
  ANCHOR_RELAYER_SOLANA_PRIVATE_KEY: optional,

  VAPID_PUBLIC_KEY: optional,
  VAPID_PRIVATE_KEY: optional,
  VAPID_SUBJECT: z.string().default("mailto:hello@example.com"),

  /** Comma-separated ISO country codes. Empty means nothing is blocked. */
  GEO_BLOCKED_COUNTRIES: z.string().default("CU,IR,KP,SY,RU,BY"),
  ADMIN_TOKEN: optional,
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;

export function env(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment:\n${issues}`);
  }
  assertSafeForProduction(parsed.data);
  cached = parsed.data;
  return cached;
}

/** Test-only: drops the cached env so a test can change process.env. */
export function resetEnvForTests() {
  cached = undefined;
}

/**
 * Dev login and paper fills exist so the app runs without third-party keys. Neither may reach
 * production, so the process refuses to boot rather than warn.
 */
/** The browser origins allowed to call the API, from the comma-separated APP_ORIGIN (e.g. the site's own domain plus www). */
export function appOrigins(e: Env = env()): string[] {
  const listed = e.APP_ORIGIN.split(",")
    .map((o) => o.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  if (e.NODE_ENV === "production") return listed;
  // Locally, localhost and 127.0.0.1 are different origins to the browser but the same machine,
  // so allow whichever one the site was opened on.
  const twins = listed.flatMap((o) =>
    o.includes("//localhost") ? [o.replace("//localhost", "//127.0.0.1")] : o.includes("//127.0.0.1") ? [o.replace("//127.0.0.1", "//localhost")] : [],
  );
  return [...new Set([...listed, ...twins])];
}

export function assertSafeForProduction(e: Env) {
  if (e.NODE_ENV !== "production") return;
  const problems: string[] = [];
  if (e.AUTH_MODE === "dev") problems.push("AUTH_MODE=dev is not allowed in production");
  if (e.TRADING_MODE === "paper") problems.push("TRADING_MODE=paper is not allowed in production");
  if (!e.PRIVY_APP_ID || !e.PRIVY_APP_SECRET) problems.push("PRIVY_APP_ID and PRIVY_APP_SECRET are required");
  if (!e.FLASH_API_KEY) problems.push("FLASH_API_KEY is required");
  // The public Solana RPC rate-limits hard enough to fail trades under any real load.
  if (!e.SOLANA_RPC_URL) problems.push("SOLANA_RPC_URL is required (a dedicated RPC, not the public endpoint)");
  const origins = appOrigins(e);
  if (!origins.length || origins.some((o) => !o.startsWith("https://"))) problems.push("APP_ORIGIN must be https");
  if (problems.length) throw new Error(`Refusing to start:\n  ${problems.join("\n  ")}`);
}

export function rootPath(...parts: string[]): string {
  return resolve(process.cwd(), ...parts);
}
