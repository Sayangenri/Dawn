import Clipboard from '@react-native-clipboard/clipboard'
import { useQuery } from '@tanstack/react-query'
import * as Haptics from 'expo-haptics'
import { router } from 'expo-router'
import { useMobileWallet } from '@wallet-ui/react-native-web3js'
import { useState } from 'react'
import { Pressable, RefreshControl, ScrollView, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Button, Card, Change, ErrorNote, GeckoAttribution, Loading, SectionTitle, TokenLogo, styles } from '@/components/ui'
import { AppConfig } from '@/constants/app-config'
import { colors } from '@/constants/theme'
import { api } from '@/lib/api'
import { amount, short, usd } from '@/lib/format'
import { formatError } from '@/utils/format-error'

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

export default function WalletScreen() {
  const { account, connect, disconnect, signIn } = useMobileWallet()
  const address = account?.address.toBase58()
  const [busy, setBusy] = useState<'connect' | 'signin' | null>(null)
  const [signedIn, setSignedIn] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const portfolio = useQuery({
    queryKey: ['portfolio', address],
    queryFn: () => api.portfolio(address!),
    enabled: !!address,
    refetchInterval: 30_000,
  })

  async function run(kind: 'connect' | 'signin', fn: () => Promise<void>) {
    setBusy(kind)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(formatError(e))
    } finally {
      setBusy(null)
    }
  }

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={portfolio.isRefetching} onRefresh={() => void portfolio.refetch()} tintColor={colors.accent} />}
      >
        <Text style={styles.h1}>Wallet</Text>

        {!account ? (
          <Card style={{ gap: 12 }}>
            <Text style={styles.h2}>Connect your Seeker wallet</Text>
            <Text style={styles.rowSub}>
              Dawn Scan connects through Mobile Wallet Adapter, so your keys never leave your wallet (Seed Vault on Seeker, or any Solana wallet on Android). Every trade is shown in your wallet for you to approve.
            </Text>
            <Button title="Connect wallet" loading={busy === 'connect'} onPress={() => void run('connect', async () => void (await connect()))} />
          </Card>
        ) : (
          <>
            <Card style={{ gap: 12 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <View style={{ gap: 2 }}>
                  <Text style={styles.rowSub}>{account.label ?? 'Connected wallet'}</Text>
                  <Pressable
                    onPress={() => {
                      Clipboard.setString(address!)
                      void Haptics.selectionAsync()
                    }}
                  >
                    <Text style={[styles.rowTitle, { fontSize: 18 }]}>{short(address!, 6)} ⧉</Text>
                  </Pressable>
                </View>
                <Button title="Disconnect" variant="ghost" onPress={() => void disconnect().then(() => setSignedIn(null))} style={{ paddingHorizontal: 14, paddingVertical: 10 }} />
              </View>
              <View style={{ gap: 2 }}>
                <Text style={styles.rowSub}>Value</Text>
                <Text style={[styles.h1, { fontSize: 34 }]}>{portfolio.data ? usd(portfolio.data.totalUsd) : '—'}</Text>
              </View>
              {signedIn ? (
                <Text style={{ color: colors.up }}>✓ Signed in. Signature {signedIn.slice(0, 16)}…</Text>
              ) : (
                <Button
                  title="Sign in with Solana"
                  variant="ghost"
                  loading={busy === 'signin'}
                  onPress={() =>
                    void run('signin', async () => {
                      const out = await signIn({
                        domain: 'trydawn.xyz',
                        uri: AppConfig.uri,
                        address,
                        statement: 'Sign in to Dawn Scan. This proves you own this wallet and costs nothing.',
                      })
                      setSignedIn(hex(out.signature))
                      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
                    })
                  }
                />
              )}
            </Card>

            <SectionTitle>Holdings</SectionTitle>
            {portfolio.isLoading ? <Loading label="Valuing your tokens with CoinGecko…" /> : null}
            {portfolio.error ? <ErrorNote message={(portfolio.error as Error).message} onRetry={() => void portfolio.refetch()} /> : null}
            {portfolio.data ? (
              <Card style={{ paddingVertical: 4 }}>
                {portfolio.data.holdings.length === 0 ? <Text style={[styles.rowSub, { padding: 12 }]}>This wallet holds no tokens yet.</Text> : null}
                {portfolio.data.holdings.map((h) => (
                  <Pressable
                    key={h.mint}
                    onPress={() => router.push({ pathname: '/token/[mint]', params: { mint: h.mint } })}
                    style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}
                  >
                    <TokenLogo uri={h.imageUrl} symbol={h.symbol} />
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={styles.rowTitle}>{h.symbol}</Text>
                      <Text style={styles.rowSub}>
                        {amount(h.amount)} · {usd(h.priceUsd)}
                      </Text>
                    </View>
                    <View style={{ alignItems: 'flex-end', gap: 2 }}>
                      <Text style={styles.rowTitle}>{usd(h.valueUsd)}</Text>
                      <Change value={h.change24hPct} style={{ fontSize: 13 }} />
                    </View>
                  </Pressable>
                ))}
              </Card>
            ) : null}
          </>
        )}

        {error ? <Text style={{ color: colors.down }}>{error}</Text> : null}
        <GeckoAttribution />
      </ScrollView>
    </SafeAreaView>
  )
}
