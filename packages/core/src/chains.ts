export type ChainKey =
  | "arc"
  | "robinhood"
  | "base"
  | "arbitrum"
  | "ethereum"
  | "bsc"
  | "hyperevm"
  | "solana";

export type ChainType = "evm" | "solana";

export interface ChainInfo {
  key: ChainKey;
  name: string;
  shortName: string;
  type: ChainType;
  /** EVM chain id, or null on Solana. */
  chainId: number | null;
  /** LI.FI's numeric id (differs from chainId on Solana). */
  lifiId: number;
  /** Slug in the Flash API. */
  flashSlug: string;
  /** Network slug in GeckoTerminal. */
  geckoSlug: string;
  /** Chain slug in DexScreener. */
  dexSlug: string;
  explorer: string;
  explorerTxPath: string;
  explorerTokenPath: string;
  nativeSymbol: string;
  /** Canonical USDC on this chain. */
  usdc: string | null;
  usdcDecimals: number;
  /** Privy app-pays gas sponsorship covers this chain (per Privy's network list). */
  privySponsored: boolean;
  /** Small native amount the server can top up when sponsorship is unavailable, in wei. */
  gasTopupWei: string | null;
  defaultRpc: string;
  accent: string;
}

/** Arc's USDC precompile. Arc is one more chain to trade on; it isn't where balances live. */
export const ARC_USDC = "0x3600000000000000000000000000000000000000";
export const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
/** DefinitiveFlashAllowance: what an EVM token is approved to before Flash can sell it. Same address on every EVM chain Flash serves. */
export const FLASH_ALLOWANCE = "0x5d00000873b6BF41539e6f5365B0Ff7d3c368f78";
export const EVM_NATIVE_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

/** Circle's USDC mint on Solana (classic SPL Token program, 6 decimals). */
export const SOLANA_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Wrapped SOL. Swaps and price feeds name native SOL by this mint. */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const LAMPORTS_PER_SOL = 1_000_000_000n;

/**
 * Where every account's USDC lives: buys spend from here and sales pay out here, whatever chain the token is
 * on. Same-chain Solana trades settle in one transaction; tokens on other chains go through Flash (or LI.FI)
 * with Solana USDC on the other side.
 */
export const HOME_CHAIN = "solana" as const;
export const HOME_USDC = SOLANA_USDC;
export const HOME_USDC_DECIMALS = 6;
/** Where proofs (thesis anchors, position history, reputation) are written: SPL Memo transactions on Solana. */
export const PROOF_CHAIN = "solana" as const;
/** Solana mainnet as Privy and WalletConnect name it. */
export const SOLANA_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

/**
 * Programs the app's Solana transactions touch, read off live mainnet transactions on 2026-12-09.
 * The signer policy allows exactly these, so a new venue means a new entry here and a new policy.
 */
export const SOLANA_PROGRAMS = {
  system: "11111111111111111111111111111111",
  computeBudget: "ComputeBudget111111111111111111111111111111",
  token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  token2022: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
  associatedToken: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
  memo: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  /** Address lookup tables. Kamino creates one for a wallet's first deposit, to fit its transactions; it holds no funds. */
  addressLookupTable: "AddressLookupTab1e1111111111111111111111111",
  /** Jupiter's aggregator (Metis routes). */
  jupiterV6: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4",
  /** JupiterZ, Jupiter's RFQ settlement: market makers fill and pay the network fee. */
  jupiterZ: "61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH",
  /** Jupiter Lend (Earn). */
  jupiterLend: "jup3YeL8QhtSx1e253b2FDvsMNC87fDrgQZivbrndc9",
  kaminoLend: "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD",
  kaminoFarms: "FarmsPZpWu9i7Kky8tPN37rs2TpmMrAZrC7S7vJa91Hr",
  /** Pacifica's deposit program; trading itself is signed messages, not transactions. */
  pacifica: "PCFA5iYgmqK6MqPhWNKg7Yv7auX7VZ4Cx7T1eJyrAMH",
} as const;

