/**
 * F01 accounts 的网关接线（W14-01 子项 B）。
 *
 * 链路（每一层都是现成实现，本文件只把线接上）：
 *   账号域 `AccountGateway` ← `createConsumeAuthGateway`（W13 适配器，认 `ConsumeTransport`）
 *   ← `createConsumeTransport`（401 单飞刷新 + 重放一次，JWT 只进 header）
 *   ← 注入的 `NetworkPort`（真机 = expo/fetch 包装，CI = 脚本回放）
 *   ＋ token 现读 / 刷新 / 会话失效三个回调（由调用方给，见下）。
 *
 * 为什么 token 三个回调由调用方注入而不是这里实现：token 的落地方式跟着平台走
 * （原生 = Keystore/Keychain，Web = 明文 localStorage，W4-G 已如实登记），
 * 而「token 存哪」一旦被适配层决定，账号域就再也换不了存储介质。这里只认一份**窄接口**：
 * `readAccessToken()` 现读、`refreshOnce()` 换新、`onSessionLost()` 清态。
 *
 * `baseUrl` 同样由调用方注入（真源 `config/endpoints.json` 的 `consume.baseUrl`）：
 * 本层不认识任何域名，写死一个就等于开了第二个真源。
 */
import { createConsumeAuthGateway, createConsumeTransport } from '../../../../../src/infrastructure/providers/index.js'
import type { ConsumeAuthGateway } from '../../../../../src/infrastructure/providers/index.js'
import {
  createAccountCache,
  createCancelScope,
  type AccountCachePort,
  type AccountIdentity,
  type CancelScope,
  type AccountsDeps,
  type SessionStorePort,
  type StoredSession,
  type TokenSlot,
} from '../../../../../src/features/accounts/index.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import type { SecureStorePort } from '@jingluo/contracts/security'
import {
  AccountScopeError,
  GUEST_SCOPE_ID,
  assertScopeMatch,
  createAccountScopeGuard,
  normalizeScopeId,
  type AccountSwitchHooks,
  type AccountSwitchResult,
  type ScopeStorageView,
} from '../accountScopeGuard.js'

/** token 三件事的窄接口（谁实现谁负责存哪；本层不假设存储介质）。 */
export type MobileTokenSource = {
  /** 现读当前 access token；没有会话就回 null（不做缓存 —— 缓存过期 token 比没有更坏）。 */
  readAccessToken(): string | null
  /** 换一个新 token（内部去调 `/api/v1/auth/refresh`）；回 null 表示刷新失败。 */
  refreshOnce(): Promise<{ readonly accessToken: string } | null>
  /** 会话真失效：清登录态、回登录页。刷新失败时**只调一次**。 */
  onSessionLost(): void
}

export type MobileAccountGatewayWiring = {
  readonly network: NetworkPort
  /** 网关根（来自 `config/endpoints.json`），本层不写死域名。 */
  readonly baseUrl: string
  readonly tokens: MobileTokenSource
  readonly nowMs?: () => number
  /** 设备码来源（注册时可选带上；回 null 就不带这个字段）。 */
  readonly readDeviceId?: () => string | null
  readonly readIdentity?: () => AccountIdentity | null
}

export const createMobileAccountGateway = (wiring: MobileAccountGatewayWiring): ConsumeAuthGateway => {
  const transport = createConsumeTransport({
    network: wiring.network,
    baseUrl: wiring.baseUrl,
    readAccessToken: () => wiring.tokens.readAccessToken(),
    refreshOnce: () => wiring.tokens.refreshOnce(),
    onSessionLost: () => wiring.tokens.onSessionLost(),
  })
  return createConsumeAuthGateway({
    transport,
    ...(wiring.nowMs === undefined ? {} : { nowMs: wiring.nowMs }),
    ...(wiring.readDeviceId === undefined ? {} : { readDeviceId: wiring.readDeviceId }),
    ...(wiring.readIdentity === undefined ? {} : { readIdentity: wiring.readIdentity }),
  })
}

