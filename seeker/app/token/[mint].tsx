import { useQuery, useQueryClient } from '@tanstack/react-query'
import { VersionedTransaction } from '@solana/web3.js'
import * as Haptics from 'expo-haptics'
import { Stack, useLocalSearchParams } from 'expo-router'
import * as WebBrowser from 'expo-web-browser'
import { useMobileWallet } from '@wallet-ui/react-native-web3js'
import { useEffect, useMemo, useState } from 'react'
import { KeyboardAvoidingView, RefreshControl, ScrollView, Text, TextInput, View, useWindowDimensions } from 'react-native'
import { fromByteArray, toByteArray } from 'react-native-quick-base64'
import { Button, Card, Change, ErrorNote, GeckoAttribution, Loading, PriceChart, SectionTitle, Segmented, Stat, TokenLogo, statusColor, styles, verdictStyle } from '@/components/ui'
import { MINTS } from '@/constants/app-config'
import { colors } from '@/constants/theme'
import { api, type SwapOrder, type TokenDetail } from '@/lib/api'
import { amount, compactUsd, fromRaw, short, toRaw, usd } from '@/lib/format'
import { formatError } from '@/utils/format-error'

export default function TokenScreen() {
  const { mint, scanned } = useLocalSearchParams<{ mint: string; scanned?: string }>()
  const token = useQuery({ queryKey: ['token', mint], queryFn: () => api.token(mint), refetchInterval: 30_000 })
  const { width } = useWindowDimensions()
  const t = token.data

  useEffect(() => {
    if (scanned === '1' && t) {
      void Haptics.notificationAsync(
        t.safety.verdict === 'high_risk' ? Haptics.NotificationFeedbackType.Error : t.safety.verdict === 'caution' ? Haptics.NotificationFeedbackType.Warning : Haptics.NotificationFeedbackType.Success,
      )
    }
  }, [scanned, t?.mint]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.bg }} behavior="height">
      <Stack.Screen options={{ title: t ? t.symbol : '' }} />
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={<RefreshControl refreshing={token.isRefetching} onRefresh={() => void token.refetch()} tintColor={colors.accent} />}
      >
        {token.isLoading ? <Loading label="Checking this token with CoinGecko…" /> : null}
        {token.error ? <ErrorNote message={(token.error as Error).message} onRetry={() => void token.refetch()} /> : null}
        {t ? (
          <>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <TokenLogo uri={t.imageUrl} symbol={t.symbol} size={52} />
              <View style={{ flex: 1 }}>
                <Text style={styles.h2} numberOfLines={1}>
                  {t.name}
                </Text>
                <Text style={styles.rowSub}>
                  {t.symbol} · {short(t.mint, 5)}
                </Text>
              </View>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 10 }}>
              <Text style={[styles.h1, { fontSize: 32 }]}>{usd(t.priceUsd)}</Text>
              <Change value={t.change24hPct} style={{ fontSize: 16 }} />
              <Text style={styles.rowSub}>24h</Text>
            </View>

            <Card style={{ paddingHorizontal: 0, paddingVertical: 10 }}>
              <PriceChart points={t.chart} width={width - 32} />
              <Text style={[styles.rowSub, { paddingHorizontal: 14, fontSize: 12 }]}>Last 3 days, hourly</Text>
            </Card>

            <Safety t={t} />

            <Card style={{ gap: 14 }}>
              <View style={{ flexDirection: 'row' }}>
                <Stat label="Market cap" value={compactUsd(t.marketCapUsd ?? t.fdvUsd)} />
                <Stat label="Liquidity" value={compactUsd(t.liquidityUsd)} />
              </View>
              <View style={{ flexDirection: 'row' }}>
                <Stat label="24h volume" value={compactUsd(t.volume24hUsd)} />
                <Stat label="FDV" value={compactUsd(t.fdvUsd)} />
              </View>
            </Card>

            <Trade t={t} />

            {t.topHolders.length ? (
              <>
                <SectionTitle>Top holders</SectionTitle>
                <Card style={{ gap: 8 }}>
                  {t.topHolders.slice(0, 6).map((h) => (
                    <View key={h.address} style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                      <Text style={styles.body}>
                        {h.rank}. {h.label ?? short(h.address, 5)}
                      </Text>
                      <Text style={[styles.body, { fontVariant: ['tabular-nums'] }]}>{h.pct !== null ? `${h.pct.toFixed(2)}%` : '—'}</Text>
                    </View>
                  ))}
                </Card>
              </>
            ) : null}

            {t.about?.description ? (
              <>
                <SectionTitle>About</SectionTitle>
                <Card style={{ gap: 10 }}>
                  <Text style={styles.rowSub} numberOfLines={6}>
                    {t.about.description}
                  </Text>
                  {t.about.website ? <Button title="Website" variant="ghost" onPress={() => void WebBrowser.openBrowserAsync(t.about!.website!)} /> : null}
                </Card>
              </>
            ) : null}

            <GeckoAttribution />
          </>
        ) : null}
      </ScrollView>
    </KeyboardAvoidingView>
  )
}

