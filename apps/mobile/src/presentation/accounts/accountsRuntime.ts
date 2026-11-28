/**
 * 账号界面的装配点（W14-02 / W15-01 接线处）。
 *
 * 两条接线路径：
 *   1. 容器提供了 `ConsumeAuthGateway`（`container.features.accounts.gateway` 或
 *      `container.ports?.features?.accounts?.gateway`）且具备扩展方法时，
 *      自动构造真实的 `extras: AuthExtras`、`revokeAllSessions` 与 `fetchProfile`，
 *      并在 `loginWithTwoFactor` 成功后将 `AuthTokens` 写入 `store`、更新会话状态并触发认领。
 *   2. 容器未提供扩展网关时，`extras` 保持 `null`（`authExtrasMissing(deps) === true`），
 *      界面如实走 `unsupported` 失败关闭分支。
 *
 * `store` 与 `cache` 优先复用 `container.ports?.features?.accounts` 中的实例（保持与
 * `AccountsService` 同一真源），缺省时回退到本地新建的 `SecureSessionStore` 与 `AccountCache`。
 */
import { useMemo } from 'react'

import {
  AccountError,
  createAccountCache,
  createCancelScope,
  type AccountCachePort,
  type AccountErrorBody,
  type AuthTokens,
  type CancelSignal,
  type GatewayOutcome,
  type SessionStorePort,
} from '../../../../../src/features/accounts/index.js'

import { createAccountSession, type AccountSession, type AccountsServiceLike } from './accountSession.js'
import type { AccountProfileSource } from './accountStatusViewModel.js'
import { createExpoSecureKv } from './expoSecureStoreKv.js'
import {
  createPostLoginClaim,
  type PostLoginClaim,
  type PostLoginClaimDeps,
} from './legacyQuotaClaimNotice.js'
import { createSecureSessionStore, type SecureKv } from './secureSessionStore.js'

/** 网关扩展面的结构化契约（与 `src/infrastructure/providers/consumeAuthGateway.ts` 的 `ConsumeAuthGateway` 兼容） */
export interface ConsumeAuthGatewayLike {
  sendVerifyCode(
    input: { readonly email: string; readonly purpose?: 'register' | 'reset_password' },
    signal: CancelSignal,
  ): Promise<GatewayOutcome<{ readonly sentAtMs: number }>>
  loginWithTwoFactor(
    input: { readonly email: string; readonly code: string; readonly challengeToken?: string },
    signal: CancelSignal,
  ): Promise<GatewayOutcome<AuthTokens>>
  forgotPassword(
    input: { readonly email: string },
    signal: CancelSignal,
  ): Promise<GatewayOutcome<{ readonly message: string }>>
  resetPassword(
    input: { readonly token: string; readonly password: string },
    signal: CancelSignal,
  ): Promise<GatewayOutcome<{ readonly message: string }>>
  revokeAllSessions(
    signal: CancelSignal,
  ): Promise<GatewayOutcome<{ readonly revoked: number }>>
  fetchProfile(
    signal: CancelSignal,
  ): Promise<
    GatewayOutcome<{
      readonly accountId: string
      readonly email: string
      readonly displayName: string
      readonly emailVerified: boolean | null
      readonly balanceYuan: number | null
    }>
  >
}

export type ConsumeAuthGateway = ConsumeAuthGatewayLike

export type AccountClaimInput =
  | PostLoginClaim
  | PostLoginClaimDeps
  | (Omit<PostLoginClaimDeps, 'getSessionEpoch'> & { readonly getSessionEpoch?: () => number })

/** 壳容器的最小结构（不 import `src/shell/**`：presentation 不该依赖壳，壳也不该被反向依赖） */
export interface AccountsContainerLike {
  readonly features: {
    readonly accounts: {
      readonly service: AccountsServiceLike
      readonly gateway?: ConsumeAuthGatewayLike
      readonly claim?: AccountClaimInput
    }
  }
  readonly ports?: {
    readonly features?: {
      readonly accounts?: {
        readonly gateway?: unknown
        readonly store?: SessionStorePort
        readonly cache?: AccountCachePort
      }
    }
  }
}

export type AuthOperationOutcome = {
  readonly ok: boolean
  readonly message?: string
  readonly error?: AccountErrorBody
}

