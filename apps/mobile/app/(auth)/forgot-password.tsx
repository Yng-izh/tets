/**
 * 忘记密码 / 重置密码路由（W14-02 子项 A4）。**只有接线**。
 *
 * 一屏两态（发码 → 输码 + 新密码），与 `passwordResetViewModel.ts` 的两步一一对应；
 * 放在同一个路由里，用户按系统返回键就能直接回到登录页，不需要跨两个栈回退。
 */
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useMemo } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { PasswordResetScreen } from '../../src/presentation/accounts/PasswordResetScreen.js'
import { createAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import { usePasswordResetController } from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

export default function ForgotPasswordRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useMemo(() => createAuthTranslator('zh'), [])
  /** 状态栏 / 导航条让位：全站唯一入口见 `src/shell/screenInsets.ts`（缺省 0 会让标题压进状态栏） */
  const insets = useScreenInsets()
  const nav = useMemo(() => ({ onBackToLogin: () => router.replace('/login') }), [router])
  const controller = usePasswordResetController(deps, nav)
  return <PasswordResetScreen view={controller.view} t={t} insets={insets} {...controller.handlers} />
}
