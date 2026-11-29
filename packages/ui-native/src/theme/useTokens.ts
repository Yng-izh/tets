/**
 * 组件层获取 token 的唯一入口。
 *
 * 为什么要有 hook 而不是让组件直接 import tokens：主题要同时跟「用户的外观偏好」和系统深色模式走。
 *   · 偏好（跟随系统 / 浅色 / 深色）来自 `themePreference.ts` 的外部 store（App 层的设置 store 写入）；
 *   · 系统方案只有 RN 的 `useColorScheme()` 拿得到。
 * 选色/回落的判断在 `resolveScheme` / `pickTokens` / `normalizeScheme`（纯函数），所以逻辑仍然可测，
 * hook 里只剩两次读取。偏好是 `system`（缺省）时行为与改动前完全一致。
 */
import { useSyncExternalStore } from 'react'
import { useColorScheme } from 'react-native'

import { getThemePreference, resolveScheme, subscribeThemePreference } from './themePreference.js'
import { normalizeScheme, pickTokens, type ColorScheme, type Tokens } from './tokens.js'

export function useTokens(): Tokens {
  const system = useColorScheme()
  const preference = useSyncExternalStore(subscribeThemePreference, getThemePreference, getThemePreference)
  return pickTokens(resolveScheme(preference, system === 'dark' || system === 'light' ? system : null))
}

export { pickTokens, normalizeScheme }
export type { ColorScheme, Tokens }
