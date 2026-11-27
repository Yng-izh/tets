/**
 * 首页占位壳。真正的会话列表 / 聊天页属 w8-18（页面移植），本包只保证路由可达。
 *
 * 为什么留占位而不是搬半张页面：半成品页面会在真机验收里被当成「已完成」，
 * 而它背后的用例（send / regenerate / 附件上传）还没有移动端端口实现。
 */
import { Link } from 'expo-router'
import type { ReactNode } from 'react'
import { Text, View } from 'react-native'

export default function IndexScreen(): ReactNode {
  return (
    <View style={{ flex: 1, padding: 24, gap: 12 }}>
      <Text style={{ fontSize: 20, fontWeight: '600' }}>鲸落 · 移动端骨架</Text>
      <Text>会话与聊天页在 w8-18 移植；本包只提供路由外壳与装配层。</Text>
      <Link href="/settings">打开设置</Link>
    </View>
  )
}
