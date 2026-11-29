/** 设置路由：同一弹层容器内切换内容。其他页面由 (screen) 提供唯一入口。 */
import { Stack } from 'expo-router'
import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'

const OPTIONS = { headerShown: false, animation: 'none', contentStyle: { backgroundColor: 'transparent' } } as const

export default function MainGroupLayout(): ReactNode {
  return (
    <View style={styles.scrim}>
      <Stack screenOptions={OPTIONS}>
        <Stack.Screen name="settings" />
      </Stack>
    </View>
  )
}

const styles = StyleSheet.create({
  scrim: { flex: 1, backgroundColor: 'rgba(0, 0, 0, 0.36)' },
})
