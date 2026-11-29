/**
 * 两步验证页路由（W14-02 子项 A3）。**只有接线**。
 *
 * `challenge_token` 从查询参数读：W13 的 `login()` 目前不会把票据透传到返回值里
 * （见 `twoFactorViewModel.ts` 的文件头与 `W14-02-REPORT.md` 的「未覆盖」），
 * 所以票据只能由外部带进来；没有票据时按「邮箱 + 6 位码」提交，服务端自己判。
 */
import { useLocalSearchParams, useRouter } from 'expo-router'
import type { ReactNode } from 'react'
import { useCallback, useMemo } from 'react'

import { useShellRuntime } from '../../src/shell/providers.js'
import { useScreenInsets } from '../../src/shell/screenInsets.js'
import { TwoFactorScreen } from '../../src/presentation/accounts/TwoFactorScreen.js'
import { createAuthTranslator } from '../../src/presentation/accounts/authI18n.js'
import { useTwoFactorController } from '../../src/presentation/accounts/authScreenControllers.js'
import { useAccountScreenDeps, type AccountsContainerLike } from '../../src/presentation/accounts/accountsRuntime.js'

const readParam = (value: string | string[] | undefined): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? (value[0] ?? '') : ''

export default function TwoFactorRoute(): ReactNode {
  const runtime = useShellRuntime()
  const container = (runtime.container ?? null) as AccountsContainerLike | null
  const deps = useAccountScreenDeps(container)
  const params = useLocalSearchParams<{ email?: string; challengeToken?: string; challenge_token?: string }>()
  const router = useRouter()
  const t = useMemo(() => createAuthTranslator('zh'), [])
  /** 状态栏 / 导航条让位：全站唯一入口见 `src/shell/screenInsets.ts`（缺省 0 会让标题压进状态栏） */
  const insets = useScreenInsets()
  const email = readParam(params.email)
  const challengeToken = readParam(params.challengeToken) || readParam(params.challenge_token)
  const nav = useMemo(
    () => ({
      onBack: () => router.replace('/login'),
      // 与登录页同一落点（见 login.tsx 文件头）；两步验证页是登录页压出来的，一并弹掉。
      onSignedIn: () => router.dismissTo('/settings/account'),
    }),
    [router],
  )
  const controller = useTwoFactorController(deps, { email, challengeToken }, nav)
  const onBack = useCallback(() => {
    controller.handlers.onBack()
  }, [controller.handlers])
  return (
    <TwoFactorScreen
      view={controller.view}
      t={t}
      insets={insets}
      onCodeChanged={controller.handlers.onCodeChanged}
      onCodeBlur={controller.handlers.onCodeBlur}
      onSubmit={controller.handlers.onSubmit}
      onBack={onBack}
    />
  )
}
