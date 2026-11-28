/**
 * 登录页路由（W14-02 子项 A1）。**只有接线**：状态在 `loginViewModel`，界面在 `LoginScreen`。
 *
 * 容器从 `useShellRuntime()` 拿（根布局注入）。容器为 `null` 时不伪造会话：
 * `useAccountScreenDeps` 返回 `null`，控制器把「点登录」变成一条**如实**的
 * 「当前版本暂不支持」提示，而不是假装成功或静默无反应。
 *
 * 跳转：
 *   登录成功 → `/profile`（本包的账号页）；注册、找回密码 → 各自的路由。
 *   `replace` 用于登录成功：登录页不该留在返回栈里（用户从资料页返回不该回到已登录的登录框）。
 */
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useMemo } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { LoginScreen } from '../../src/presentation/accounts/LoginScreen.js'
import { ZERO_INSETS } from '../../src/presentation/accounts/insets.js'
import { createAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import { useLoginController, type AuthNavigation } from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

export default function LoginRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useMemo(() => createAuthTranslator('zh'), [])
  const nav: AuthNavigation = useMemo(
    () => ({
      onSignedIn: () => router.replace('/profile'),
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
  const controller = useLoginController(deps, nav)
  return <LoginScreen view={controller.view} t={t} insets={ZERO_INSETS} {...controller.handlers} />
}
