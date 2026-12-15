import { AppConfig } from '@/constants/app-config'

/** Shapes returned by the Dawn Markets API's /v1/seeker routes (CoinGecko data, proxied server-side). */
export interface ListItem {
  mint: string
  symbol: string
  name: string
  imageUrl: string | null
  priceUsd: number | null
  change24hPct: number | null
  volume24hUsd?: number | null
  liquidityUsd?: number | null
  fdvUsd?: number | null
  ageHours?: number | null
}

export interface Home {
  majors: ListItem[]
  trending: ListItem[]
  stocks: ListItem[]
  attribution: string
  updatedAt: string
}

export interface SafetyCheck {
  label: string
  status: 'good' | 'warn' | 'bad' | 'unknown'
  detail: string
}

export interface TokenDetail {
  mint: string
  symbol: string
  name: string
  decimals: number | null
  imageUrl: string | null
  priceUsd: number | null
  change24hPct: number | null
  volume24hUsd: number | null
  marketCapUsd: number | null
  fdvUsd: number | null
  liquidityUsd: number | null
  chart: { t: number; c: number }[]
  pools: { address: string; name: string; dex: string | null; liquidityUsd: number | null; volume24hUsd: number | null }[]
  topHolders: { rank: number; address: string; label: string | null; pct: number | null }[]
  about: { description: string | null; website: string | null; twitter: string | null; categories: string[] } | null
  safety: { verdict: 'looks_ok' | 'caution' | 'high_risk'; score: number | null; checks: SafetyCheck[] }
  attribution: string
}

export interface Holding {
  mint: string
  symbol: string
  name: string
  imageUrl: string | null
  decimals: number
  amount: number
  raw: string
  priceUsd: number | null
  valueUsd: number | null
  change24hPct: number | null
}

export interface Portfolio {
  wallet: string
  totalUsd: number
  holdings: Holding[]
  attribution: string
}

export interface SwapOrder {
  /** Null when the wallet can't pay for the trade; cannotSign says why. */
  transaction: string | null
  cannotSign: string | null
  requestId: string
  inAmount: string
  outAmount: string
  priceImpactPct: number | null
  router: string | null
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message)
  }
}

async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${AppConfig.apiUrl}${path}`, {
      method: init?.method ?? 'GET',
      headers: init?.body ? { 'content-type': 'application/json' } : undefined,
      body: init?.body ? JSON.stringify(init.body) : undefined,
    })
  } catch {
    throw new ApiError("Can't reach Dawn right now. Check your connection.")
  }
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError(data?.error?.message ?? `Something went wrong (${res.status}).`, res.status)
  return data as T
}

export const api = {
  home: () => call<Home>('/v1/seeker/home'),
  token: (mint: string) => call<TokenDetail>(`/v1/seeker/tokens/${mint}`),
  portfolio: (wallet: string) => call<Portfolio>(`/v1/seeker/wallets/${wallet}`),
  order: (body: { wallet: string; inputMint: string; outputMint: string; amount: string }) =>
    call<SwapOrder>('/v1/seeker/swap/order', { method: 'POST', body }),
  execute: (body: { signedTransaction: string; requestId: string }) =>
    call<{ ok: boolean; signature: string | null; error?: string }>('/v1/seeker/swap/execute', { method: 'POST', body }),
}
