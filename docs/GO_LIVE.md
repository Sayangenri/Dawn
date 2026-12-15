# Going from paper to live

Dawn Markets runs with no keys: real market data, real routes, simulated fills and a stand-in login. This page lists what it takes to move real money, in order. Every balance is Solana USDC in the user's embedded Solana wallet, and every trade settles back there.

## 1. Add keys in stages

Paste keys into `.env`, never into a chat, then test them. The checker is read-only and never prints a value. Run it from the project folder:

```bash
pnpm keys:check
```

Restart the API and workers after changing `.env`. A file watcher isn't enough, because it only reloads `.env` when code changes.

After changing the signer policy or any venue code, dry-run every kind of trade for a real wallet. It builds each transaction and signed message the app would send: token buys and sells, stocks, a token on another chain through Flash, lending, and perps margin and requests. Each one is checked against the app's own pre-sign checks, a Solana simulation, the live Privy policy and the rules in the repo. Nothing is signed or sent. Add `DRYRUN_TOKENS=<mint>:<decimals>` to include a token the wallet holds, so its sells get checked too:

```bash
pnpm trade:dryrun <solana wallet address>
```

**Stage 1: data and quotes.** None of these can move money. Paper trades use real routes as soon as these keys are in.

| What | Where | Goes in | Without it |
|---|---|---|---|
| Solana RPC | Helius, Triton or QuickNode | `SOLANA_RPC_URL` | Required in production. The public endpoint rate limits and drops sends. |
| CoinGecko Demo key | coingecko.com/en/api/pricing | `COINGECKO_API_KEY` | About 5 data calls a minute, so charts and lists lag. |
| Jupiter key | portal.jup.ag | `JUPITER_API_KEY` | Solana swaps use the keyless lite host, which is heavily rate limited. The free key allows about 5 requests per 10 seconds for the whole app (API and workers together); `JUPITER_REQUESTS_PER_MINUTE` (default 24 per process) keeps under it. Raise it to match a paid plan. |
| Flash key | app.definitive.fi > More > Flash | `FLASH_API_KEY` | Trades on other chains fall back to LI.FI only. |
| Pyth key | pyth.network | `PYTH_API_KEY` | Share prices come from Pacifica's oracle, which covers only the stocks Pacifica lists as perps. The key's plan must include US equity feeds: Hermes answers 403 "Not entitled" otherwise, and the server then waits 10 minutes before asking again. |

**Stage 2: real Google login.** Fills stay simulated, but real wallets are created for whoever signs in.

| What | Where | Goes in |
|---|---|---|
| Privy app id and secret | dashboard.privy.io | `PRIVY_APP_ID`, `PRIVY_APP_SECRET` |

In the Privy dashboard:

1. Turn on Google login.
2. Create embedded wallets for both Ethereum and Solana.
3. Add `http://localhost:3100` to the allowed domains.

Then set `AUTH_MODE=privy`. The Solana wallet holds the balance. The EVM wallet only holds tokens bought on other chains.

**Stage 3: one-tap signing.** The server can now sign for users within their limits, so treat these as sensitive.

| What | Where | Goes in |
|---|---|---|
| Authorization key and signer id | Dashboard > Wallet infrastructure > Authorization keys | `PRIVY_AUTHORIZATION_KEY`, `PRIVY_SIGNER_ID` |
| Signer policies | `pnpm privy:policy`, then paste the two ids it prints | `PRIVY_POLICY_IDS`, `PRIVY_SOLANA_POLICY_IDS` |

One-tap stays off until the Solana policy id is set. The Solana policy:

- allows only the programs the app uses;
- denies token transfers, burns, closes and authority changes, and system transfers;
- allows Pacifica order messages only for the listed actions.

AI agents get a policy of their own when they're created. Their wallets can send USDC only to their owner. After changing policy rules, run `pnpm agents:policies` to move existing agents onto the new ones.

## 2. Fund the Solana keys

Every one of these is a plain Solana keypair. Generate each with `solana-keygen new --no-bip39-passphrase -o <file>` and paste the file's byte array, or its base58 secret, into `.env`.

| Key | Goes in | Fund with | What it does |
|---|---|---|---|
| Fee payer | `SOLANA_FEE_PAYER_PRIVATE_KEY` | 0.5–1 SOL | Co-signs Jupiter swaps, so nobody needs SOL to trade. |
| Gas vault | `GAS_TOPUP_SOLANA_PRIVATE_KEY` | 0.5 SOL | Sends wallets a little SOL for the moves the fee payer doesn't co-sign: Kamino and Jupiter Lend moves, Pacifica deposits, withdrawals and Flash sells. |
| Proof relayer | `ANCHOR_RELAYER_SOLANA_PRIVATE_KEY` | 0.05 SOL | Writes thesis anchors, position history and reputation scores as SPL Memos. Use a dedicated key, because its history is the public record. |