function Safety({ t }: { t: TokenDetail }) {
  const v = verdictStyle[t.safety.verdict]
  return (
    <Card style={{ gap: 12, borderColor: v.color, borderWidth: 1 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <View style={{ gap: 2, flex: 1 }}>
          <Text style={[styles.h2, { color: v.color }]}>{v.label}</Text>
          <Text style={styles.rowSub}>{v.blurb}</Text>
        </View>
        {t.safety.score !== null ? (
          <View style={{ alignItems: 'center' }}>
            <Text style={[styles.h1, { fontSize: 26, color: v.color }]}>{t.safety.score.toFixed(0)}</Text>
            <Text style={[styles.rowSub, { fontSize: 11 }]}>trust score</Text>
          </View>
        ) : null}
      </View>
      {t.safety.checks.map((c) => (
        <View key={c.label} style={{ flexDirection: 'row', gap: 10, alignItems: 'flex-start' }}>
          <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: statusColor[c.status], marginTop: 5 }} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.body, { fontWeight: '600' }]}>{c.label}</Text>
            <Text style={styles.rowSub}>{c.detail}</Text>
          </View>
        </View>
      ))}
    </Card>
  )
}

type Side = 'buy' | 'sell'
type Pay = 'SOL' | 'USDC'
const PAY = { SOL: { mint: MINTS.SOL, decimals: 9 }, USDC: { mint: MINTS.USDC, decimals: 6 } } as const

