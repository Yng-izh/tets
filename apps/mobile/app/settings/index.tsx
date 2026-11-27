/**
 * 设置首页占位壳。设置项由 w8-18/P5 移植；这里只保留通往「数据保护」的路由，
 * 因为那是启动五态里唯一有安全语义的入口（只读安全模式 / 恢复）。
 */
import { Link } from 'expo-router'
import type { ReactNode } from 'react'
import { Text, View } from 'react-native'

export default function SettingsScreen(): ReactNode {
  return (
    <View style={{ flex: 1, padding: 24, gap: 12 }}>
      <Text style={{ fontSize: 18, fontWeight: '600' }}>设置</Text>
      <Link href="/settings/data-protection">数据保护</Link>
    </View>
  )
}