The fee payer only signs when the transaction's simulation costs it at most `SOLANA_PAYER_MAX_LAMPORTS_PER_TX`. It also spends at most `SOLANA_PAYER_DAILY_LAMPORTS_PER_USER` on any one person each day. After that, the person pays their own fees.

The workers warn in the logs when the relayer runs low. `pnpm keys:check` prints all three balances.

## 3. Fees

| Where | How it's charged | Setup |
|---|---|---|
| Solana swaps (Jupiter) | Referral fee | Create a referral account at referral.jup.ag and initialise its USDC and SOL fee accounts. Then set `JUPITER_REFERRAL_ACCOUNT`. Jupiter keeps 20% of the referral fee. |
| Cross-chain (Flash) | `FLASH_INTEGRATOR_FEE_BPS` | Paid into your Definitive account. |
| Perps (Pacifica) | Builder fee | Ask Pacifica for a builder code, then set `PACIFICA_BUILDER_CODE` and `PACIFICA_BUILDER_FEE_RATE`. Each user approves the fee once, the first time they trade perps. |
| LI.FI | `LIFI_FEE` | Only once a fee wallet is set up at portal.li.fi. |

## 4. Switch to live

Set `TRADING_MODE=live` and point `DATABASE_URL` at a fresh `dawn_live` database, so paper data can never show as real. For a real deployment, also set:

```
NODE_ENV=production
APP_ORIGIN=https://your-domain
NEXT_PUBLIC_API_URL=https://api.your-domain
NEXT_PUBLIC_APP_URL=https://your-domain
NEXT_PUBLIC_SOLANA_RPC_URL=https://a-browser-safe-rpc-locked-to-your-domain
```

The API refuses to boot in production if any of these hold:

- dev login or paper trading is on;
- `SOLANA_RPC_URL` is missing;
- the origin isn't https.

Never reuse the private `SOLANA_RPC_URL` as `NEXT_PUBLIC_SOLANA_RPC_URL`, because the browser can read it.

## 5. The small live test (do this yourself, with $20)

Nothing below has run with real funds. Signing, policies and transaction inspection are covered by tests, but only this test proves that fills land.

1. Sign in with Google. Confirm both wallets appear in Settings, Solana first.
2. Send $20 of USDC on Solana to the address on Add funds. Confirm the deposit toast and balance.
3. Turn on one-tap.
4. **Solana token:** buy $2 of a liquid Solana token, then sell it. Check the receipt, the position and the PnL. Confirm the wallet's SOL didn't move, since the fee payer covered it.
5. **Post a thesis on it.** Within about 20 seconds, its card should link to the memo on Solscan.
6. **xStock:** buy $2 of NVDAx. Check it shows on Stocks with the share price beside it.
7. **Another chain:** buy $2 of a Base token through Flash, then sell it back. The USDC should come back to Solana.
8. **Perps:** open a $10 BTC long at 2x. The first time, the app deposits $10 into your Pacifica account, sets isolated margin and leverage, and approves the builder fee if one is set. Close it, then use "Move to wallet" on Perps.
9. **Lend:** lend $2 on Kamino Main, then withdraw it.
10. **Borrow:** post the NVDAx from step 6 on Kamino xStocks, borrow $0.50, then repay with Max.
11. Set the per-trade cap to $1 and buy $2. It must ask for a wallet confirm, not go through silently.
12. In Settings, withdraw $1 to another Solana address. Then remove the signer and revoke approvals.
13. Watch `GET /internal/metrics` with the `x-admin-token` header for quote latency and fill rate.

## 6. Known risks and limits

