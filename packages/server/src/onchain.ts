import { CHAINS, SOLANA_PROGRAMS, WSOL_MINT, fromBaseUnits, type ChainKey, HOME_USDC } from "@firstlight/core";
import { createPublicClient, encodeFunctionData, erc20Abi, http, type Chain, type Hex, type PublicClient } from "viem";
import { arbitrum, arc, base, bsc, hyperEvm, mainnet, robinhood } from "viem/chains";
import { env } from "./env";
import { associatedTokenAddress, getAccounts, lamportsOf, mintInfo, tokenAccountAmount, tokenBalanceRaw } from "./solana";

export { parseSolanaSecretKey, solanaKeyAddress, waitForSolanaTx } from "./solana";

/**
 * Chain reads. The account's money lives on Solana (USDC in its Solana wallet); EVM chains are where some tokens
 * live, bought and sold through Flash, so the EVM side here is just balances, decimals and approvals.
 */

const VIEM_CHAINS: Record<Exclude<ChainKey, "solana">, Chain> = {
  arc,
  robinhood,
  base,
  arbitrum,
  ethereum: mainnet,
  bsc,
  hyperevm: hyperEvm,
};

function rpcFor(chain: ChainKey): string {
  const e = env();
  const override: Partial<Record<ChainKey, string | undefined>> = {
    arc: e.ARC_RPC_URL,
    robinhood: e.ROBINHOOD_RPC_URL,
    base: e.BASE_RPC_URL,
    arbitrum: e.ARBITRUM_RPC_URL,
    ethereum: e.ETHEREUM_RPC_URL,
    bsc: e.BSC_RPC_URL,
    hyperevm: e.HYPEREVM_RPC_URL,
    solana: e.SOLANA_RPC_URL,
  };
  return override[chain] ?? CHAINS[chain].defaultRpc;
}

const clients = new Map<ChainKey, PublicClient>();

export function evmClient(chain: ChainKey): PublicClient {
  if (chain === "solana") throw new Error("Solana has no EVM client");
  const viem = VIEM_CHAINS[chain as keyof typeof VIEM_CHAINS];
  if (!viem) throw new Error(`${chain} isn't a chain this app reads`);
  let client = clients.get(chain);
  if (!client) {
    client = createPublicClient({ chain: viem, transport: http(rpcFor(chain), { timeout: 8_000, retryCount: 1 }), batch: { multicall: true } }) as PublicClient;
    clients.set(chain, client);
  }
  return client;
}

export function viemChain(chain: ChainKey): Chain {
  const viem = VIEM_CHAINS[chain as keyof typeof VIEM_CHAINS];
  if (!viem) throw new Error(`${chain} has no viem chain`);
  return viem;
}

/** USDC in an account's Solana wallet, at 6 decimals. Zero when it has no USDC account yet. */
export async function homeUsdcBalance(solanaAddress: string): Promise<bigint> {
  const ata = await associatedTokenAddress(solanaAddress, HOME_USDC, SOLANA_PROGRAMS.token);
  const [account] = await getAccounts([ata]);
  return tokenAccountAmount(account);
}

/** USDC in several Solana wallets, in one read. Wallets whose read fails are left out. */
export async function homeUsdcBalances(solanaAddresses: string[]): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  // getMultipleAccounts takes up to 100 accounts a call.
  for (let i = 0; i < solanaAddresses.length; i += 100) {
    const chunk = solanaAddresses.slice(i, i + 100);
    const atas = await Promise.all(chunk.map((a) => associatedTokenAddress(a, HOME_USDC, SOLANA_PROGRAMS.token)));
    const accounts = await getAccounts(atas).catch(() => null);
    if (!accounts) continue;
    chunk.forEach((address, k) => out.set(address, tokenAccountAmount(accounts[k] ?? null)));
  }
  return out;
}

export async function erc20Allowance(chain: ChainKey, token: string, owner: string, spender: string): Promise<bigint> {
  return evmClient(chain).readContract({ address: token as Hex, abi: erc20Abi, functionName: "allowance", args: [owner as Hex, spender as Hex] });
}

export async function erc20Decimals(chain: ChainKey, token: string): Promise<number> {
  return evmClient(chain).readContract({ address: token as Hex, abi: erc20Abi, functionName: "decimals" });
}

export function encodeApprove(spender: string, amount: bigint): Hex {
  return encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender as Hex, amount] });
}

/**
 * A wallet's balance of a token, as a decimal string in raw units (raw / 10^decimals). On Solana that's the raw
 * amount on purpose: for xStocks the RPC's "UI amount" includes the dividend multiplier, but swaps, transfers and
 * positions all move raw units. Native SOL counts the wallet's lamports.
 */
export async function tokenBalance(chain: ChainKey, address: string, owner: string): Promise<string> {
  if (chain === "solana") {
    if (address === WSOL_MINT) return fromBaseUnits(await lamportsOf(owner), 9);
    const { raw, decimals } = await tokenBalanceRaw(owner, address);
    if (raw === 0n) return "0";
    return fromBaseUnits(raw, decimals ?? (await mintInfo(address))?.decimals ?? 0);
  }
  const client = evmClient(chain);
  const [raw, decimals] = await Promise.all([
    client.readContract({ address: address as Hex, abi: erc20Abi, functionName: "balanceOf", args: [owner as Hex] }),
    client.readContract({ address: address as Hex, abi: erc20Abi, functionName: "decimals" }),
  ]);
  return fromBaseUnits(raw, decimals);
}
