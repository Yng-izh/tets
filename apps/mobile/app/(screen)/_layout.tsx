/**
 * `(screen)` 分组布局 —— 整屏页的**普通不透明推屏**（不是弹层）。
 *
 * 为什么必须单独分组：钱包 / 模型来源 / 数据保护 / 会话抽屉都是「换屏」而不是「盖一层」，
 * 但此前它们和设置一起放在 `(main)` 里，而 `(main)` 由根布局以 `presentation: 'transparentModal'`
 * 呈现 —— 于是聊天页被保留在下面，每次进这些页面都要做一次整屏透明合成，切页卡顿是结构性的。
 * 挪到本分组后，它们走普通 Stack 推屏：聊天页正常 detach，返回时再重建（聊天状态由
 * `ChatScreenPortsProvider` 与仓储持有，不依赖页面实例存活）。
 *
 * 分组名带括号不参与 URL，所以 `/wallet`、`/models`、`/data-protection`、`/sessions`
 * 四条地址与搬迁前完全一致，任何 `router.push` 目标都不用改。
 *
 * 本文件只做三件事：
 *   1. 不透明底色 —— 这些页面自己画满屏内容，底下不该透出任何东西；
 *   2. 每屏一个显式返回键 —— 从 `/`（聊天，不在本分组内）直接进来时栈里只有一屏，
 *      `router.back()` 无事可做，必须回落 `router.replace('/')`；
 *   3. header 不放标题文字 —— 四个页面都自绘标题（`WalletScreen` / `ModelsScreen` /
 *      `ProtectionScreen` 的 `AppText variant="title"`、`sessions.tsx` 的 `styles.title` 行），
 *      再给 header 一个标题就是双标题。
 *
 * V3 使用原生淡入淡出转场，系统减弱动态效果时关闭动画。
 */
import { Stack, useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useCallback } from 'react'
import { useReducedMotion } from 'react-native-reanimated'
import { Pressable, StyleSheet, Text } from 'react-native'

import { translateUntrusted } from '../../../../src/i18n/index.js'
import { useMobileTheme } from '../../src/shell/providers.js'

/**
 * 返回按钮：能回上一屏就回上一屏（组内跳转），否则回聊天主界面。
 *
 * 两种回落都必须有：从聊天直接进 `/wallet` 时本 Stack 里只有一屏（`canGoBack()` 为假），
 * 只写 `router.back()` 的话用户按了没有反应 —— 那等于返回入口没做。
 */
const BackToChatButton = (): ReactNode => {
  const router = useRouter()
  const theme = useMobileTheme()
  const onPress = useCallback(() => {
    if (router.canGoBack()) {
      router.back()
      return
    }
    router.replace('/')
  }, [router])
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={translateUntrusted('settings.action.backToChat')}
      onPress={onPress}
      hitSlop={12}
      style={styles.backButton}
    >
      <Text style={[styles.backGlyph, { color: theme.color.text }]}>‹</Text>
    </Pressable>
  )
}

export default function ScreenGroupLayout(): ReactNode {
  const reducedMotion = useReducedMotion()
  const theme = useMobileTheme()
  // 稳定的渲染函数：`headerLeft` 每次 render 换新函数会让原生 header 反复重建。
  const renderBack = useCallback(() => <BackToChatButton />, [])
  return (
    // 不要再往 Stack 外面包 View：包了以后 Android 上这一组的 native header 不再渲染
    // （真机实测：返回键整个消失）。不透明底由各页面自己的根节点给。
    <Stack
      screenOptions={{
        contentStyle: { backgroundColor: theme.color.surface },
        headerShown: true,
        animation: reducedMotion ? 'none' : 'fade',
        animationDuration: 180,
        // 标题留给页面自绘（见文件头第 3 条），header 只承担「返回」这一个职责。
        headerTitle: '',
        // 用显式 headerLeft，就不用平台默认返回键（否则「能回」的屏上会出现两个箭头）。
        headerBackVisible: false,
        headerLeft: renderBack,
        headerStyle: { backgroundColor: theme.color.surface },
        headerTintColor: theme.color.text,
        headerShadowVisible: false,
      }}
    >
      {/* 会话抽屉：自绘标题行 + 自带「返回聊天」链接，重复叠 header 就是双标题 + 双返回。 */}
      <Stack.Screen name="sessions" options={{ headerShown: false }} />
      {/* 钱包：WalletScreen 自绘 `wallet.title`。 */}
      <Stack.Screen name="wallet" options={{ headerShown: false }} />
      {/* 模型来源：ModelsScreen 自绘 `models.title`。 */}
      <Stack.Screen name="models" options={{ headerShown: false }} />
      {/* 数据保护：ProtectionScreen 自绘 `protection.title`。 */}
      <Stack.Screen name="data-protection" options={{ headerShown: false }} />
    </Stack>
  )
}

const styles = StyleSheet.create({
  backButton: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backGlyph: {
    fontSize: 28,
    lineHeight: 32,
  },
})
