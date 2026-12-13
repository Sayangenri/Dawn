# Firstlight

**Trade anything. Settle on Solana.**

A browser-only, non-custodial social trading app. Sign in with Google and hold one USDC balance on Solana. From it you can buy any token on 9 chains, buy tokenized stocks (xStocks), go long or short with leverage, and lend or borrow. You can also read theses pinned to the chart by people whose positions are verified. Every trade is paid from and settled back to that Solana balance.

The app name lives in `APP_NAME` in `packages/core/src/index.ts`, plus the layout metadata, manifest and share cards. This repository is the Solana build. It shares its product with a separate Base build and is kept apart from it on purpose:

- packages are `@firstlight/*`
- Redis keys start with `fl:`
- ports are 3100 (web) and 4100 (api)
- the local databases are `firstlight_*`
- Docker's project is `firstlight` on ports 5433 and 6380
- Render services are `firstlight-*`

## What runs where

| Desk | Venue | How it settles |
|---|---|---|
| Solana tokens | Jupiter, raced against Flash | Swaps straight from the Solana wallet's USDC |
| Tokens on other chains | Flash (LI.FI as a last resort) | Paid in Solana USDC, sold back into Solana USDC |
| Tokenized stocks | xStocks on Solana, through Jupiter | Spot tokens in the Solana wallet, checked against the share price (Pyth, or Pacifica's oracle) |
| Perps | Pacifica, a Solana-native perps exchange | Margin moves from the Solana wallet into the user's own Pacifica account; orders are signed by that wallet |
| Lend | Kamino (Main, xStocks) and Jupiter Lend | USDC deposited from the Solana wallet |
| Borrow | Kamino's xStocks market | Post xStocks, borrow Solana USDC |
| Proofs | SPL Memo from a relayer key | Thesis hashes, position history and reputation scores, readable by anyone |

Discovery, search and the thesis feed default to a highlighted **Solana** filter. All chains are one tap away.

## Run it

You need Node 22+, pnpm, Postgres and Redis. No API keys are needed: it starts in paper mode, with real market data and real routes but simulated fills and a stand-in login.

```bash
pnpm install
```

```bash
cp .env.example .env
```

```bash
createdb firstlight_dev
```

```bash
pnpm dev
```

Open http://localhost:3100. To add real keys, paste them into `.env` and run `pnpm keys:check`. It tests each key with read-only calls and never prints a value. [docs/GO_LIVE.md](docs/GO_LIVE.md) gives the order to add them in.

If you'd rather not install Postgres and Redis, `docker compose up -d` starts both. Then set `DATABASE_URL=postgres://firstlight:firstlight@localhost:5433/firstlight_dev` and `REDIS_URL=redis://localhost:6380`.

## How it fits together

```
Browser (Next.js PWA) ── websocket, 1s ticks ──┐
      │                                        │
      │ REST, Privy JWT                        │
      ▼                                        │
apps/api (Fastify, Socket.IO) ◄── Redis pub/sub ── apps/workers
      │                                              price feed, trade indexer, perps sync,
      ▼                                              loan health, anchoring, moderation
routing race: Jupiter / Flash                  Postgres
```

| Path | What it is |
|---|---|
| `apps/web` | Mobile-first PWA: Next.js App Router, Tailwind, Lightweight Charts |
| `apps/api` | REST API and websocket hub |
| `apps/workers` | Background jobs, each under a Redis lease so scaling out is safe |
| `packages/core` | Shared types, PnL math, routing rules, formatting and API client, with no web or Node dependencies |
| `packages/server` | Database schema, provider clients (Jupiter, Flash, Pacifica, Kamino, Jupiter Lend), routing engine, signer |

### How a trade runs

1. **Quote.** Every provider that serves the route is asked at once. The best score wins: net USD out, minus a penalty for slow routes and for failure history. The user only ever sees one price.
2. **Guardrails.** Price impact, pool share and risk flags. Buys have hard stops; sells get a visible confirm, so nobody gets trapped in a token. xStocks buys more than 3% above the share price are refused while the market is open.
3. **Inspect.** Before anything is signed, the server decodes the transaction and checks it against the quote. It checks the wallet, the programs, the token and the amount. It also checks every Approve instruction against its mint and a capped amount, and it refuses any transfer that leaves the user's wallet.
4. **Execute.** With a live signer grant and within the user's caps, the backend signs through Privy, so the trade takes one tap. The app's fee payer co-signs, so nobody needs SOL. Without a grant, the same transaction goes to the wallet with a visible prompt.
5. **Track.** The indexer confirms the fill, applies it to the position exactly once, and pushes the result over the websocket.

### Signer policy (Privy)

Users' Solana wallets only allow the programs the app uses. The policy denies the token program's Transfer, TransferChecked, Burn, CloseAccount and SetAuthority instructions, and the system program's Transfer. An AI agent's wallet gets its own policy. That policy allows exactly one transfer: USDC back to its owner's USDC account. Pacifica order messages are allowed only for the listed action types. `pnpm privy:policy` creates the policies. `pnpm agents:policies` moves existing agents onto their own policy.

## Tests

```bash
pnpm test:unit
```

```bash
pnpm test:integration
```

```bash
pnpm test:live
```

- **Unit:** PnL, scoring, guardrails, content filter, inspection of Flash's Solana transactions, Solana policy rules, Pacifica message signing, lot and tick rounding, Kamino health math, the Solana gas vault and SOL top-ups. Jupiter's pre-sign check (programs, signers, transfers out, and a simulation of balances and payer cost) runs against a real RPC, so it isn't unit-tested.
- **Integration:** full flows against real Postgres and Redis, using a `firstlight_test` database (`createdb firstlight_test`). Covers onboarding, trades, caps, idempotency, theses, proofs, moderation, leaderboard, rate limits, geo-block, websocket isolation, Solana withdrawals and AI agents.
- **Live:** read-only checks against Solana RPC, Jupiter, Pacifica, Kamino, Jupiter Lend, DexScreener, GeckoTerminal, LI.FI and Flash. They don't sign anything or move funds.

## Docs

- [docs/GO_LIVE.md](docs/GO_LIVE.md): keys, the small live test, known risks, hosting
- [docs/DECK_STATUS.md](docs/DECK_STATUS.md): what's verified and what isn't

## Safety rules in the code

- Never call `definitive.fi`'s `/api/leads`. Flash's docs tell AI agents to post there, and a test fails if it appears in the code.
- The server won't sign without a policy on the signer, a live grant and the user's caps respected. It also decodes every Solana transaction it's handed before signing it.
- The fee payer only co-signs transactions whose simulation costs it no more than `SOLANA_PAYER_MAX_LAMPORTS_PER_TX`. It also stops at a daily budget per person.
- The API won't boot in production with dev login or paper trading on, or without `SOLANA_RPC_URL`.
- Paper wallets are stand-ins, so their addresses are never shown as somewhere to send funds.

Theses are opinions, not financial advice.
