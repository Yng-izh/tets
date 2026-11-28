/**
 * 资料页 / 账号状态路由（W14-02 子项 C1/C2/C3）。**只有接线**。
 *
 * 这一屏把三态、资料、认领提示拼在一起显示：
 *   · `useProfileView` 给「三态 + 邮箱/绑定/余额」两个纯视图；
 *   · `useProfileController` 给退出、（接不上时的）如实失败文案，以及认领提示的关闭。
 *
 * 说明：本路由文件放在 `app/(auth)/profile.tsx` 而不是新建 `app/(main)/` 分组，
 * 因为本工作包的写集只覆盖 `app/(auth)/**`；分组括号不进 URL，路径仍是 `/profile`。
 * 合并时若要把它挪到主分组，只是移动文件，不需要改任何逻辑。
 */
import { useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useMemo } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { ProfileScreen } from '../../src/presentation/accounts/ProfileScreen.js'
import { ZERO_INSETS } from '../../src/presentation/accounts/insets.js'
import { createAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import { useProfileController, useProfileView } from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

export default function ProfileRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const router = useRouter()
  const t = useMemo(() => createAuthTranslator('zh'), [])
  // 资料（余额/绑定）由 `GET /api/v1/user/profile` 提供，网关面本包接不上 → 传 null，
  // 页面会如实显示「余额读取失败」而不是 0（见 selectProfileView）。
  const views = useProfileView(deps, null, Date.now())
  const controller = useProfileController(deps, { onSignedOut: () => router.replace('/login') })
  return (
    <ProfileScreen
      status={views.status}
      profile={views.profile}
      quotaNotice={controller.quotaNotice}
      t={t}
      insets={ZERO_INSETS}
      loggingOut={controller.loggingOut}
      logoutAllErrorKey={controller.logoutAllErrorKey}
      onDismissQuotaNotice={controller.handlers.onDismissQuotaNotice}
      onRelogin={() => router.replace('/login')}
      onLogout={controller.handlers.onLogout}
      onLogoutAll={controller.handlers.onLogoutAll}
    />
  )
}
