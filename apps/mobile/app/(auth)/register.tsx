/**
 * 注册页路由（W14-02 子项 A2）。**只有接线**。
 *
 * 倒计时由控制器里的 `setInterval` 驱动（`useCooldownTicker`），页面本身不持有时钟。
 */
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useMemo } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { RegisterScreen } from '../../src/presentation/accounts/RegisterScreen.js'
import { ZERO_INSETS } from '../../src/presentation/accounts/insets.js'
import { createAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import { useRegisterController, type AuthNavigation } from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

export default function RegisterRoute(): ReactNode {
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
  const controller = useRegisterController(deps, nav)
  return <RegisterScreen view={controller.view} t={t} insets={ZERO_INSETS} {...controller.handlers} />
}
