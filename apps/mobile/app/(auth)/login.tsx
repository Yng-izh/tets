/**
 * 登录页路由（W14-02 子项 A1）。**只有接线**：状态在 `loginViewModel`，界面在 `LoginScreen`。
 *
 * 容器从 `useShellRuntime()` 拿（根布局注入）。容器为 `null` 时不伪造会话：
 * `useAccountScreenDeps` 返回 `null`，控制器把「点登录」变成一条**如实**的
 * 「当前版本暂不支持」提示，而不是假装成功或静默无反应。
 *
 * 跳转：
 *   登录成功 → `/settings/account`（旧版「账户与消费」）；注册、找回密码 → 各自的路由。
 *   为什么是它：旧版没有独立的账号页，登录卡本来就是「账户与消费 → 账号」里的局部卡片，登录成功
 *   用户就停在那一屏；新版 `/login` 的唯一入口也是该页的「账号」行（`SettingsAccountPage`）。
 *   用 `dismissTo` 而不是 `replace`：入口页已经在返回栈里，弹回去比再压一层新页更干净，
 *   登录页（及两步验证页）也不会留在返回栈里（用户从账户页返回不该回到已登录的登录框）。
 *   冷启动直接落在 `/login`（深链）时栈里没有它，`dismissTo` 退化为普通导航。
 */
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useMemo } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { LoginScreen } from '../../src/presentation/accounts/LoginScreen.js'
import { createAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import { useLoginController, type AuthNavigation } from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

export default function LoginRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useMemo(() => createAuthTranslator('zh'), [])
  /** 状态栏 / 导航条让位：全站唯一入口见 `src/shell/screenInsets.ts`（缺省 0 会让标题压进状态栏） */
  const insets = useScreenInsets()
  const nav: AuthNavigation = useMemo(
    () => ({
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
  const controller = useLoginController(deps, nav)
  return <LoginScreen view={controller.view} t={t} insets={insets} {...controller.handlers} />
}
