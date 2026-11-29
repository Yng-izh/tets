/**
 * `(main)` 分组布局 —— 整屏页的返回入口 + 设置弹层容器。
 *
 * 旧版 Android App 里「设置 / 钱包 / 本机快照 / 模型配置」都是 `android.app.Dialog` 弹层，
 * 点遮罩或按返回键就能关；迁到 Expo Router 后它们变成整屏路由，而路由层不给 header
 * 就没有返回入口 —— 用户进去了出不来。这一层存在的唯一理由就是把返回键补上。
 *
 * 两类页面在这里只差一件事：
 *   · 设置各页要**透出被压暗的聊天页**（旧版弹层外观），所以 `contentStyle` 透明、header 关掉，
 *     外壳由 `SettingsDialogShell` 自绘；
 *   · 钱包 / 模型 / 数据保护是整屏替换，各自页面根节点铺不透明底，用系统 header 的返回键。
 *
 * 返回键统一走 `BackToChatButton`：能回上一屏就回上一屏（组内跳转），
 * 否则回聊天主界面 —— 从 `/` 直接进来时本 Stack 里只有一屏，`router.back()` 无事可做。
 *
 * 返回键的读屏标签走 i18n（`settings.action.backToChat`），本文件不出现硬编码中文。
 */
import { Stack, useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useCallback } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'

import { translateUntrusted } from '../../../../src/i18n/index.js'
import { MOBILE_THEME } from '../../src/shell/providers.js'

/** 返回入口：先试上一屏，回不去就回聊天。两条回落都必须有。 */
const BackToChatButton = (): ReactNode => {
  const router = useRouter()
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
      <Text style={styles.backGlyph}>‹</Text>
    </Pressable>
  )
}

export default function MainGroupLayout(): ReactNode {
  // 稳定的渲染函数：`headerLeft` 每次 render 换新函数会让原生 header 反复重建。
  const renderBack = useCallback(() => <BackToChatButton />, [])
  return (
    // 遮罩只在这一层画一次（旧版实测：白 255 → 159/160/160，即黑色 37.6%）。
    // 设置各页透明，透出压暗后的聊天页；整屏页自己铺底色盖住它。
    <View style={styles.scrim}>
      <Stack
        screenOptions={{
          contentStyle: { backgroundColor: MOBILE_THEME.color.background },
          // 旧版这些页面是弹层，关掉只需一次点击；这里让每一屏都有返回键。
          headerShown: true,
          // 标题留给页面自绘，header 只承担「返回」这一个职责。
          headerTitle: '',
          // 用显式 headerLeft，就不用平台默认返回键（否则「能回」的屏上会出现两个箭头）。
          headerBackVisible: false,
          headerLeft: renderBack,
          headerStyle: { backgroundColor: MOBILE_THEME.color.background },
          headerTintColor: MOBILE_THEME.color.text,
          headerShadowVisible: false,
        }}
      >
        {/* 会话抽屉：自绘标题行 + 自带「返回聊天」链接，重复叠 header 就是双标题 + 双返回。 */}
        <Stack.Screen name="sessions" options={{ headerShown: false }} />
        {/* 设置：旧版是铺满到底部的弹层，没有系统 header，外壳由 SettingsDialogShell 自绘。 */}
        <Stack.Screen name="settings" options={SETTINGS_SCREEN_OPTIONS} />
        {/*
          设置子页只剩深链入口：正常导航已经改成弹层内部切页（`/(main)/settings.tsx` 容器），
          这些路由只做重定向，所以同样不要系统 header。
        */}
        <Stack.Screen name="settings/general" options={SETTINGS_SCREEN_OPTIONS} />
        <Stack.Screen name="settings/account" options={SETTINGS_SCREEN_OPTIONS} />
        <Stack.Screen name="settings/profile" options={SETTINGS_SCREEN_OPTIONS} />
        <Stack.Screen name="settings/appearance" options={SETTINGS_SCREEN_OPTIONS} />
        <Stack.Screen name="settings/voice" options={SETTINGS_SCREEN_OPTIONS} />
        <Stack.Screen name="settings/data" options={SETTINGS_SCREEN_OPTIONS} />
        <Stack.Screen name="settings/announce" options={SETTINGS_SCREEN_OPTIONS} />
        {/* 钱包 / 模型来源 / 数据保护：整屏替换，页面自绘标题，header 只留返回键。 */}
        <Stack.Screen name="wallet" />
        <Stack.Screen name="models" />
        <Stack.Screen name="data-protection" />
      </Stack>
    </View>
  )
}

/** 设置各页：不要系统 header、不要自己的底色（透出遮罩下的聊天页）、页间切换不做滑动。 */
const SETTINGS_SCREEN_OPTIONS = {
  headerShown: false,
  animation: 'none',
  contentStyle: { backgroundColor: 'transparent' },
} as const

const styles = StyleSheet.create({
  scrim: {
    flex: 1,
    // 旧版实测的压暗值：纯白被压到 #9f9f9f 左右，即黑色 37.6%。
    backgroundColor: 'rgba(0, 0, 0, 0.376)',
  },
  backButton: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backGlyph: {
    fontSize: 28,
    lineHeight: 32,
    color: MOBILE_THEME.color.text,
  },
})
