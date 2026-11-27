/**
 * 组件层获取 token 的唯一入口。
 *
 * 为什么要有 hook 而不是让组件直接 import tokens：主题要跟系统深色模式走，只有 RN 的
 * `useColorScheme()` 能拿到它；把这一行收在一个 hook 里，其余 8 个组件都不需要认识 RN 的
 * 主题 API，也不需要被测试桩。选色/回落的判断在 `pickTokens` / `normalizeScheme`（纯函数，
 * 见 theme/tokens.ts），所以逻辑仍然可测，hook 里只剩一次调用。
 */
import { useColorScheme } from 'react-native'

import { normalizeScheme, pickTokens, type ColorScheme, type Tokens } from './tokens.js'

export function useTokens(): Tokens {
  const scheme = useColorScheme()
  return pickTokens(normalizeScheme(scheme))
}

export { pickTokens, normalizeScheme }
export type { ColorScheme, Tokens }
