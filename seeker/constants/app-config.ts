import { SolanaCluster } from '@wallet-ui/react-native-web3js'

export class AppConfig {
  static name = 'Dawn Scan'
  static uri = 'https://trydawn.xyz'
  /**
   * The Dawn Markets API. It holds the CoinGecko key and proxies every CoinGecko call, so no key ships in the APK.
   * Point it at your own backend with EXPO_PUBLIC_API_URL.
   */
  static apiUrl = process.env.EXPO_PUBLIC_API_URL ?? 'https://dawn-markets-api.onrender.com'
  static networks: SolanaCluster[] = [
    {
      id: 'solana:mainnet',
      label: 'Mainnet',
      url: process.env.EXPO_PUBLIC_SOLANA_RPC_URL ?? 'https://api.mainnet-beta.solana.com',
    },
  ]
}

export const MINTS = {
  SOL: 'So11111111111111111111111111111111111111112',
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
} as const
