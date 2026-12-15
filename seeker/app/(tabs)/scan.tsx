import Clipboard from '@react-native-clipboard/clipboard'
import { CameraView, useCameraPermissions } from 'expo-camera'
import * as Haptics from 'expo-haptics'
import { router, useFocusEffect } from 'expo-router'
import { useCallback, useRef, useState } from 'react'
import { KeyboardAvoidingView, ScrollView, Text, TextInput, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Button, Card, GeckoAttribution, styles } from '@/components/ui'
import { colors, radius } from '@/constants/theme'
import { mintFromScan } from '@/lib/scan'

export default function ScanScreen() {
  const [permission, requestPermission] = useCameraPermissions()
  const [focused, setFocused] = useState(false)
  const [typed, setTyped] = useState('')
  const [note, setNote] = useState<string | null>(null)
  const handled = useRef(false)

  // The camera runs only while this tab is on screen, and each visit can scan once.
  useFocusEffect(
    useCallback(() => {
      handled.current = false
      setFocused(true)
      return () => setFocused(false)
    }, []),
  )

  const open = useCallback((raw: string, fromCamera: boolean) => {
    const mint = mintFromScan(raw)
    if (!mint) {
      setNote(fromCamera ? "That code doesn't hold a Solana token address." : "That isn't a Solana token address.")
      if (fromCamera) void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)
      handled.current = false
      return
    }
    setNote(null)
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)
    router.push({ pathname: '/token/[mint]', params: { mint, scanned: fromCamera ? '1' : '0' } })
  }, [])

  return (
    <SafeAreaView style={styles.screen} edges={['top']}>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="height">
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <View style={{ gap: 4 }}>
            <Text style={styles.h1}>Scan</Text>
            <Text style={styles.rowSub}>A QR code, a Solana Pay code, or a link to a token on Jupiter, pump.fun, Solscan or a DEX.</Text>
          </View>

          <View style={{ borderRadius: radius.lg, overflow: 'hidden', aspectRatio: 1, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border }}>
            {permission?.granted ? (
              focused ? (
                <CameraView
                  style={{ flex: 1 }}
                  facing="back"
                  barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                  onBarcodeScanned={({ data }) => {
                    if (handled.current) return
                    handled.current = true
                    open(data, true)
                  }}
                />
              ) : null
            ) : (
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 14 }}>
                <Text style={[styles.body, { textAlign: 'center' }]}>Dawn Scan uses your camera only to read QR codes. Nothing is recorded.</Text>
                <Button title="Allow camera" onPress={() => void requestPermission()} style={{ alignSelf: 'stretch' }} />
              </View>
            )}
            {permission?.granted ? (
              <View pointerEvents="none" style={{ position: 'absolute', top: '18%', left: '18%', right: '18%', bottom: '18%', borderWidth: 3, borderColor: colors.text, borderRadius: 24, opacity: 0.85 }} />
            ) : null}
          </View>

          {note ? <Text style={{ color: colors.warn }}>{note}</Text> : null}

          <Card style={{ gap: 10 }}>
            <Text style={styles.rowSub}>Or paste a token address</Text>
            <TextInput
              value={typed}
              onChangeText={setTyped}
              placeholder="Token address or link"
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              onSubmitEditing={() => typed.trim() && open(typed, false)}
              style={[styles.input, { fontSize: 15 }]}
            />
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button
                title="Paste"
                variant="ghost"
                style={{ flex: 1 }}
                onPress={async () => {
                  const text = await Clipboard.getString()
                  setTyped(text)
                }}
              />
              <Button title="Check token" style={{ flex: 2 }} disabled={!typed.trim()} onPress={() => open(typed, false)} />
            </View>
          </Card>

          <GeckoAttribution />
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  )
}
