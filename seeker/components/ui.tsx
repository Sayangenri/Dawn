import { Image } from 'expo-image'
import * as WebBrowser from 'expo-web-browser'
import { router } from 'expo-router'
import { PropsWithChildren, ReactNode } from 'react'
import { ActivityIndicator, Pressable, StyleProp, StyleSheet, Text, TextStyle, View, ViewStyle } from 'react-native'
import Svg, { Circle, Defs, LinearGradient, Path, Polyline, Rect, Stop } from 'react-native-svg'
import { colors, radius } from '@/constants/theme'
import type { ListItem } from '@/lib/api'
import { compactUsd, pct, usd } from '@/lib/format'

export function Card({ children, style }: PropsWithChildren<{ style?: StyleProp<ViewStyle> }>) {
  return <View style={[styles.card, style]}>{children}</View>
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <View style={styles.sectionRow}>
      <Text style={styles.sectionTitle}>{children}</Text>
      {right}
    </View>
  )
}

export function Change({ value, style }: { value: number | null | undefined; style?: StyleProp<TextStyle> }) {
  const color = value === null || value === undefined ? colors.muted : value >= 0 ? colors.up : colors.down
  return <Text style={[{ color, fontVariant: ['tabular-nums'], fontWeight: '600' }, style]}>{pct(value)}</Text>
}

export function TokenLogo({ uri, symbol, size = 40 }: { uri: string | null | undefined; symbol: string; size?: number }) {
  if (uri) return <Image source={{ uri }} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.cardHigh }} />
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: colors.cardHigh, alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ color: colors.muted, fontWeight: '700', fontSize: size * 0.32 }}>{symbol.slice(0, 3).toUpperCase()}</Text>
    </View>
  )
}

export function TokenRow({ item, subtitle }: { item: ListItem; subtitle?: string | null }) {
  return (
    <Pressable
      onPress={() => router.push({ pathname: '/token/[mint]', params: { mint: item.mint } })}
      style={({ pressed }) => [styles.row, pressed && { opacity: 0.6 }]}
    >
      <TokenLogo uri={item.imageUrl} symbol={item.symbol} />
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={styles.rowTitle} numberOfLines={1}>
          {item.symbol}
        </Text>
        <Text style={styles.rowSub} numberOfLines={1}>
          {subtitle ?? item.name}
        </Text>
      </View>
      <View style={{ alignItems: 'flex-end', gap: 2 }}>
        <Text style={styles.rowTitle}>{usd(item.priceUsd)}</Text>
        <Change value={item.change24hPct} style={{ fontSize: 13 }} />
      </View>
    </Pressable>
  )
}

export function Stat({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flex: 1, gap: 2 }}>
      <Text style={styles.rowSub}>{label}</Text>
      <Text style={[styles.rowTitle, { fontSize: 15 }]}>{value}</Text>
    </View>
  )
}

export function Button({
  title,
  onPress,
  disabled,
  loading,
  variant = 'primary',
  style,
}: {
  title: string
  onPress: () => void
  disabled?: boolean
  loading?: boolean
  variant?: 'primary' | 'ghost' | 'danger'
  style?: StyleProp<ViewStyle>
}) {
  const bg = variant === 'primary' ? colors.accent : variant === 'danger' ? '#3a1d22' : colors.cardHigh
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || loading}
      style={({ pressed }) => [styles.button, { backgroundColor: bg, opacity: disabled ? 0.45 : pressed ? 0.75 : 1 }, style]}
    >
      {loading ? <ActivityIndicator color={colors.text} /> : <Text style={styles.buttonText}>{title}</Text>}
    </Pressable>
  )
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <View style={styles.segmented}>
      {options.map((o) => (
        <Pressable key={o.value} onPress={() => onChange(o.value)} style={[styles.segment, value === o.value && { backgroundColor: colors.text }]}>
          <Text style={{ color: value === o.value ? colors.bg : colors.muted, fontWeight: '600' }}>{o.label}</Text>
        </Pressable>
      ))}
    </View>
  )
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <View style={{ padding: 32, alignItems: 'center', gap: 12 }}>
      <ActivityIndicator color={colors.accent} />
      <Text style={styles.rowSub}>{label}</Text>
    </View>
  )
}

export function ErrorNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <Card style={{ gap: 10 }}>
      <Text style={{ color: colors.down }}>{message}</Text>
      {onRetry ? <Button title="Try again" variant="ghost" onPress={onRetry} /> : null}
    </Card>
  )
}

