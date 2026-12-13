# Status: the Solana build

What's verified in Dawn Markets, what isn't, and where it departs from the Base build it came from. Status labels:

- **Verified**: run for real, by a test or against a live API.
- **Built, unverified**: written and type-checked against the real API or SDK, but it needs your keys or real funds to run.
- **Not built**: left out, with the reason.

## Where this departs from the Base build

| Base build | Solana build | Why |
|---|---|---|
| USDC balance on Base, EVM embedded wallet | USDC balance on Solana, Solana embedded wallet. The EVM wallet only holds tokens bought on other chains | Every trade settles on Solana. |
| Same-chain swaps through Uniswap | Jupiter, raced against Flash | Jupiter is where Solana liquidity routes, xStocks included. |
| Gas through Pimlico's paymaster | Fee payer co-signs Jupiter swaps, with a per-swap and daily budget. A gas vault tops wallets up for everything else | Solana has no paymaster. A co-signing fee payer is the native equivalent. |
| Tokenized stocks: Coinbase's tokens on Base, priced against Chainlink | xStocks on Solana, priced against Pyth or Pacifica's oracle | Solana's tokenized stocks. |
| Perps on Veranta | Perps on Pacifica | Pacifica is Solana-native: margin in Solana USDC, orders signed by the user's own Solana wallet. Hyperliquid wasn't needed. |
| Lending on Aave and Morpho | Kamino (Main, xStocks) and Jupiter Lend. Borrowing against xStocks on Kamino | Solana venues only, as asked. |
| Proofs in contracts on Base or Arc | SPL Memos from a relayer key | No contract to deploy. The relayer's history is the public record, and a browser can read any memo with one RPC call. |
| Base Builder Codes on every transaction | None. The Jupiter referral fee and Pacifica builder fee instead | Solana has no equivalent tag. |
| Withdrawals sent by the wallet | The app builds the USDC transfer, the wallet signs it, and the app checks it's the same transaction before sending | The Solana signer policy denies transfers on purpose, so withdrawals always ask the user. |

## Sections

| Section | Status | Notes |
|---|---|---|
| Branding and isolation | Verified | Dawn Markets name and palette, `@dawn/*` packages, `dawn:` Redis prefix, ports 3100/4100, `dawn-markets-*` Render services and Docker project. Nothing is shared with the Base build. |
| Server, API and workers | Verified by type check and unit tests | All packages type-check. The unit suite passes. |
| Integration tests | Type-checked, not run here | They need Postgres and Redis, which weren't running on the machine this was built on. Run `pnpm test:integration` before going live. |
| Solana swaps (Jupiter) | Built, unverified with funds | Programs, signers, transfers and a simulation of balances and payer cost are checked before anyone signs. |
| Cross-chain (Flash) | Built, unverified with funds | Flash's Solana setup and approval transactions are decoded and checked before signing (unit-tested). |
| xStocks | Built, unverified with funds | Share-price check while the market is open, and the token multiplier from the mint's extension. |
| Perps (Pacifica) | Built, unverified with funds | Signing format and lot and tick rounding are unit-tested. Deposits, isolated margin, leverage, the builder fee, TP and SL, closes and withdrawals are built against Pacifica's API. |
| Lend and borrow | Built, unverified with funds | Kamino health math and the market list are unit-tested. Transactions are built from Kamino's and Jupiter Lend's APIs. |
| Proofs | Built, unverified on mainnet | Memo format and the anchoring retry logic are unit-tested. The reputation card reads the memo from Solana in the browser and checks its signer. |
| Signer policies | Built, unverified against Privy | Rule shapes are unit-tested. `pnpm privy:policy` creates them. |
| AI agents | Built | Each agent has its own Solana wallet, under a policy that only lets USDC go back to its owner. |
| Native store apps | Not built | `packages/core` has no web or Node dependencies, so an Expo app can reuse it. |

The checklist for the first real-money run is in [GO_LIVE.md](GO_LIVE.md).
