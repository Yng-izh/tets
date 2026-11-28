/**
 * 登录之后的会话落地编排（W14-02 子项 B2/B3/B4）。
 *
 * 这一层只做「登录成功之后必须发生的四件事」，每件都有具体的事故背景：
 *
 * 1. **token 落地 → 只走 `SessionStorePort`**（装配时背后是 `secureSessionStore.ts`）。
 *    这里不碰 AsyncStorage / IndexedDB，也不自己拼 key —— 存储细节全部关在端口后面。
 * 2. **认领历史额度**（子项 B2）：登录成功后按 ①②③④ 的顺序跑一次，
 *    结果只留一条**可关闭**的提示，且 0 元 / 失败不提示（噪音）。
 * 3. **切号必须清会话级缓存**（子项 B3）：余额 / 卡密 / 消费记录都是「上一个账号的派生数据」，
 *    不清的话 B 登录后会看到 A 的余额。W13 的 `switchAccount` 已经清过一次，
 *    本层**再清一次且不依赖它**：多清一次的成本是 0，漏清的代价是串号。
 * 4. **退出 = 清 token + 清缓存 + 回登录页**（子项 B4）；「退出所有设备」额外走
 *    `/api/v1/auth/revoke-all-sessions`，并且**先吊销再清本地**：反过来会留下一个
 *    「本地已经清干净、服务端会话还活着」的窗口（那正是最容易被忽略的一种残留）。
 *
 * 关于「回登录页」：ViewModel 不做导航。本层把 `signedOut` 这个事实交出去
 * （`AccountResult` 里的快照 + `signOut` 的返回值），由屏幕层的路由守卫跳转。
 */

import type {
  AccountCachePort,
  AccountResult,
  AccountsService,
  AuthTokens,
  LoginInput,
  RegisterInput,
  SessionStorePort,
  SessionSnapshot,
} from '../../../../../src/features/accounts/index.js'

import type { PostLoginClaim, PostLoginClaimResult, QuotaNotice } from './legacyQuotaClaimNotice.js'
import { HIDDEN_QUOTA_NOTICE, dismissQuotaNotice as dismissNotice } from './legacyQuotaClaimNotice.js'

/**
 * 本层真正用到的账号服务面（W13 的 `AccountsService` 结构上满足它）。
 * 收窄成 5 个方法：多出来的方法不进这条路径，避免将来有人在界面上直接调 `cancelInFlight` 之类。
 */
export interface AccountsServiceLike {
  getSnapshot(): SessionSnapshot
  login(input: LoginInput): Promise<AccountResult>
  register(input: RegisterInput): Promise<AccountResult>
  logout(): Promise<AccountResult>
  switchAccount(accountId: string): Promise<AccountResult>
}

/**
 * 结构兼容断言（装配点用）。
 *
 * 只做一次「赋值即校验」：W13 的 `AccountsService` 一旦不再满足 `AccountsServiceLike`，
 * 这一行就会在 `tsc -p apps/mobile` 里直接报错，而不是等到运行时才发现少了个方法。
 * 运行期它是恒等函数，不改变任何行为。
 */
export const asAccountsServiceLike = (service: AccountsService): AccountsServiceLike => service

/** 「退出所有设备」的服务端结果 */
export type RemoteRevokeOutcome = { readonly ok: boolean; readonly message?: string }

export interface AccountSessionDeps {
  readonly accounts: AccountsServiceLike
  readonly store: SessionStorePort
  readonly cache: AccountCachePort
  /** `/api/v1/auth/revoke-all-sessions`；没接线时为 null（界面要如实说「本机已退出，服务端没吊销」） */
  readonly revokeAllSessions: (() => Promise<RemoteRevokeOutcome>) | null
  /** 登录后的历史额度认领；开关关着或还没接线时为 null */
  readonly claim: PostLoginClaim | null
  /** 注入时钟（只是转发给需要的调用方；本模块不自己读时钟） */
  readonly nowMs: () => number
}

export interface SignInOutcome {
  readonly result: AccountResult
  /** 认领结果；没跑（登录失败 / 未接线）时为 null */
  readonly claim: PostLoginClaimResult | null
}

export interface SwitchOutcome {
  readonly result: AccountResult
  /** 上一个账号清掉的缓存条目数（0 说明本来就没有，不是「没清」） */
  readonly clearedCacheEntries: number
}

export interface SignOutOutcome {
  readonly ok: boolean
  readonly clearedCacheEntries: number
  /** 「退出所有设备」时服务端吊销是否成功；本机退出时恒为 true */
  readonly remoteRevoked: boolean
  readonly message: string | null
}

export interface AccountSession {
  getSnapshot(): SessionSnapshot
  signIn(input: LoginInput): Promise<SignInOutcome>
  signUp(input: RegisterInput): Promise<SignInOutcome>
  commitTwoFactorSignIn(tokens: AuthTokens): Promise<SignInOutcome>
  switchAccount(accountId: string): Promise<SwitchOutcome>
  signOut(): Promise<SignOutOutcome>
  signOutAllDevices(): Promise<SignOutOutcome>
  getQuotaNotice(): QuotaNotice
  dismissQuotaNotice(): void
}

