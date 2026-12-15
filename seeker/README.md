# Dawn Scan: scan before you buy, on Seeker

**Point your Seeker at any Solana token's QR code and know in two seconds whether it's safe to buy. Then buy it, signed by your own wallet, without leaving the app.**

Dawn Scan is a native Android app for the Solana Seeker (and any Android phone) built on the Solana Mobile Expo template. It turns CoinGecko's on-chain token data into a plain-language safety verdict, and trades through Mobile Wallet Adapter so your keys never leave your wallet.

- 📷 **Scan**: point the camera at a QR code, a Solana Pay code, or a token link (Jupiter, pump.fun, Solscan, a DEX). Haptics tell you the verdict before you read it: one tap for OK, a buzz for risk.
- 🛡️ **Safety check**: CoinGecko trust score, mint and freeze authority, honeypot flag, holder concentration, liquidity and pool age, each explained in one line.
- 🔥 **Discover**: trending Solana tokens, tokenized stocks (xStocks), and SOL, SKR, JUP, BONK prices.
- 💸 **Trade**: buy or sell any token with SOL or USDC. Jupiter routes it; your wallet signs it on the phone.
- 👛 **Wallet**: connect with Mobile Wallet Adapter, Sign In With Solana, and see your holdings valued by CoinGecko.

**APK:** see the [latest release](https://github.com/Sayangenri/Dawn/releases) · **Website (same backend):** https://trydawn.xyz

| Discover | Scan | Safety verdict | Wallet |
| --- | --- | --- | --- |
| ![Discover](docs/discover.png) | ![Scan](docs/scan.png) | ![Token](docs/token.png) | ![Wallet](docs/wallet.png) |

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

## Setup

Requirements: Node 20+, JDK 17, Android SDK (API 37) with NDK 27.1, and an Android device or emulator with a Mobile Wallet Adapter wallet ([Fake Wallet](https://github.com/solana-mobile/mobile-wallet-adapter/releases) works for testing).

```bash
cd seeker
cp .env.example .env        # optional: point EXPO_PUBLIC_API_URL at your own backend
npm install
npm run android             # builds a dev client and installs it on the connected device or emulator
```

Release APK:

```bash
npx expo prebuild -p android
cd android && ./gradlew assembleRelease
# APK: android/app/build/outputs/apk/release/app-release.apk
```

To run your own backend, see the repository root: the server needs `COINGECKO_API_KEY` (and `COINGECKO_PLAN=pro` for a paid key), plus Redis.

## Built during the hackathon (from Dec 1)

Dawn Markets (the website at trydawn.xyz) is the existing project. Everything in this folder, and the `/v1/seeker` backend that serves it, is new and was built for this hackathon:

- the native Android app in `seeker/` (Discover, Scan, Token safety and trading, Wallet);
- `packages/server/src/seeker.ts` and `apps/api/src/routes/seeker.ts`: the CoinGecko proxy, the safety checks, wallet valuation, and swap building and relaying for wallets connected through Mobile Wallet Adapter.

## Credits

Market data by [CoinGecko](https://www.coingecko.com/en/api). Swaps routed by [Jupiter](https://jup.ag). Built on the [Solana Mobile](https://solanamobile.com) Expo template.