/** 网关扩展面；未接线时 `extras` 为 `null`，界面走 unsupported 分支 */
export interface AuthExtras {
  readonly sendVerifyCode: (
    email: string,
    purpose?: 'register' | 'reset_password',
  ) => Promise<AuthOperationOutcome>
  readonly loginWithTwoFactor: (input: {
    readonly email: string
    readonly code: string
    readonly challengeToken?: string
  }) => Promise<AuthTokens>
  readonly forgotPassword: (email: string) => Promise<AuthOperationOutcome>
  readonly resetPassword: (token: string, password: string) => Promise<AuthOperationOutcome>
  readonly revokeAllSessions: () => Promise<AuthOperationOutcome & { readonly revoked?: number }>
  readonly fetchProfile: () => Promise<
    | { readonly ok: true; readonly profile: AccountProfileSource }
    | { readonly ok: false; readonly message?: string; readonly error?: AccountErrorBody }
  >
}

export interface AccountScreenDeps {
  readonly session: AccountSession
  /** 网关扩展面；`null` = 网关未提供扩展方法（界面必须如实说「暂不支持」） */
  readonly extras: AuthExtras | null
  /** 账号资料读取（`GET /api/v1/user/profile`）；未接网关时为 `null` */
  readonly fetchProfile?: (() => Promise<AccountProfileSource | null>) | null
}

/** `extras === null` 时的能力判断（屏幕层/控制器都走这一个入口，不许各自猜） */
export const authExtrasMissing = (deps: AccountScreenDeps): boolean => deps.extras === null

const isConsumeAuthGateway = (candidate: unknown): candidate is ConsumeAuthGatewayLike => {
  if (typeof candidate !== 'object' || candidate === null) {
    return false
  }
  const record = candidate as Record<string, unknown>
  return (
    typeof record.sendVerifyCode === 'function' &&
    typeof record.loginWithTwoFactor === 'function' &&
    typeof record.forgotPassword === 'function' &&
    typeof record.resetPassword === 'function' &&
    typeof record.revokeAllSessions === 'function' &&
    typeof record.fetchProfile === 'function'
  )
}

const resolveGateway = (container: AccountsContainerLike): ConsumeAuthGatewayLike | null => {
  const direct = container.features.accounts.gateway
  if (isConsumeAuthGateway(direct)) {
    return direct
  }
  const fromPorts = container.ports?.features?.accounts?.gateway
  if (isConsumeAuthGateway(fromPorts)) {
    return fromPorts
  }
  return null
}

const isPostLoginClaim = (value: AccountClaimInput): value is PostLoginClaim =>
  typeof (value as PostLoginClaim).run === 'function'

const resolveClaim = (
  input: AccountClaimInput | undefined,
  service: AccountsServiceLike,
): PostLoginClaim | null => {
  if (input === undefined) {
    return null
  }
  if (isPostLoginClaim(input)) {
    return input
  }
  return createPostLoginClaim({
    ...input,
    getSessionEpoch: input.getSessionEpoch ?? (() => service.getSnapshot().epoch),
  })
}

/** Node 环境下 `expo-secure-store` 不可调时的内存兜底 KV（生产优先复用容器注入的 store） */
const createFallbackSecureKv = (): SecureKv => {
  const expoKv = createExpoSecureKv()
  const memory = new Map<string, string>()
  return {
    async get(key: string): Promise<string | null> {
      try {
        return await expoKv.get(key)
      } catch {
        return memory.get(key) ?? null
      }
    },
    async set(key: string, value: string): Promise<void> {
      memory.set(key, value)
      try {
        await expoKv.set(key, value)
      } catch {
        // Node 单测或宿主未挂载原生模块时保留内存副本
      }
    },
    async remove(key: string): Promise<void> {
      memory.delete(key)
      try {
        await expoKv.remove(key)
      } catch {
        // 同上
      }
    },
  }
}

const outcomeFailure = (outcome: Exclude<GatewayOutcome<unknown>, { readonly kind: 'ok' }>): AuthOperationOutcome => {
  if (outcome.kind === 'cancelled') {
    const error: AccountErrorBody = { kind: 'staleResult', message: '请求已取消' }
    return { ok: false, message: error.message, error }
  }
  return { ok: false, message: outcome.error.message, error: outcome.error }
}

