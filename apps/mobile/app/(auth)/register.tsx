/**
 * 注册页路由（W14-02 子项 A2）。**只有接线**。
 *
 * 倒计时由控制器里的 `setInterval` 驱动（`useCooldownTicker`），页面本身不持有时钟。
 */
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useMemo } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { RegisterScreen } from '../../src/presentation/accounts/RegisterScreen.js'
import { createAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import { useRegisterController, type AuthNavigation } from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

export default function RegisterRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useMemo(() => createAuthTranslator('zh'), [])
  /** 状态栏 / 导航条让位：全站唯一入口见 `src/shell/screenInsets.ts`（缺省 0 会让标题压进状态栏） */
  const insets = useScreenInsets()
  const nav: AuthNavigation = useMemo(
    () => ({
      // 与登录页同一落点（见 login.tsx 文件头）：旧版没有独立账号页，成功后回「账户与消费」。
      onSignedIn: () => router.dismissTo('/settings/account'),
      onToRegister: () => router.push('/register'),
      onToLogin: () => router.replace('/login'),
      onForgotPassword: () => router.push('/forgot-password'),
      onRequireTwoFactor: ({ email, challengeToken }) => {
        const query =
          challengeToken !== undefined && challengeToken !== ''
            ? `email=${encodeURIComponent(email)}&challengeToken=${encodeURIComponent(challengeToken)}`
            : `email=${encodeURIComponent(email)}`
        router.push(`/two-factor?${query}`)
      },
    }),
    [router],
  )
  const controller = useRegisterController(deps, nav)
  return <RegisterScreen view={controller.view} t={t} insets={insets} {...controller.handlers} />
}