function Trade({ t }: { t: TokenDetail }) {
  const wallet = useMobileWallet()
  const queryClient = useQueryClient()
  const address = wallet.account?.address.toBase58()
  const [side, setSide] = useState<Side>('buy')
  const [pay, setPay] = useState<Pay>(t.mint === MINTS.SOL ? 'USDC' : 'SOL')
  const [text, setText] = useState('')
  const [quote, setQuote] = useState<{ order: SwapOrder; outDecimals: number; outSymbol: string; inSymbol: string } | null>(null)
  const [busy, setBusy] = useState<'quote' | 'swap' | 'connect' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const portfolio = useQuery({ queryKey: ['portfolio', address], queryFn: () => api.portfolio(address!), enabled: !!address })
  const holding = portfolio.data?.holdings.find((h) => h.mint === t.mint)
  const payOptions = useMemo(() => (['SOL', 'USDC'] as Pay[]).filter((p) => PAY[p].mint !== t.mint), [t.mint])
  const tradeable = t.decimals !== null && !(t.mint === MINTS.SOL && pay === 'SOL')

  useEffect(() => {
    setQuote(null)
    setError(null)
  }, [side, pay, text])

  const inDecimals = side === 'buy' ? PAY[pay].decimals : (t.decimals ?? 0)
  const inSymbol = side === 'buy' ? pay : t.symbol

  async function getQuote() {
    setError(null)
    setDone(null)
    if (!address) {
      setBusy('connect')
      try {
        await wallet.connect()
      } catch (e) {
        setError(formatError(e))
      } finally {
        setBusy(null)
      }
      return
    }
    const raw = toRaw(text, inDecimals)
    if (!raw || raw <= 0n) return setError('Enter an amount.')
    setBusy('quote')
    try {
      const order = await api.order({
        wallet: address,
        inputMint: side === 'buy' ? PAY[pay].mint : t.mint,
        outputMint: side === 'buy' ? t.mint : PAY[pay].mint,
        amount: raw.toString(),
      })
      setQuote({ order, outDecimals: side === 'buy' ? (t.decimals ?? 0) : PAY[pay].decimals, outSymbol: side === 'buy' ? t.symbol : pay, inSymbol })
    } catch (e) {
      setError(formatError(e))
    } finally {
      setBusy(null)
    }
  }

  async function swap() {
    if (!quote?.order.transaction) return
    setBusy('swap')
    setError(null)
    try {
      const tx = VersionedTransaction.deserialize(toByteArray(quote.order.transaction))
      // The wallet shows the trade and signs it on the phone. Dawn only relays the signed transaction to Jupiter.
      const signed = await wallet.signTransaction(tx)
      const res = await api.execute({ signedTransaction: fromByteArray(signed.serialize()), requestId: quote.order.requestId })
      if (!res.ok || !res.signature) throw new Error(res.error ?? "The trade didn't go through. Nothing moved.")
      setDone(res.signature)
      setQuote(null)
      setText('')
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
      void queryClient.invalidateQueries({ queryKey: ['portfolio'] })
    } catch (e) {
      setError(formatError(e))
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card style={{ gap: 12 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
        <Segmented
          value={side}
          onChange={setSide}
          options={[
            { value: 'buy', label: 'Buy' },
            { value: 'sell', label: 'Sell' },
          ]}
        />
        {payOptions.length > 1 ? <Segmented value={pay} onChange={setPay} options={payOptions.map((p) => ({ value: p, label: p }))} /> : null}
      </View>

      <View style={{ flexDirection: 'row', gap: 10, alignItems: 'center' }}>
        <TextInput
          value={text}
          onChangeText={setText}
          placeholder="0.00"
          placeholderTextColor={colors.faint}
          keyboardType="decimal-pad"
          style={[styles.input, { flex: 1 }]}
        />
        <Text style={[styles.rowTitle, { minWidth: 56 }]}>{inSymbol}</Text>
      </View>
      {side === 'sell' && holding ? (
        <Text style={styles.rowSub} onPress={() => setText(String(holding.amount))}>
          You hold {amount(holding.amount)} {t.symbol} · <Text style={{ color: colors.accent, fontWeight: '700' }}>Max</Text>
        </Text>
      ) : null}

      {quote ? (
        <View style={{ gap: 4 }}>
          <Text style={styles.body}>
            You get about{' '}
            <Text style={{ fontWeight: '700' }}>
              {amount(fromRaw(quote.order.outAmount, quote.outDecimals))} {quote.outSymbol}
            </Text>
          </Text>
          {quote.order.priceImpactPct !== null ? (
            <Text style={[styles.rowSub, Math.abs(quote.order.priceImpactPct) > 2 && { color: colors.warn }]}>
              Price impact {Math.abs(quote.order.priceImpactPct).toFixed(2)}%{quote.order.router ? ` · via ${quote.order.router}` : ''}
            </Text>
          ) : null}
        </View>
      ) : null}

      {quote?.order.cannotSign ? <Text style={{ color: colors.warn }}>{quote.order.cannotSign}</Text> : null}
      {quote ? (
        <Button title={`Sign in wallet & ${side}`} loading={busy === 'swap'} disabled={!quote.order.transaction} onPress={() => void swap()} />
      ) : (
        <Button
          title={!address ? 'Connect wallet to trade' : side === 'buy' ? `Get price for ${t.symbol}` : `Get price to sell ${t.symbol}`}
          loading={busy === 'quote' || busy === 'connect'}
          disabled={!tradeable}
          onPress={() => void getQuote()}
        />
      )}
      {t.safety.verdict === 'high_risk' && side === 'buy' ? <Text style={{ color: colors.down }}>CoinGecko flags this token as high risk. Only buy what you can afford to lose.</Text> : null}
      {error ? <Text style={{ color: colors.down }}>{error}</Text> : null}
      {done ? (
        <Text style={{ color: colors.up }} onPress={() => void WebBrowser.openBrowserAsync(`https://solscan.io/tx/${done}`)}>
          ✓ Done. View on Solscan ({short(done, 6)})
        </Text>
      ) : null}
      <Text style={[styles.rowSub, { fontSize: 12 }]}>Routed by Jupiter. Your wallet signs on this phone; Dawn never holds your keys.</Text>
    </Card>
  )
}
