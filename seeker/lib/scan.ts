const BASE58 = /[1-9A-HJ-NP-Za-km-z]{32,44}/g

/**
 * Finds the token in whatever a QR code holds: a bare mint, a Solana Pay link (its spl-token, else its
 * recipient), or a link to a token page on an explorer, DEX or launchpad. Returns null if there's no address.
 */
export function mintFromScan(data: string): string | null {
  const text = data.trim()
  if (text.toLowerCase().startsWith('solana:')) {
    const [path, query = ''] = text.slice('solana:'.length).split('?')
    const params = new URLSearchParams(query)
    const splToken = params.get('spl-token')
    if (splToken && isAddress(splToken)) return splToken
    if (isAddress(decodeURIComponent(path))) return decodeURIComponent(path)
  }
  if (isAddress(text)) return text
  const matches = text.match(BASE58)
  if (!matches) return null
  // On a link the token is usually the last address in it (e.g. jup.ag/swap/SOL-<mint>).
  const candidates = matches.filter(isAddress)
  return candidates.length ? candidates[candidates.length - 1] : null
}

export function isAddress(value: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)
}