/**
 * Flash can't bridge some tokens directly, like Robinhood's stock tokens. These trade through a stablecoin
 * on their own chain that Flash can bridge. USDG is the one NVDA's main Uniswap pool pairs with.
 */
export const TWO_STEP_CONNECTORS: Partial<Record<ChainKey, { address: string; symbol: string; name: string; decimals: number }>> = {
  robinhood: { address: "0x5fc5360d0400a0fd4f2af552add042d716f1d168", symbol: "USDG", name: "Global Dollar", decimals: 6 },
};

export const CHAINS: Record<ChainKey, ChainInfo> = {
  arc: {
    key: "arc",
    name: "Arc",
    shortName: "ARC",
    type: "evm",
    chainId: 5042,
    lifiId: 5042,
    flashSlug: "arc",
    geckoSlug: "arc",
    dexSlug: "arc",
    explorer: "https://explorer.arc.io",
    explorerTxPath: "/tx/",
    explorerTokenPath: "/token/",
    nativeSymbol: "USDC",
    usdc: ARC_USDC,
    usdcDecimals: 6,
    privySponsored: false,
    gasTopupWei: null,
    defaultRpc: "https://rpc.mainnet.arc.io",
    accent: "#5B8DEF",
  },
  robinhood: {
    key: "robinhood",
    name: "Robinhood Chain",
    shortName: "HOOD",
    type: "evm",
    chainId: 4663,
    lifiId: 4663,
    flashSlug: "robinhood",
    geckoSlug: "robinhood",
    dexSlug: "robinhood",
    explorer: "https://robinhoodchain.blockscout.com",
    explorerTxPath: "/tx/",
    explorerTokenPath: "/token/",
    nativeSymbol: "ETH",
    usdc: null,
    usdcDecimals: 6,
    privySponsored: false,
    gasTopupWei: "60000000000000",
    defaultRpc: "https://rpc.mainnet.chain.robinhood.com",
    accent: "#C4F24A",
  },
  base: {
    key: "base",
    name: "Base",
    shortName: "BASE",
    type: "evm",
    chainId: 8453,
    lifiId: 8453,
    flashSlug: "base",
    geckoSlug: "base",
    dexSlug: "base",
    explorer: "https://basescan.org",
    explorerTxPath: "/tx/",
    explorerTokenPath: "/token/",
    nativeSymbol: "ETH",
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    usdcDecimals: 6,
    privySponsored: false,
    gasTopupWei: "20000000000000",
    defaultRpc: "https://mainnet.base.org",
    accent: "#3B7BFF",
  },
  arbitrum: {
    key: "arbitrum",
    name: "Arbitrum",
    shortName: "ARB",
    type: "evm",
    chainId: 42161,
    lifiId: 42161,
    flashSlug: "arbitrum",
    geckoSlug: "arbitrum",
    dexSlug: "arbitrum",
    explorer: "https://arbiscan.io",
    explorerTxPath: "/tx/",
    explorerTokenPath: "/token/",
    nativeSymbol: "ETH",
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    usdcDecimals: 6,
    privySponsored: false,
    gasTopupWei: "20000000000000",
    defaultRpc: "https://arb1.arbitrum.io/rpc",
    accent: "#3AA6E8",
  },
  ethereum: {
    key: "ethereum",
    name: "Ethereum",
    shortName: "ETH",
    type: "evm",
    chainId: 1,
    lifiId: 1,
    flashSlug: "ethereum",
    geckoSlug: "eth",
    dexSlug: "ethereum",
    explorer: "https://etherscan.io",
    explorerTxPath: "/tx/",
    explorerTokenPath: "/token/",
    nativeSymbol: "ETH",
    usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    usdcDecimals: 6,
    privySponsored: false,
    gasTopupWei: "400000000000000",
    defaultRpc: "https://ethereum-rpc.publicnode.com",
    accent: "#8A92B2",
  },
  bsc: {
    key: "bsc",
    name: "BNB Chain",
    shortName: "BNB",
    type: "evm",
    chainId: 56,
    lifiId: 56,
    flashSlug: "bsc",
    geckoSlug: "bsc",
    dexSlug: "bsc",
    explorer: "https://bscscan.com",
    explorerTxPath: "/tx/",
    explorerTokenPath: "/token/",
    nativeSymbol: "BNB",
    usdc: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d",
    usdcDecimals: 18,
    privySponsored: false,
    gasTopupWei: "60000000000000",
    defaultRpc: "https://bsc-dataseed.bnbchain.org",
    accent: "#F0B90B",
  },
  hyperevm: {
    key: "hyperevm",
    name: "HyperEVM",
    shortName: "HYPE",
    type: "evm",
    chainId: 999,
    lifiId: 999,
    flashSlug: "hyperevm",
    geckoSlug: "hyperevm",
    dexSlug: "hyperevm",
    explorer: "https://hyperevmscan.io",
    explorerTxPath: "/tx/",
    explorerTokenPath: "/token/",
    nativeSymbol: "HYPE",
    usdc: null,
    usdcDecimals: 6,
    privySponsored: false,
    gasTopupWei: "2000000000000000",
    defaultRpc: "https://rpc.hyperliquid.xyz/evm",
    accent: "#50E3C2",
  },
  solana: {
    key: "solana",
    name: "Solana",
    shortName: "SOL",
    type: "solana",
    chainId: null,
    lifiId: 1151111081099710,
    flashSlug: "solana",
    geckoSlug: "solana",
    dexSlug: "solana",
    explorer: "https://solscan.io",
    explorerTxPath: "/tx/",
    explorerTokenPath: "/token/",
    nativeSymbol: "SOL",
    usdc: SOLANA_USDC,
    usdcDecimals: 6,
    privySponsored: true,
    gasTopupWei: null,
    defaultRpc: "https://api.mainnet-beta.solana.com",
    accent: "#FFB547",
  },
};