/** CoinGecko's attribution, shown wherever CoinGecko data is. Tapping opens CoinGecko. */
export function GeckoAttribution({ style }: { style?: StyleProp<ViewStyle> }) {
  return (
    <Pressable
      onPress={() => void WebBrowser.openBrowserAsync('https://www.coingecko.com/en/api')}
      style={[{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 12 }, style]}
    >
      <Svg width={16} height={16} viewBox="0 0 24 24">
        <Circle cx={12} cy={12} r={11} fill={colors.gecko} />
        <Circle cx={15} cy={9} r={3.2} fill="#fff" />
        <Circle cx={15.6} cy={9} r={1.6} fill="#222" />
      </Svg>
      <Text style={{ color: colors.muted, fontSize: 12 }}>
        Data by <Text style={{ color: colors.gecko, fontWeight: '700' }}>CoinGecko</Text>
      </Text>
    </Pressable>
  )
}

/** A filled line chart of closing prices. */
export function PriceChart({ points, width, height = 160 }: { points: { t: number; c: number }[]; width: number; height?: number }) {
  if (points.length < 2) {
    return (
      <View style={{ height, alignItems: 'center', justifyContent: 'center' }}>
        <Text style={styles.rowSub}>No chart yet</Text>
      </View>
    )
  }
  const values = points.map((p) => p.c)
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || max || 1
  const xy = points.map((p, i) => [(i / (points.length - 1)) * width, height - 8 - ((p.c - min) / span) * (height - 16)] as const)
  const line = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  const up = values[values.length - 1] >= values[0]
  const stroke = up ? colors.up : colors.down
  const area = `M0,${height} L${xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' L')} L${width},${height} Z`
  return (
    <Svg width={width} height={height}>
      <Defs>
        <LinearGradient id="fill" x1="0" y1="0" x2="0" y2="1">
          <Stop offset="0" stopColor={stroke} stopOpacity={0.28} />
          <Stop offset="1" stopColor={stroke} stopOpacity={0} />
        </LinearGradient>
      </Defs>
      <Path d={area} fill="url(#fill)" />
      <Polyline points={line} fill="none" stroke={stroke} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
    </Svg>
  )
}

export function TabIcon({ name, color }: { name: 'discover' | 'scan' | 'wallet'; color: string }) {
  return (
    <Svg width={24} height={24} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      {name === 'discover' ? (
        <>
          <Circle cx={12} cy={12} r={9} />
          <Path d="M15.5 8.5l-2 5-5 2 2-5z" />
        </>
      ) : name === 'scan' ? (
        <>
          <Path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" />
          <Path d="M7 12h10" />
        </>
      ) : (
        <>
          <Rect x={3} y={6} width={18} height={13} rx={2} />
          <Path d="M3 10h18M16 14.5h1.5" />
        </>
      )}
    </Svg>
  )
}

export const verdictStyle = {
  looks_ok: { label: 'Looks OK', color: colors.up, blurb: 'No red flags in CoinGecko’s checks.' },
  caution: { label: 'Be careful', color: colors.warn, blurb: 'A few things to know before you buy.' },
  high_risk: { label: 'High risk', color: colors.down, blurb: 'CoinGecko’s data shows serious red flags.' },
} as const

export const statusColor = { good: colors.up, warn: colors.warn, bad: colors.down, unknown: colors.faint } as const

export { compactUsd }

export const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 16, gap: 14, paddingBottom: 32 },
  card: { backgroundColor: colors.card, borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border, padding: 14 },
  h1: { color: colors.text, fontSize: 28, fontWeight: '800', letterSpacing: -0.5 },
  h2: { color: colors.text, fontSize: 20, fontWeight: '700' },
  body: { color: colors.text, fontSize: 15, lineHeight: 21 },
  sectionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 6 },
  sectionTitle: { color: colors.text, fontSize: 17, fontWeight: '700' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  rowTitle: { color: colors.text, fontSize: 16, fontWeight: '600', fontVariant: ['tabular-nums'] },
  rowSub: { color: colors.muted, fontSize: 13 },
  button: { borderRadius: radius.md, paddingVertical: 15, alignItems: 'center', justifyContent: 'center' },
  buttonText: { color: colors.text, fontSize: 16, fontWeight: '700' },
  segmented: { flexDirection: 'row', backgroundColor: colors.cardHigh, borderRadius: 999, padding: 4, alignSelf: 'flex-start' },
  segment: { paddingHorizontal: 16, paddingVertical: 8, borderRadius: 999 },
  input: {
    backgroundColor: colors.bg,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.border,
    color: colors.text,
    fontSize: 22,
    fontWeight: '600',
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
})
