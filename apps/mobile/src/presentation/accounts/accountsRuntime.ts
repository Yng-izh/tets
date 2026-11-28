/**
 * 账号界面的装配点（W14-02 子项 B1/B2/B3/B4 的接线处）。
 *
 * ## 这里能拿到什么、拿不到什么（如实写清，避免「看起来接好了」）
 *
 * 能从壳里拿到的：`container.features.accounts.service`（W13 的 `AccountsService`）。
 *   → 登录 / 注册 / 退出 / 切号 / 资料（快照）**真的可用**。
 *
 * 拿不到的：`ConsumeAuthGateway` 上的扩展面（`sendVerifyCode` / `loginWithTwoFactor` /
 *   `forgotPassword` / `resetPassword` / `revokeAllSessions`）。`assembleFeatureContainers`
 *   对外只暴露了 `{ service }`，网关实例没有出口；而 `apps/mobile/src/shell/**` 不在本工作包写集内，
 *   不能改。所以 `extras` 恒为 `null`，界面必须**如实**说「当前版本暂不支持」——
 *   `authExtrasMissing()` 就是那个判断，不许用假实现把按钮点亮（WP 公约第 4 条）。
 *   接法只有一步：lead 合并时把网关塞进 `AccountScreenDeps.extras`。
 *
 * 还不能接的：`cancelScope` / `fetchProfile` —— 同上，都在网关或端口后面。
 *
 * ## 为什么 token 的落地点由本层自己造
 *
 * `createSecureSessionStore` + `createExpoSecureKv` 是本包交付的 `SessionStorePort` 实现
 * （`expo-secure-store`，见 `secureSessionStore.ts` 的注释）。W13 的 `accounts` 端口里那份
 * store 由 `featurePorts.ts` 注入（不在写集内），合并时需要把它换成这里的实现，
 * 否则「token 只进 SecureStore」这条只在文档上成立。这条差异写在
 * `W14-02-REPORT.md` 的「未覆盖」里，不在这里假装一致。
 */
import { useMemo } from 'react'

import { createAccountCache } from '../../../../../src/features/accounts/index.js'

import { createAccountSession, type AccountSession, type AccountsServiceLike } from './accountSession.js'
import { createExpoSecureKv } from './expoSecureStoreKv.js'
import { createSecureSessionStore } from './secureSessionStore.js'

/** 壳容器的最小结构（不 import `src/shell/**`：presentation 不该依赖壳，壳也不该被反向依赖） */
export interface AccountsContainerLike {
  readonly features: {
    readonly accounts: {
      readonly service: AccountsServiceLike
    }
  }
}

/** 网关扩展面：本工作包**接不上**（见文件头）。字段全是可空，接上之前界面走 unsupported 分支。 */
export interface AuthExtras {
  readonly sendVerifyCode: (email: string) => Promise<{ readonly ok: boolean; readonly message?: string }>
  readonly loginWithTwoFactor: (input: {
    readonly email: string
    readonly code: string
    readonly challengeToken?: string
  }) => Promise<unknown>
  readonly forgotPassword: (email: string) => Promise<{ readonly ok: boolean; readonly message?: string }>
  readonly resetPassword: (token: string, password: string) => Promise<{ readonly ok: boolean; readonly message?: string }>
  readonly revokeAllSessions: () => Promise<{ readonly ok: boolean; readonly message?: string }>
}

export interface AccountScreenDeps {
  readonly session: AccountSession
  /** 网关扩展面；`null` = 本工作包接不上（界面必须如实说「暂不支持」） */
  readonly extras: AuthExtras | null
}

/** `extras === null` 时的能力判断（屏幕层/控制器都走这一个入口，不许各自猜） */
export const authExtrasMissing = (deps: AccountScreenDeps): boolean => deps.extras === null

/**
 * 从壳容器造出账号会话。容器为 `null`（启动未就绪 / 装配失败）时返回 `null`，
 * 界面走「本机装配未完成」的失败关闭分支 —— 与 `app/index.tsx` 的处理方式一致。
 */
export const createAccountScreenDeps = (container: AccountsContainerLike | null): AccountScreenDeps | null => {
  if (container === null) {
    return null
  }
  const store = createSecureSessionStore({ kv: createExpoSecureKv() })
  const cache = createAccountCache()
  const session = createAccountSession({
    accounts: container.features.accounts.service,
    store,
    cache,
    // 吊销端点接不上：`signOutAllDevices` 会如实返回 remoteRevoked=false + 文案键
    revokeAllSessions: null,
    // 认领需要「指纹写入 + 认领请求」两个端口，都在网关/端口后面，同样接不上
    claim: null,
    nowMs: () => Date.now(),
  })
  return { session, extras: null }
}

/** 路由层用的 hook：容器变化才重建（重建代价是重新造 store，很快，且不做 IO） */
export const useAccountScreenDeps = (container: AccountsContainerLike | null): AccountScreenDeps | null =>
  useMemo(() => createAccountScreenDeps(container), [container])