/**
 * 从壳容器造出账号会话。容器为 `null`（启动未就绪 / 装配失败）时返回 `null`，
 * 界面走「本机装配未完成」的失败关闭分支 —— 与 `app/index.tsx` 的处理方式一致。
 */
export const createAccountScreenDeps = (container: AccountsContainerLike | null): AccountScreenDeps | null => {
  if (container === null) {
    return null
  }
  const portAccounts = container.ports?.features?.accounts
  const store = portAccounts?.store ?? createSecureSessionStore({ kv: createFallbackSecureKv() })
  const cache = portAccounts?.cache ?? createAccountCache()
  const gateway = resolveGateway(container)
  const claim = resolveClaim(container.features.accounts.claim, container.features.accounts.service)

  const revokeViaGateway =
    gateway === null
      ? null
      : async (): Promise<AuthOperationOutcome & { readonly revoked?: number }> => {
          const scope = createCancelScope()
          const outcome = await gateway.revokeAllSessions(scope)
          if (outcome.kind === 'ok') {
            return { ok: true, revoked: outcome.value.revoked }
          }
          return outcomeFailure(outcome)
        }

  const session = createAccountSession({
    accounts: container.features.accounts.service,
    store,
    cache,
    revokeAllSessions: revokeViaGateway,
    claim,
    nowMs: () => Date.now(),
  })

  if (gateway === null) {
    return { session, extras: null, fetchProfile: null }
  }

  const extras: AuthExtras = {
    async sendVerifyCode(email: string, purpose?: 'register' | 'reset_password'): Promise<AuthOperationOutcome> {
      const scope = createCancelScope()
      const outcome = await gateway.sendVerifyCode(
        purpose === undefined ? { email } : { email, purpose },
        scope,
      )
      if (outcome.kind === 'ok') {
        return { ok: true }
      }
      return outcomeFailure(outcome)
    },

    async loginWithTwoFactor(input: {
      readonly email: string
      readonly code: string
      readonly challengeToken?: string
    }): Promise<AuthTokens> {
      const scope = createCancelScope()
      const outcome = await gateway.loginWithTwoFactor(input, scope)
      if (outcome.kind === 'cancelled') {
        throw new AccountError({ kind: 'staleResult', message: '两步验证已取消' })
      }
      if (outcome.kind === 'failed') {
        throw new AccountError(outcome.error)
      }
      await session.commitTwoFactorSignIn(outcome.value)
      return outcome.value
    },

    async forgotPassword(email: string): Promise<AuthOperationOutcome> {
      const scope = createCancelScope()
      const outcome = await gateway.forgotPassword({ email }, scope)
      if (outcome.kind === 'ok') {
        return { ok: true, message: outcome.value.message }
      }
      return outcomeFailure(outcome)
    },

    async resetPassword(token: string, password: string): Promise<AuthOperationOutcome> {
      const scope = createCancelScope()
      const outcome = await gateway.resetPassword({ token, password }, scope)
      if (outcome.kind === 'ok') {
        return { ok: true, message: outcome.value.message }
      }
      return outcomeFailure(outcome)
    },

    async revokeAllSessions(): Promise<AuthOperationOutcome & { readonly revoked?: number }> {
      return revokeViaGateway === null ? { ok: false, message: 'unsupported' } : revokeViaGateway()
    },

    async fetchProfile() {
      const scope = createCancelScope()
      const outcome = await gateway.fetchProfile(scope)
      if (outcome.kind === 'ok') {
        return {
          ok: true as const,
          profile: {
            email: outcome.value.email,
            emailVerified: outcome.value.emailVerified,
            balanceYuan: outcome.value.balanceYuan,
          },
        }
      }
      const failed = outcomeFailure(outcome)
      return {
        ok: false as const,
        ...(failed.message === undefined ? {} : { message: failed.message }),
        ...(failed.error === undefined ? {} : { error: failed.error }),
      }
    },
  }

  const fetchProfile = async (): Promise<AccountProfileSource | null> => {
    const res = await extras.fetchProfile()
    return res.ok ? res.profile : null
  }

  return { session, extras, fetchProfile }
}

/** 路由层用的 hook：容器变化才重建（重建代价是重新造 store，很快，且不做 IO） */
export const useAccountScreenDeps = (container: AccountsContainerLike | null): AccountScreenDeps | null =>
  useMemo(() => createAccountScreenDeps(container), [container])