export const ACCOUNT_SECURE_PREFIX = 'jingluo.auth.'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const parseStoredSession = (raw: string | null): StoredSession | null => {
  if (raw === null || raw.trim() === '') {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || !isRecord(parsed.identity) || !isRecord(parsed.token)) {
    return null
  }
  const { accountId, email, displayName } = parsed.identity
  const { accessToken, refreshToken, expiresAtMs } = parsed.token
  if (
    typeof accountId !== 'string' ||
    accountId === '' ||
    typeof email !== 'string' ||
    typeof displayName !== 'string' ||
    typeof accessToken !== 'string' ||
    accessToken === '' ||
    (refreshToken !== null && typeof refreshToken !== 'string') ||
    typeof expiresAtMs !== 'number' ||
    !Number.isFinite(expiresAtMs)
  ) {
    return null
  }
  const identity: AccountIdentity = { accountId, email, displayName }
  const token: TokenSlot = { accessToken, refreshToken, expiresAtMs }
  return { identity, token }
}

/**
 * 基于 `SecureStorePort` 的账号会话与模型 Key 存储（W15-02）。
 * token 槽（`session:<accountId>`）与模型 Key 槽（`modelkey:<accountId>`）分立，
 * 并维护一份账号索引（`index`）以支持 `listAccountIds()`。
 */
export const createMobileAccountSessionStore = (
  secureStore: SecureStorePort,
  prefix: string = ACCOUNT_SECURE_PREFIX,
): SessionStorePort => {
  const sessionKey = (accountId: string): string => `${prefix}session.${accountId.replace(/[^A-Za-z0-9._-]/g, '_')}`
  const modelKey = (accountId: string): string => `${prefix}modelkey.${accountId.replace(/[^A-Za-z0-9._-]/g, '_')}`
  const indexKey = `${prefix}index`

  const readIndex = async (): Promise<readonly string[]> => {
    const raw = await secureStore.get(indexKey)
    if (raw === null || raw.trim() === '') {
      return []
    }
    try {
      const parsed: unknown = JSON.parse(raw)
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
        : []
    } catch {
      return []
    }
  }

  const writeIndex = async (ids: readonly string[]): Promise<void> => {
    await secureStore.set(indexKey, JSON.stringify([...new Set(ids)]))
  }

  return {
    readSession: async (accountId) => {
      if (accountId.trim() === '') {
        return null
      }
      return parseStoredSession(await secureStore.get(sessionKey(accountId)))
    },
    writeSession: async (session) => {
      const accountId = session.identity.accountId.trim()
      if (accountId === '') {
        throw new Error('拒绝写入空 accountId 的会话')
      }
      await secureStore.set(sessionKey(accountId), JSON.stringify(session))
      // 索引按「最近一次写会话」排序：启动恢复取最后一个 = 上次活跃的账号（`listAccountIds` 的约定）。
      const current = await readIndex()
      if (current[current.length - 1] !== accountId) {
        await writeIndex([...current.filter((id) => id !== accountId), accountId])
      }
    },
    dropSession: async (accountId) => {
      if (accountId.trim() === '') {
        return
      }
      await secureStore.remove(sessionKey(accountId))
      const current = await readIndex()
      if (current.includes(accountId)) {
        await writeIndex(current.filter((id) => id !== accountId))
      }
    },
    readModelKey: async (accountId) => {
      if (accountId.trim() === '') {
        return null
      }
      return secureStore.get(modelKey(accountId))
    },
    writeModelKey: async (accountId, key) => {
      const id = accountId.trim()
      if (id === '') {
        throw new Error('拒绝写入空 accountId 的模型 Key')
      }
      if (key === null || key === '') {
        await secureStore.remove(modelKey(id))
        return
      }
      await secureStore.set(modelKey(id), key)
    },
    listAccountIds: () => readIndex(),
  }
}

/**
 * P0-06：装配层能交给本适配器的 scope 句柄与视图（暂存区根 / 快照索引 / 恢复点目录 / 内容寻址仓的 scope 根）。
 *
 * 给了 ⇒ 每次切号都走 `accountScopeGuard` 的四步**并校验**新 scope 的视图（`requireVerification`）；
 * 没给 ⇒ 只做本层真正拥有的两步（取消在途任务 + 清内存态），并在 `lastScopeSwitch()` 里如实记
 * `verified: false` —— 不冒充「隔离已校验」。
 */
export type MobileAccountScopeStorage = {
  close(scopeId: string): void
  open(scopeId: string): void
  inspect(scopeId: string): ScopeStorageView
}

/** 一次 scope 切换的记录：取消了几个在途任务、有没有真的校验过视图、失败落在哪一步。 */
export type AccountScopeSwitchRecord = {
  readonly atMs: number
  readonly reason: 'login' | 'restore' | 'logout' | 'session-lost'
  readonly result: AccountSwitchResult
}

