export function usd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  if (n === 0) return '$0'
  const abs = Math.abs(n)
  if (abs >= 1) return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  if (abs >= 0.01) return `$${n.toFixed(4)}`
  // Tiny prices: keep four significant digits, e.g. $0.000001818.
  const digits = Math.min(12, Math.ceil(-Math.log10(abs)) + 3)
  return `$${n.toFixed(digits)}`
}

export function compactUsd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  const abs = Math.abs(n)
  if (abs >= 1e9) return `$${(n / 1e9).toFixed(2)}B`
  if (abs >= 1e6) return `$${(n / 1e6).toFixed(2)}M`
  if (abs >= 1e3) return `$${(n / 1e3).toFixed(1)}K`
  return `$${n.toFixed(0)}`
}

export function pct(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`
}

export function amount(n: number, maxDecimals = 6): string {
  if (!Number.isFinite(n)) return '—'
  if (n >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 2 })
  return n.toLocaleString('en-US', { maximumFractionDigits: maxDecimals })
}

export function short(address: string, n = 4): string {
  return `${address.slice(0, n)}…${address.slice(-n)}`
}

export function age(hours: number | null | undefined): string | null {
  if (hours === null || hours === undefined) return null
  if (hours < 1) return 'new'
  if (hours < 48) return `${Math.floor(hours)}h old`
  return `${Math.floor(hours / 24)}d old`
}

/** A decimal string to raw base units, without floating-point rounding. */
export function toRaw(value: string, decimals: number): bigint | null {
  const v = value.trim().replace(',', '.')
  if (!/^\d*\.?\d*$/.test(v) || v === '' || v === '.') return null
  const [whole, frac = ''] = v.split('.')
  const raw = BigInt((whole || '0') + frac.slice(0, decimals).padEnd(decimals, '0'))
  return raw
}

export function fromRaw(raw: string | bigint, decimals: number): number {
  return Number(BigInt(raw)) / 10 ** decimals
}
