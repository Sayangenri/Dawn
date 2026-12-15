# Dawn Scan: scan before you buy, on Seeker

**Point your Seeker at any Solana token's QR code and know in two seconds whether it's safe to buy. Then buy it, signed by your own wallet, without leaving the app.**

Dawn Scan is a native Android app for the Solana Seeker (and any Android phone), built on the Solana Mobile Expo template. It is the phone companion to [Dawn Markets](https://trydawn.xyz). It turns CoinGecko's on-chain token data into a plain-language safety verdict, and trades through Mobile Wallet Adapter, so your keys never leave your wallet.

**Nothing to set up.** The app runs against the live Dawn Markets backend. Download the APK from the [latest release](https://github.com/Sayangenri/Dawn/releases/latest), install it and use it. The website, [trydawn.xyz](https://trydawn.xyz), keeps working on desktop and phone browsers as before.

The app has four screens:

- 🔥 **Discover:** trending Solana tokens, tokenized stocks (xStocks), and SOL, SKR, JUP and BONK prices.
- 📷 **Scan** (new, only in this app): point the camera at a QR code, a Solana Pay code or a token link (Jupiter, pump.fun, Solscan, a DEX), or paste a token address. You get a safety verdict in a couple of seconds, and the phone vibrates with it: one tap for OK, a buzz for risk.
- 🛡️ **Token:** price chart, top holders, and the safety verdict:
  - **Looks OK**, **Be careful** or **High risk**;
  - the reasons behind it: CoinGecko trust score, mint and freeze authority, honeypot flag, holder concentration, liquidity and pool age, each in one line.
  - Then buy or sell it with SOL or USDC: Jupiter finds the route and your wallet signs it on the phone.
- 👛 **Wallet:** connect with Mobile Wallet Adapter, Sign In With Solana, and see your holdings valued by CoinGecko.

| Discover | Scan | Safety verdict | Wallet |
| --- | --- | --- | --- |
| ![Discover](docs/discover.png) | ![Scan](docs/scan.png) | ![Token](docs/token.png) | ![Wallet](docs/wallet.png) |

## How to install and test it

You need an Android phone or a Solana Seeker. There is nothing to build or configure.

1. **Install.** On the phone, open the [latest release](https://github.com/Sayangenri/Dawn/releases/latest) and download `dawn-scan-v1.0.0.apk`. Open it and allow installing from that source when Android asks.
2. **Have a wallet.** The Seeker's built-in Seed Vault works out of the box. On other Android phones, install Phantom or Solflare.
3. **Discover.** Open Dawn Scan. Browse trending tokens, switch to **Stocks**, and tap any token.
4. **Read the safety check.** The token screen shows:
   - the price chart;
   - the verdict (**Looks OK**, **Be careful** or **High risk**) with the reasons behind it;
   - market stats and the top holders.
5. **Scan.** Go to the **Scan** tab and tap **Allow camera**. Then either:
   - point the camera at a QR code holding a token address or token link; or
   - paste an address into the box and tap **Check token** (or press Enter). For example, BONK is `DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263`.

   The phone vibrates with the verdict and the token opens.
6. **Connect your wallet.** On any token, tap **Connect wallet to trade** and approve in your wallet.
7. **Get a price.** Choose **Buy** or **Sell**, pay with **SOL** or **USDC**, enter an amount and tap **Get price**. You'll see how much you get, the price impact and the route. This works even with an empty wallet: the app tells you if you don't hold enough.
8. **Buy (real money).** With a little SOL in the wallet (0.01 SOL is enough), tap **Sign in wallet & buy** and approve in your wallet. The trade lands on Solana mainnet and the app links to it on Solscan.
9. **Sign in and see your holdings.** On the **Wallet** tab, tap **Sign in with Solana** and approve. The app confirms with **✓ Signed in**, and your tokens are listed with their value.

Steps 1 to 7 and step 9 cost nothing. Only step 8 spends funds.

## Why it only makes sense on a phone

You meet new tokens in the real world and on other screens: a QR on a poster at a meetup, a code on a friend's phone, a link in a group chat. Dawn Scan uses the camera to read the code, haptics to tell you the verdict, and the Seeker's Seed Vault (through Mobile Wallet Adapter) to sign the trade on the spot. A desktop can't scan a poster, and a browser extension can't buzz in your hand.

## How CoinGecko API is used

CoinGecko is the data behind every screen. The app never holds the API key: it calls the Dawn Markets backend, which calls CoinGecko with the key, caches each answer in Redis, and returns small shapes for the phone ([`packages/server/src/seeker.ts`](../packages/server/src/seeker.ts), routes in [`apps/api/src/routes/seeker.ts`](../apps/api/src/routes/seeker.ts)).

| Screen | CoinGecko endpoint |
| --- | --- |
| Discover: trending | `/onchain/networks/solana/trending_pools` |
| Discover: SOL, SKR, JUP, BONK | `/simple/price` |
| Discover: tokenized stocks | `/coins/markets?category=xstocks-ecosystem`, with Solana mints from `/coins/list?include_platform=true` |
| Token: price, market cap, liquidity, pools | `/onchain/networks/solana/tokens/{mint}?include=top_pools` |
| Token: safety verdict | `/onchain/networks/solana/tokens/{mint}/info` (GT score, mint and freeze authority, honeypot, holder distribution) |
| Token: top holders | `/onchain/networks/solana/tokens/{mint}/top_holders` |
| Token: price chart | `/onchain/networks/solana/pools/{pool}/ohlcv/hour` |
| Wallet: holdings value | `/onchain/simple/networks/solana/token_price/{mints}` and `/onchain/networks/solana/tokens/multi/{mints}` |

The safety verdict is computed from CoinGecko's token info and pool data by `safetyChecks()` (unit-tested in [`packages/server/test/seeker-safety.test.ts`](../packages/server/test/seeker-safety.test.ts)). CoinGecko is credited on every screen that shows its data, with a link to CoinGecko.

## How Solana Mobile is used

- **Mobile Wallet Adapter** via `@wallet-ui/react-native-web3js` (from the Solana Mobile `expo-web3js-minimal` template):
  - `connect()` authorizes the app with the phone's wallet (Seed Vault on Seeker, or Phantom, Solflare and others on Android).
  - `signIn()` does Sign In With Solana, proving wallet ownership at no cost.
  - `signTransaction()` signs each Jupiter swap in the wallet. The signed transaction goes to Jupiter's execute endpoint through the backend; the server never holds or uses the user's keys.
- **Seeker-native touches**: camera QR scanning (`expo-camera`), haptic verdicts (`expo-haptics`), SKR price on the home screen, dark UI sized for the Seeker's screen.
- Runs on **Solana mainnet**: real prices, real swaps.

## Built during the hackathon (from Dec 1)

Dawn Markets (the website at trydawn.xyz) is the existing project. Everything in this folder, and the `/v1/seeker` backend that serves it, is new and was built for this hackathon:

- the native Android app in `seeker/` (Discover, Scan, Token safety and trading, Wallet). The QR scanner and the safety verdict are new features that the website doesn't have;
- `packages/server/src/seeker.ts` and `apps/api/src/routes/seeker.ts`: the CoinGecko proxy, the safety checks, wallet valuation, and swap building and relaying for wallets connected through Mobile Wallet Adapter.

## Credits

Market data by [CoinGecko](https://www.coingecko.com/en/api). Swaps routed by [Jupiter](https://jup.ag). Built on the [Solana Mobile](https://solanamobile.com) Expo template.