export type MobileAccountsDepsInput = {
  readonly network: NetworkPort
  readonly secureStore: SecureStorePort
  readonly baseUrl: string
  readonly tokens?: MobileTokenSource
  readonly cache?: AccountCachePort
  readonly store?: SessionStorePort
  readonly nowMs?: () => number
  readonly readDeviceId?: () => string | null
  readonly onSessionLost?: () => void
  /** P0-06：scope 句柄/视图端口（不给就不校验，见 {@link MobileAccountScopeStorage}）。 */
  readonly scopeStorage?: MobileAccountScopeStorage
  /**
   * S06：**要求必须注入** `scopeStorage`（生产装配 = `true`，见 `productionAssembly.ts`）。
   *
   * 为什么需要这个开关：没有句柄端口时本层只能做「取消在途任务 + 清内存态」两步，
   * 切换照样返回成功（`verified: false`）—— 真机上就留下「A 的句柄还开着、scope 已是 B」的
   * 半切状态，而且从数据本身看不出来。生产装配宁可**装配期就失败关闭**，也不许以这种状态启动。
   */
  readonly requireScopeStorage?: boolean
}

export const createMobileAccountsDeps = (
  input: MobileAccountsDepsInput,
): AccountsDeps & {
  readonly gateway: ConsumeAuthGateway
  readonly readAccessToken: () => string | null
  readonly readAccountId: () => string
  /** 当前活动 scope（P0-06：与 `readAccountId` 同源；没有会话时是游客作用域，不是某个具体账号）。 */
  readonly readScopeId: () => string
  /** 最近一次 scope 切换的记录（诊断 / 测试用）。 */
  readonly lastScopeSwitch: () => AccountScopeSwitchRecord | null
} => {
  // S06：装配失败关闭。缺 scopeStorage = 切号不关/不开/不校验句柄 = 半切，绝不允许静默降级。
  if (input.requireScopeStorage === true && input.scopeStorage === undefined) {
    throw new AccountScopeError(
      'scope-verification-missing',
      '未注入 scopeStorage 端口（scope 句柄的关闭/打开/校验）：拒绝在「切号不校验」的状态下装配账号层',
    )
  }

  const store = input.store ?? createMobileAccountSessionStore(input.secureStore)
  const cache = input.cache ?? createAccountCache()
  let latestAccessToken: string | null = null
  /**
   * P0-06：当前活动 scope 的**唯一真源**。`null` = 没有会话 ⇒ 游客作用域（{@link GUEST_SCOPE_ID}）。
   *
   * 旧写法 `let latestAccountId = 'default'` 有两个真实失效：
   *   1. 「没有会话」和「账号 id 恰好是 default」不可区分，而 `dropSession` 又**不清**它 ——
   *      注销后活动 scope 仍然停在上一个账号上，于是下一个人登录前写下的备份/附件会落进
   *      **上一个账号**的分区（P0-06 的核心串味路径）；
   *   2. 任何「判不出来」的情形都会静默折成 `default`，而 `default` 是一个真实可写的 scope。
   * 现在：判不出来 = `null` = 游客；写入路径拿不到可判定账号 id 直接拒绝（见 `writeSession`）。
   */
  let latestAccountId: string | null = null
  let lastSwitch: AccountScopeSwitchRecord | null = null
  /** 切号时现场的内存态快照：清内存态之后若校验失败，回滚要用它（恢复不了就如实报 incomplete）。 */
  let memoryBackup: { readonly token: string | null; readonly session: StoredSession | null } | null = null

  /** 在途任务（刷新 token 等）的取消域：切号 / 注销时**先取消**，别让旧 scope 的写入跑到底。 */
  const inFlight = new Set<CancelScope>()
  const beginInFlight = (): CancelScope => {
    const scope = createCancelScope()
    inFlight.add(scope)
    return scope
  }
  const endInFlight = (scope: CancelScope): void => {
    inFlight.delete(scope)
  }
  const cancelInFlight = (): number => {
    let cancelled = 0
    for (const scope of [...inFlight]) {
      if (!scope.cancelled) {
        scope.cancel()
        cancelled += 1
      }
    }
    inFlight.clear()
    return cancelled
  }

  const scopeHooks: AccountSwitchHooks = {
    // 1. 取消在途任务（本层真正拥有的那一步）
    cancelInFlight: () => cancelInFlight(),
    // 2a/2b：句柄由装配层注入；没注入就没有句柄可关（如实为空，不假装关过）
    ...(input.scopeStorage === undefined
      ? {}
      : {
          closeScopeHandles: (scopeId: string): void => input.scopeStorage?.close(scopeId),
          openScopeHandles: (scopeId: string): void => input.scopeStorage?.open(scopeId),
          inspectScope: (scopeId: string): ScopeStorageView => {
            const storage = input.scopeStorage
            if (storage === undefined) {
              throw new Error('scope storage disappeared mid-switch')
            }
            return storage.inspect(scopeId)
          },
        }),
    // 3. 清理内存态：令牌 / 会话 / 上一个账号的派生缓存（缓存里还有「共享条目」，所以要 clearAll）
    clearMemoryState: (): void => {
      memoryBackup = { token: latestAccessToken, session: latestSession }
      latestAccessToken = null
      latestSession = null
      void cache.clearAll()
    },
    restoreMemoryState: (): void => {
      if (memoryBackup === null) {
        throw new Error('no memory snapshot to roll back to')
      }
      latestAccessToken = memoryBackup.token
      latestSession = memoryBackup.session
    },
  }

  const scopeGuard = createAccountScopeGuard(scopeHooks, GUEST_SCOPE_ID)
  const currentScope = (): string => normalizeScopeId(latestAccountId) ?? GUEST_SCOPE_ID

  /**
   * P0-06：活动 scope 的**唯一切换点**（登录 / 恢复会话 / 注销 / 会话失效都走这里）。
   * 顺序严格按 `accountScopeGuard`：取消在途任务 → 关/开 scope 句柄 → 清内存态 → 校验新 scope 视图。
   * 任一步失败 ⇒ 切换不生效（`latestAccountId` 不变），失败明细留在返回的记录里。
   */
  const applyScope = (next: string | null, reason: AccountScopeSwitchRecord['reason']): AccountScopeSwitchRecord => {
    const target = normalizeScopeId(next) ?? GUEST_SCOPE_ID
    const result = scopeGuard.switchTo(target, input.scopeStorage === undefined ? {} : { requireVerification: true })
    if (result.ok) {
      latestAccountId = normalizeScopeId(next)
    }
    const record: AccountScopeSwitchRecord = { atMs: (input.nowMs ?? Date.now)(), reason, result }
    lastSwitch = record
    return record
  }

  /** 当前内存里的会话（身份 + token 槽）：刷新要用它的 refresh token，恢复 / 登录 / 写回都经过 wrappedStore 更新它。 */
  let latestSession: StoredSession | null = null
  /** 最近一次刷新失败是否「暂时性」（断网 / 服务端抖动）：暂时性失败不判会话失效，否则一次断网就掉登录。 */
  let lastRefreshTransient = false
  let gatewayRef: ConsumeAuthGateway | null = null

  const wrappedStore: SessionStorePort = {
    readSession: async (accountId) => {
      const session = await store.readSession(accountId)
      if (session !== null) {
        // P0-06：读回来的会话必须就是请求的那个账号。存储键位串了 / 存档被改过时若照样采纳，
        // 设备的活动 scope 就被悄悄换成了另一个人 —— 之后所有写入都会串味。不一致即拒绝。
        assertScopeMatch(accountId, session.identity.accountId, `readSession(${accountId})`)
        const record = applyScope(session.identity.accountId, 'restore')
        if (!record.result.ok) {
          throw new AccountScopeError(
            record.result.code,
            `readSession(${accountId}) blocked by account scope guard: ${record.result.detail}`,
          )
        }
        latestAccessToken = session.token.accessToken
        latestSession = session
      }
      return session
    },
    writeSession: async (session) => {
      const accountId = normalizeScopeId(session.identity.accountId)
      if (accountId === null) {
        // P0-06：拿不到可判定的账号 id ⇒ 没有归属，拒绝落盘（不许「先写进游客区再说」）。
        throw new AccountScopeError('scope-unknown', 'writeSession: session identity has no usable accountId')
      }
      // 先落盘再切 scope：写失败就什么都不变（不留「scope 已经换了、会话没存下」的半态）。
      await store.writeSession(session)
      const record = applyScope(accountId, 'login')
      if (!record.result.ok) {
        // 切不过去就把刚写下的会话撤掉：这是「整次登录不生效」，不是「登录了但用起来串味」。
        await store.dropSession(accountId).catch(() => undefined)
        throw new AccountScopeError(
          record.result.code,
          `writeSession(${accountId}) blocked by account scope guard: ${record.result.detail}`,
        )
      }
      latestAccessToken = session.token.accessToken
      latestSession = session
    },
    dropSession: async (accountId) => {
      const dropped = normalizeScopeId(accountId)
      await store.dropSession(accountId)
      if (latestSession !== null && latestSession.identity.accountId === accountId) {
        latestSession = null
      }
      if (dropped !== null && dropped === latestAccountId) {
        // P0-06：注销必须把活动 scope 收回游客区。会话已经从存储里删掉了，所以即使守卫在
        // 句柄/校验上失败，身份也不许停在这个已注销账号上（否则「注销后写进上一个账号的分区」）。
        const record = applyScope(null, 'logout')
        if (!record.result.ok) {
          latestAccountId = null
        }
        latestAccessToken = null
      }
    },
    readModelKey: (accountId) => store.readModelKey(accountId),
    writeModelKey: (accountId, key) => store.writeModelKey(accountId, key),
    listAccountIds: () => store.listAccountIds(),
  }

  const isTransientRefreshFailure = (kind: string): boolean =>
    kind === 'network' || kind === 'server' || kind === 'rateLimited' || kind === 'badResponse'

  const defaultTokens: MobileTokenSource = {
    readAccessToken: () => latestAccessToken,
    // 真刷新：POST /api/v1/auth/refresh（网关已有），成功就把新 token 写回会话存储。
    // 拿不到新 token 返回 null（传输层随后调 onSessionLost）。
    refreshOnce: async () => {
      const current = latestSession
      const gateway = gatewayRef
      if (current === null || current.token.refreshToken === null || gateway === null) {
        lastRefreshTransient = false
        return null
      }
      let outcome
      const cancelScope = beginInFlight()
      try {
        outcome = await gateway.refresh(current.token.refreshToken, cancelScope)
      } catch {
        lastRefreshTransient = true
        return null
      } finally {
        endInFlight(cancelScope)
      }
      if (outcome.kind === 'cancelled') {
        lastRefreshTransient = true
        return null
      }
      if (outcome.kind === 'failed') {
        lastRefreshTransient = isTransientRefreshFailure(outcome.error.kind)
        return null
      }
      // 刷新期间换了人 / 退出了：结果作废，不写回
      if (latestSession === null || latestSession.identity.accountId !== current.identity.accountId) {
        lastRefreshTransient = true
        return null
      }
      lastRefreshTransient = false
      await wrappedStore.writeSession({
        identity: current.identity,
        token: {
          accessToken: outcome.value.accessToken,
          refreshToken: outcome.value.refreshToken ?? current.token.refreshToken,
          expiresAtMs: outcome.value.expiresAtMs,
        },
      })
      return { accessToken: outcome.value.accessToken }
    },
    onSessionLost: () => {
      if (lastRefreshTransient) {
        return
      }
      latestAccessToken = null
      // P0-06：会话真失效 ⇒ 活动 scope 立刻收回游客区；失败也至少不许留在失效账号上。
      const record = applyScope(null, 'session-lost')
      if (!record.result.ok) {
        latestAccountId = null
      }
      latestSession = null
      input.onSessionLost?.()
    },
  }

  const tokens = input.tokens ?? defaultTokens

  const gateway = createMobileAccountGateway({
    network: input.network,
    baseUrl: input.baseUrl,
    tokens,
    readIdentity: () => (latestSession === null ? null : latestSession.identity),
    ...(input.nowMs === undefined ? {} : { nowMs: input.nowMs }),
    ...(input.readDeviceId === undefined ? {} : { readDeviceId: input.readDeviceId }),
  })
  gatewayRef = gateway

  return {
    gateway,
    store: wrappedStore,
    cache,
    readAccessToken: () => tokens.readAccessToken(),
    // 没有会话 ⇒ 游客作用域（`default` 是历史值，见 accountScopeGuard 的 GUEST_SCOPE_ID）。
    readAccountId: () => currentScope(),
    readScopeId: () => currentScope(),
    lastScopeSwitch: () => lastSwitch,
  }
}
