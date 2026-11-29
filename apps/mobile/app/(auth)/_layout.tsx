/**
 * 账号分组布局（W14-02）。
 *
 * 用 `Stack` 而不是 `Slot`：登录 → 「发送验证码 → 输入码 → 设新密码」这类流程里，
 * 用户按系统返回要能回到上一屏；`Slot` 没有返回栈，返回键会直接退出应用。
 * `headerShown: false`：每屏自己画标题（`AppText variant="title"`），不用平台的导航条 ——
 * 平台导航条在深色模式下与自绘内容不一致，且会把两套标题拼在一起。
 */
import { Stack } from 'expo-router'
import type { ReactNode } from 'react'
import { useReducedMotion } from 'react-native-reanimated'

export default function AuthLayout(): ReactNode {
  const reducedMotion = useReducedMotion()
  return <Stack screenOptions={{ headerShown: false, animation: reducedMotion ? 'none' : 'fade', animationDuration: 180 }} />
}