export const CHAIN_KEYS = Object.keys(CHAINS) as ChainKey[];

export function isChainKey(value: string): value is ChainKey {
  return value in CHAINS;
}

export function chainByDexSlug(slug: string): ChainInfo | undefined {
  return Object.values(CHAINS).find((c) => c.dexSlug === slug);
}

export function chainByGeckoSlug(slug: string): ChainInfo | undefined {
  return Object.values(CHAINS).find((c) => c.geckoSlug === slug);
}

export function chainByFlashSlug(slug: string): ChainInfo | undefined {
  return Object.values(CHAINS).find((c) => c.flashSlug === slug);
}

/** Home first, then the rest in their listed order: the order chain pickers and filters show. */
export const CHAIN_DISPLAY_ORDER: ChainKey[] = [HOME_CHAIN, ...(Object.keys(CHAINS) as ChainKey[]).filter((k) => k !== HOME_CHAIN)];

export function isHomeChain(chain: ChainKey): boolean {
  return chain === HOME_CHAIN;
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Base58 public key shape. It doesn't prove the key is on the curve, which only matters for wallets, not mints. */
export function isSolanaAddress(value: string): boolean {
  return SOLANA_ADDRESS.test(value);
}

export function isValidAddress(chain: ChainKey, address: string): boolean {
  return CHAINS[chain].type === "evm" ? EVM_ADDRESS.test(address) : SOLANA_ADDRESS.test(address);
}

/** EVM addresses are case-insensitive so we key them lowercase; Solana addresses are case-sensitive. */
export function normalizeAddress(chain: ChainKey, address: string): string {
  return CHAINS[chain].type === "evm" ? address.toLowerCase() : address;
}

export function tokenKey(chain: ChainKey, address: string): string {
  return `${chain}:${normalizeAddress(chain, address)}`;
}

export function explorerTxUrl(chain: ChainKey, hash: string): string {
  const c = CHAINS[chain];
  return `${c.explorer}${c.explorerTxPath}${hash}`;
}

export function explorerTokenUrl(chain: ChainKey, address: string): string {
  const c = CHAINS[chain];
  return `${c.explorer}${c.explorerTokenPath}${address}`;
}
