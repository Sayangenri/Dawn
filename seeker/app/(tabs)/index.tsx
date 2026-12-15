import { useQuery } from '@tanstack/react-query'
import { router } from 'expo-router'
import { useState } from 'react'
import { Pressable, RefreshControl, ScrollView, Text, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Card, Change, ErrorNote, GeckoAttribution, Loading, SectionTitle, Segmented, TabIcon, TokenRow, styles } from '@/components/ui'
import { colors } from '@/constants/theme'
import { api } from '@/lib/api'
import { age, compactUsd, usd } from '@/lib/format'

export default function DiscoverScreen() {
  const home = useQuery({ queryKey: ['home'], queryFn: api.home, refetchInterval: 30_000 })
  const [list, setList] = useState<'trending' | 'stocks'>('trending')
  const items = list === 'trending' ? home.data?.trending : home.data?.stocks

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={home.isRefetching} onRefresh={() => void home.refetch()} tintColor={colors.accent} />}
      >
        <View style={{ gap: 4 }}>
          <Text style={styles.h1}>Dawn Scan</Text>
          <Text style={styles.rowSub}>Scan any Solana token before you buy it. Then buy it from your Seeker.</Text>
        </View>

        <Pressable onPress={() => router.push('/scan')}>
          <Card style={{ flexDirection: 'row', alignItems: 'center', gap: 14, backgroundColor: colors.cardHigh }}>
            <View style={{ width: 48, height: 48, borderRadius: 14, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' }}>
              <TabIcon name="scan" color={colors.text} />
            </View>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={[styles.rowTitle, { fontSize: 17 }]}>Scan a token</Text>
              <Text style={styles.rowSub}>Point your camera at a QR code or a token link for an instant safety check.</Text>
            </View>
          </Card>
        </Pressable>

        {home.isLoading ? <Loading label="Fetching prices from CoinGecko…" /> : null}
        {home.error ? <ErrorNote message={(home.error as Error).message} onRetry={() => void home.refetch()} /> : null}

        {home.data ? (
          <>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 10 }}>
              {home.data.majors.map((m) => (
                <Pressable key={m.mint} onPress={() => router.push({ pathname: '/token/[mint]', params: { mint: m.mint } })}>
                  <Card style={{ width: 132, gap: 4 }}>
                    <Text style={styles.rowSub}>{m.symbol}</Text>
                    <Text style={[styles.rowTitle, { fontSize: 17 }]}>{usd(m.priceUsd)}</Text>
                    <Change value={m.change24hPct} style={{ fontSize: 13 }} />
                  </Card>
                </Pressable>
              ))}
            </ScrollView>

            <SectionTitle
              right={
                <Segmented
                  value={list}
                  onChange={setList}
                  options={[
                    { value: 'trending', label: 'Trending' },
                    { value: 'stocks', label: 'Stocks' },
                  ]}
                />
              }
            >
              {list === 'trending' ? 'Trending on Solana' : 'Tokenized stocks'}
            </SectionTitle>

            <Card style={{ paddingVertical: 4 }}>
              {(items ?? []).length === 0 ? <Text style={[styles.rowSub, { padding: 12 }]}>Nothing here right now.</Text> : null}
              {(items ?? []).map((item) => (
                <TokenRow
                  key={item.mint}
                  item={item}
                  subtitle={
                    list === 'trending'
                      ? [`Liq ${compactUsd(item.liquidityUsd)}`, `Vol ${compactUsd(item.volume24hUsd)}`, age(item.ageHours)].filter(Boolean).join(' · ')
                      : item.name
                  }
                />
              ))}
            </Card>
          </>
        ) : null}

        <GeckoAttribution />
      </ScrollView>
    </SafeAreaView>
  )
}