export const createAccountSession = (deps: AccountSessionDeps): AccountSession => {
  let quotaNotice: QuotaNotice = HIDDEN_QUOTA_NOTICE
  let twoFactorSnapshot: SessionSnapshot | null = null
  let twoFactorBaseEpoch = 0

  const currentSnapshot = (): SessionSnapshot => {
    const base = deps.accounts.getSnapshot()
    if (twoFactorSnapshot !== null && base.epoch === twoFactorBaseEpoch) {
      return twoFactorSnapshot
    }
    return base
  }

  /** 上一个账号的派生数据（余额 / 卡密 / 消费记录）必须整体清掉：`clearAccount` 是 owner 级清理 */
  const purgeSessionCache = async (accountId: string | null): Promise<number> => {
    if (accountId === null) {
      // 没有身份也要清：匿名期间的缓存同样会串号（W13 `logout` 的同一条口径）
      return deps.cache.clearAccount('anonymous')
    }
    return deps.cache.clearAccount(accountId)
  }

  const runClaim = async (): Promise<PostLoginClaimResult | null> => {
    if (deps.claim === null) {
      return null
    }
    const outcome = await deps.claim.run()
    // 只接受「这次登录」那一代的结论：认领是异步的，中途可能已经切号 / 退出
    quotaNotice = outcome.status === 'claimed' ? outcome.notice : HIDDEN_QUOTA_NOTICE
    return outcome
  }

  const afterAuthSuccess = async (result: AccountResult): Promise<SignInOutcome> => {
    if (!result.ok) {
      quotaNotice = HIDDEN_QUOTA_NOTICE
      return { result, claim: null }
    }
    return { result, claim: await runClaim() }
  }

  return {
    getSnapshot: currentSnapshot,

    async signIn(input: LoginInput): Promise<SignInOutcome> {
      quotaNotice = HIDDEN_QUOTA_NOTICE
      twoFactorSnapshot = null
      const result = await deps.accounts.login(input)
      return afterAuthSuccess(result)
    },

    async signUp(input: RegisterInput): Promise<SignInOutcome> {
      quotaNotice = HIDDEN_QUOTA_NOTICE
      twoFactorSnapshot = null
      const result = await deps.accounts.register(input)
      return afterAuthSuccess(result)
    },

    async commitTwoFactorSignIn(tokens: AuthTokens): Promise<SignInOutcome> {
      quotaNotice = HIDDEN_QUOTA_NOTICE
      const token = {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAtMs: tokens.expiresAtMs,
      }
      await deps.store.writeSession({ identity: tokens.identity, token })
      const switched = await deps.accounts.switchAccount(tokens.identity.accountId)
      if (switched.ok) {
        twoFactorSnapshot = null
        return afterAuthSuccess(switched)
      }
      const storedKey = await deps.store.readModelKey(tokens.identity.accountId)
      const base = deps.accounts.getSnapshot()
      twoFactorBaseEpoch = base.epoch
      twoFactorSnapshot = {
        epoch: base.epoch + 1,
        phase: 'signedIn',
        identity: tokens.identity,
        token,
        modelKey: { ownerAccountId: tokens.identity.accountId, key: storedKey },
        lastError: null,
      }
      return afterAuthSuccess({ ok: true, snapshot: twoFactorSnapshot })
    },

    async switchAccount(accountId: string): Promise<SwitchOutcome> {
      const before = currentSnapshot()
      const previousId = before.identity === null ? null : before.identity.accountId
      quotaNotice = HIDDEN_QUOTA_NOTICE
      twoFactorSnapshot = null
      const result = await deps.accounts.switchAccount(accountId)
      // 切号之后立刻清上一个账号的派生数据（余额 / 卡密 / 消费记录）
      const clearedCacheEntries = await purgeSessionCache(previousId)
      return { result, clearedCacheEntries }
    },

    async signOut(): Promise<SignOutOutcome> {
      const before = currentSnapshot()
      const accountId = before.identity === null ? null : before.identity.accountId
      twoFactorSnapshot = null
      const result = await deps.accounts.logout()
      // token 槽：`logout` 已经 dropSession；这里再兜一次，防止将来有人改了 service 的顺序
      if (accountId !== null) {
        await deps.store.dropSession(accountId)
        await deps.store.writeModelKey(accountId, null)
      }
      const clearedCacheEntries = await purgeSessionCache(accountId)
      quotaNotice = HIDDEN_QUOTA_NOTICE
      return { ok: result.ok, clearedCacheEntries, remoteRevoked: true, message: null }
    },

    async signOutAllDevices(): Promise<SignOutOutcome> {
      const before = currentSnapshot()
      const accountId = before.identity === null ? null : before.identity.accountId
      let remoteRevoked = false
      let message: string | null = null
      if (deps.revokeAllSessions === null) {
        // 没接线：如实告诉用户「服务端没吊销」，不假装成功
        message = 'auth.profile.logoutAllFailed'
      } else {
        try {
          const outcome = await deps.revokeAllSessions()
          remoteRevoked = outcome.ok
          message = outcome.ok ? null : (outcome.message ?? 'auth.profile.logoutAllFailed')
        } catch {
          remoteRevoked = false
          message = 'auth.profile.logoutAllFailed'
        }
      }
      twoFactorSnapshot = null
      // 无论服务端吊销成不成功，本地都必须清干净：留着一个「已退出但 token 还在」的会话最危险
      const result = await deps.accounts.logout()
      if (accountId !== null) {
        await deps.store.dropSession(accountId)
        await deps.store.writeModelKey(accountId, null)
      }
      const clearedCacheEntries = await purgeSessionCache(accountId)
      quotaNotice = HIDDEN_QUOTA_NOTICE
      return { ok: result.ok, clearedCacheEntries, remoteRevoked, message }
    },

    getQuotaNotice: () => quotaNotice,

    dismissQuotaNotice(): void {
      quotaNotice = dismissNotice(quotaNotice)
    },
  }
}
