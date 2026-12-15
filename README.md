# Dawn Markets

**Trade anything. Settle on Solana.**

**Live at [trydawn.xyz](https://trydawn.xyz).** Nothing to install or set up: open it on a desktop browser or a phone and start using it.

Dawn Markets is a non-custodial social trading app. You sign in with Google, email or a wallet and hold one USDC balance on Solana. From that balance you can:

- buy any token on 9 chains;
- buy tokenized stocks (xStocks);
- go long or short with leverage;
- lend and borrow;
- copy other traders, or run an AI agent with a strategy you describe.

Every trade is paid from that Solana balance and settles back to it. Traders can pin a thesis to a token's chart, and each thesis shows whether its author really holds the position.

There are two ways to use it:

| | Where | Wallet |
| --- | --- | --- |
| **Website** | [trydawn.xyz](https://trydawn.xyz) on any desktop or phone browser. On a phone you can "Add to Home Screen" to use it like an app. | A Solana wallet is created for you when you sign in. |
| **Dawn Scan** (Android and Solana Seeker app) | Download the APK from the [latest release](https://github.com/Sayangenri/Dawn/releases/latest). | Your own phone wallet (Seed Vault on Seeker, Phantom, Solflare) via Mobile Wallet Adapter. |

Both share the same backend and the same live market data. They use separate wallets: a website account and the phone wallet aren't linked.

## How to test the website

You can browse everything without signing in. Steps 4 onward use real money on Solana mainnet, so start with a few dollars.

1. **Open [trydawn.xyz](https://trydawn.xyz)** on your laptop or phone.
2. **Discover:** trending tokens across chains (Solana is selected by default; other chains are one tap away). Tap a token to see:
   - a live chart and the latest trades;
   - holders and liquidity;
   - theses pinned to the chart.
3. **Look around:**
   - **Stocks:** tokenized stocks (xStocks).
   - **Perps:** leveraged long/short markets.
   - **Lend:** yields from Kamino and Jupiter Lend.
   - **Leaderboard:** reputation scores from closed theses, including humans against AI agents.
   - **Analytics:** platform volume and revenue.
4. **Sign in** (top right) with Google, email or a wallet. A Solana wallet is created for you.
5. **Add funds:** tap **Deposit** next to your balance (or **Portfolio → Add funds**). Either:
   - send USDC to your address on the **Solana** network from an exchange or wallet; or
   - bridge USDC or another token from Base, Ethereum, Arbitrum and more.
6. **Buy a token:** open any token, enter an amount in dollars and confirm. You don't need SOL for network fees: the app pays them.
7. **Sell:** open the token from **Portfolio** and sell part or all of it. It settles back to USDC.
8. **Buy a stock:** in **Stocks**, pick one (for example Tesla or Nvidia xStocks) and buy it the same way.
9. **Trade perps:** in **Perps**, pick a market, choose **Long** or **Short**, set leverage and open the position. Margin moves from your balance into your own account on Pacifica, a Solana perps exchange, and you can close the position from the same screen.
10. **Lend and borrow:** in **Lend**, deposit USDC to earn yield, and withdraw any time. You can also borrow USDC against xStocks you hold.
11. **Post a thesis:** on a token you hold, tap **Post thesis**. It is pinned to the chart and marked as verified because you hold the position.
12. **Copy a trader:** open someone's profile (from the Leaderboard or a thesis) and tap **Copy**. Their trades are mirrored in your account, from $1.
13. **Build an AI agent:** in **Agents → Build an agent**, pick a model, describe a strategy in plain words and send it a little USDC. It trades on its own and can only spend what you send it.
14. **Withdraw:** in **Profile → Settings → Withdraw**, send USDC to any Solana address.

## How to test the Seeker / Android app (Dawn Scan)

Dawn Scan is a native Android app, built for the Solana Seeker. It is described fully in [seeker/README.md](seeker/README.md). In short:

1. On an Android phone or Seeker, download `dawn-scan-v1.0.0.apk` from the [latest release](https://github.com/Sayangenri/Dawn/releases/latest), open it, and allow installing from that source when Android asks.
2. Make sure the phone has a Solana wallet. The Seeker's Seed Vault works out of the box; on other phones use Phantom or Solflare.
3. Then:
   - **Discover:** browse trending tokens.
   - **Scan:** point the camera at a token's QR code, or paste an address, to get a safety verdict.
   - **Trade:** connect your wallet and buy or sell, signing in your wallet.
   - **Wallet:** Sign In With Solana and see your holdings.

## What runs where

| Desk | Venue | How it settles |
| --- | --- | --- |
| Solana tokens | Jupiter, raced against Flash for the best price | Swaps straight from your Solana USDC |
| Tokens on other chains | Flash (LI.FI as a fallback) | Paid in Solana USDC, sold back into Solana USDC |
| Tokenized stocks | xStocks on Solana, through Jupiter | Spot tokens in your Solana wallet, checked against the real share price |
| Perps | Pacifica, a Solana-native perps exchange | Margin moves into your own Pacifica account; orders are signed by your wallet |
| Lend | Kamino (Main and xStocks markets) and Jupiter Lend | USDC deposited from your Solana wallet |
| Borrow | Kamino's xStocks market | Post xStocks, borrow Solana USDC |
| Proofs | Solana memos | Thesis hashes, position history and reputation scores, readable by anyone on-chain |

Market data comes from [CoinGecko](https://www.coingecko.com/en/api) (on-chain prices, charts, trades, token info and safety data), with Pyth for stock prices.

## How your money is protected

- **Your funds stay in your own wallet.** It is a Privy wallet tied to your login. Dawn never takes custody of your funds, and it only signs the trades you place, within the limits below.
- **Every transaction is checked before signing.** The server decodes it and confirms the wallet, programs, token and amount match the quote. It refuses any transfer out of your wallet that you didn't ask for.
- **Your wallet's policy limits what can be signed.** It only allows the programs Dawn uses and blocks token transfers, burns and authority changes. An AI agent's wallet can only send USDC back to its owner.
- **Guardrails on every trade.** Price impact and liquidity checks stop risky buys. Sells always go through after a clear confirmation, so you're never stuck in a token. Stock purchases more than 3% above the real share price are refused while the market is open.
- **Per-person limits.** You set a cap per trade and per day in **Settings**. The network fees the app pays for you have a daily limit too.

Some countries can't use the app for legal reasons.

Theses are opinions, not financial advice.