- **Fee payer rent.** Opening a token account costs about 0.002 SOL of rent, which the fee payer funds and the user's account keeps. Someone trading many new tokens can use the payer's daily budget for themselves, but no more than that.
- **Flash approvals.** A Flash sell from Solana delegates the token to Flash's program. The server checks the mint, the source account and that the amount is at most 2% above the trade. It can't pin the delegate address, because Flash doesn't publish one, and Privy can't restrict it either. "Revoke approvals" clears Solana delegates.
- **Pacifica.** Margin sits in the user's Pacifica account between trades, so it shows on Perps rather than in the wallet balance. Deposits are at least $10. Withdrawals cost Pacifica's fee and always go back to the same wallet. Realized PnL on a position doesn't include funding. Open interest is shown as Pacifica's total, split evenly between longs and shorts, because Pacifica doesn't split it.
- **Kamino.** A Max withdrawal can leave a few cents of dust, from rounding in the reserve's exchange rate. Borrowing and collateral withdrawals stop at a health factor of 1.25, not Kamino's 1.0, because shares can gap when the stock market opens.
- **Tokenized stocks.** The list is xStocks and Backpack Securities tokens with at least $10k in their pools, one per ticker (the xStock when there are two, since Kamino only lends against xStocks). `pnpm stocks:refresh` rebuilds it from Jupiter's verified tokens, Pyth and Pacifica; `pnpm perps:icons` does the same for perp logos when Pacifica lists new markets. Review the diff before shipping either. A stock with no share-price feed trades without the gap check, so only Jupiter's slippage and the price-impact guard protect it.
- **xStocks.** The issuer can pause or freeze the token. Outside market hours, the share price doesn't move but the token does, so the 3% buy check only runs while the market is open.
- **Slippage.** One-tap orders allow 5% on Solana and 20% on cross-chain, set in `GUARDRAILS` in `packages/core/src/routing.ts`. A wide limit can cost more: a $100 cross-chain buy could fill up to $20 under its quote.
- **Two-step trades.** Flash can't bridge Robinhood Chain's stock tokens directly, so those run as two Flash orders through USDG. That costs more and takes longer.
- **Copy trading.** Only the accounts in `COPY_TRADING_BETA` in `packages/core/src/index.ts` can turn it on. Keep that list short until it has been tried with small amounts.

## 7. Before a public launch

- Move `PRIVY_AUTHORIZATION_KEY` and the three Solana keys into a KMS or HSM. They're environment variables for now.
- Set a domain-locked `NEXT_PUBLIC_SOLANA_RPC_URL`.
- Have a lawyer review the Terms, Privacy Policy and Risk Disclosure. They're marked as drafts in the app. Tokenized stocks and leveraged perps are restricted in many places.
- Promote `Content-Security-Policy-Report-Only` in `apps/web/next.config.ts` to enforcing, once its reports stay clean through a live Privy login.
- Set `NEXT_PUBLIC_X_URL` once the brand has an X account. The footer link stays hidden until then.
- Add an error tracker. Logs are structured, but Sentry isn't set up because it needs your DSN.

## 8. Hosting

The website is on Netlify at https://trydawn.xyz; everything else is on Render, in Singapore. Every name is `dawn-markets-*`, so this build never touches the Base build's services.

| Piece | Where | Notes |
|---|---|---|
| `apps/web` | Netlify site `dawn-markets` (https://trydawn.xyz, also https://dawn-markets.netlify.app) | Config in `apps/web/netlify.toml`. `NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_APP_URL` are set on the site and fixed at build time, so changing one needs a rebuild. |
| `apps/api` | Render `dawn-markets-api` (https://dawn-markets-api.onrender.com) | Serves websockets, so it stays always on. |
| `apps/workers` | Render `dawn-markets-workers` | Jobs take a Redis lease, so copies sharing one Redis don't double up. |
| Redis | Render `dawn-markets-redis` (starter) | Every key starts with `dawn:`. Render allows one free Redis per account, and the Base build uses it. |
| Postgres | Render `dawn-markets-db` | Holds `dawn_live` (in use) and `dawn_paper` (the old staging data). Free plan: it expires 30 days after creation unless upgraded. The API and workers migrate on boot. |

The API and workers both read the `dawn-markets-server` env group on Render. It holds the server's keys, plus `DATABASE_URL`, `REDIS_URL` and `APP_ORIGIN` (trydawn.xyz, www.trydawn.xyz and the Netlify address). Leave `DEV_JWT_SECRET`, `API_PORT` and `NEXT_PUBLIC_*` out of it.

It runs live: `NODE_ENV=production`, `AUTH_MODE=privy`, `TRADING_MODE=live` and the `dawn_live` database. To go back to simulated fills for testing, set `NODE_ENV=development`, `TRADING_MODE=paper` and point `DATABASE_URL` at `dawn_paper`, so paper data never mixes with real.

To deploy the website after a change, from a clean checkout (no `.env` in it):

```
netlify link --id <site id> --filter @dawn/web
netlify deploy --build --prod --filter @dawn/web
```

Render redeploys the API and workers on each push to `main`. Add every site address (trydawn.xyz, www.trydawn.xyz) to the allowed domains in the Privy dashboard.

The domain is registered at Hostinger: `trydawn.xyz` has an `A` record for Netlify's load balancer (`75.2.60.5`), and `www` is a `CNAME` for `dawn-markets.netlify.app`, which redirects to the bare domain.

Run only one set of workers per database.
