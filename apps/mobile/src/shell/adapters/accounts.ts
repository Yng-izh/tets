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
  type AccountsDeps,
  type SessionStorePort,
  type StoredSession,
  type TokenSlot,
} from '../../../../../src/features/accounts/index.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import type { SecureStorePort } from '../../../../../src/services/platform/secureStore.js'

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
}

export const createMobileAccountsDeps = (
  input: MobileAccountsDepsInput,
): AccountsDeps & {
  readonly gateway: ConsumeAuthGateway
  readonly readAccessToken: () => string | null
  readonly readAccountId: () => string
} => {
  const store = input.store ?? createMobileAccountSessionStore(input.secureStore)
  const cache = input.cache ?? createAccountCache()
  let latestAccessToken: string | null = null
  let latestAccountId = 'default'

  /** 当前内存里的会话（身份 + token 槽）：刷新要用它的 refresh token，恢复 / 登录 / 写回都经过 wrappedStore 更新它。 */
  let latestSession: StoredSession | null = null
  /** 最近一次刷新失败是否「暂时性」（断网 / 服务端抖动）：暂时性失败不判会话失效，否则一次断网就掉登录。 */
  let lastRefreshTransient = false
  let gatewayRef: ConsumeAuthGateway | null = null

  const wrappedStore: SessionStorePort = {
    readSession: async (accountId) => {
      const session = await store.readSession(accountId)
      if (session !== null) {
        latestAccessToken = session.token.accessToken
        latestAccountId = session.identity.accountId
        latestSession = session
      }
      return session
    },
    writeSession: async (session) => {
      latestAccessToken = session.token.accessToken
      latestAccountId = session.identity.accountId
      latestSession = session
      await store.writeSession(session)
    },
    dropSession: async (accountId) => {
      latestAccessToken = null
      if (latestSession !== null && latestSession.identity.accountId === accountId) {
        latestSession = null
      }
      await store.dropSession(accountId)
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
      try {
        outcome = await gateway.refresh(current.token.refreshToken, createCancelScope())
      } catch {
        lastRefreshTransient = true
        return null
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
    readAccountId: () => latestAccountId,
  }
}
