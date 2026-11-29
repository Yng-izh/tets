/**
 * 会话落地：`SessionStorePort` 的 `expo-secure-store` 实现（W14-02 子项 B1）。
 *
 * ## 为什么必须是 SecureStore，而不是 AsyncStorage / IndexedDB
 *
 * token 是**服务端签发的会话凭据**：拿到它的人可以直接读用户余额、下发消费。AsyncStorage 与
 * IndexedDB 在 Android 上就是明文文件（`RKStorage` / LevelDB），root 或有备份权限的进程能直接读；
 * `expo-secure-store` 走的是 Keychain（iOS）/ Keystore 加密的 SharedPreferences（Android）。
 * 所以本文件是 token 的**唯一**落地点，且它只依赖一个三方法的最小 KV 端口 —— 端口背后
 * 只能接 SecureStore，接别的等于把这条口径废掉。
 *
 * ## 三个具体约束
 *
 * 1. **一律不记录敏感值。** 本文件没有 console、没有 `throw new Error(e.message)`：
 *    KV 层报错时抛出去的是**固定文案**，绝不把 token / 请求体拼进错误对象。
 *    外部能拿到的诊断信息只有 `redactSession()` 产出的「有没有 token、什么时候过期」。
 * 2. **两个独立命名空间。** `session.<accountId>` 只放 token 槽 + 身份，`modelkey.<accountId>`
 *    只放用户自己的模型 Key。两者互不覆盖（合成一个槽会让「退出登录顺手清掉用户 API Key」或
 *    「切号后仍用上一个人的 Key 发请求」必然发生其一）。分隔符必须是点号：原生 SecureStore
 *    端口只接受 `/^[A-Za-z0-9._-]+$/`，冒号会直接抛 TypeError。
 * 3. **索引是显式维护的。** `listAccountIds()` 需要一份索引；SecureStore 没有「列 key」的 API。
 *    索引里只放 accountId（不是凭据），并在 `dropSession` 时同步剔除。索引损坏时的行为是
 *    **返回空列表**（失败关闭：宁可让用户重新登录，也不要凭一份损坏的索引去猜哪个账号存在）。
 */
import type { AccountIdentity, SessionStorePort, StoredSession, TokenSlot } from '../../../../../src/features/accounts/index.js'

/** 最小安全存储端口：背后只能是 `expo-secure-store`（见 `expoSecureStoreKv.ts`） */
export interface SecureKv {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  remove(key: string): Promise<void>
}

export interface SecureSessionStoreOptions {
  readonly kv: SecureKv
  /** key 前缀；给测试留一个隔离位，生产用缺省值 */
  readonly keyPrefix?: string
}

export const DEFAULT_SECURE_KEY_PREFIX = 'jingluo.auth.'

/** SecureStore 在部分平台对单值有 2 KiB 上限：超了必须在写之前就失败，而不是被截断 */
export const MAX_SECURE_VALUE_BYTES = 2048

/** accountId 会进 key，所以只允许安全字符（不许出现 `:` 以避免伪造另一个命名空间） */
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9._@+-]{1,128}$/

/**
 * key 名里的 accountId 再清一遍字符（`@` / `+` → `_`）。
 * 原生 SecureStore 端口强制 key 匹配 `/^[A-Za-z0-9._-]+$/`，含冒号或 `@` 会直接抛 TypeError，
 * 所以分隔符用**点号**，与 `shell/adapters/accounts.ts` 的 `session.` / `modelkey.` 写法一致。
 */
const sanitizeKeySegment = (accountId: string): string => accountId.replace(/[^A-Za-z0-9._-]/g, '_')

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readString = (record: Record<string, unknown>, key: string): string | null =>
  typeof record[key] === 'string' ? (record[key] as string) : null

const readFiniteNumber = (record: Record<string, unknown>, key: string): number | null =>
  typeof record[key] === 'number' && Number.isFinite(record[key] as number) ? (record[key] as number) : null

/** 固定文案的存储错误：**不携带任何存储值**（连 cause 都不挂，避免被日志序列化出来） */
const storeFailure = (operation: string): Error => new Error(`安全存储操作失败（${operation}）`)

const assertAccountId = (accountId: string): void => {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new Error('账号标识不合法，拒绝写入安全存储')
  }
}

const parseIdentity = (raw: unknown): AccountIdentity | null => {
  if (!isRecord(raw)) {
    return null
  }
  const accountId = readString(raw, 'accountId')
  const email = readString(raw, 'email')
  const displayName = readString(raw, 'displayName')
  if (accountId === null || email === null || displayName === null) {
    return null
  }
  return { accountId, email, displayName }
}

const parseTokenSlot = (raw: unknown): TokenSlot | null => {
  if (!isRecord(raw)) {
    return null
  }
  const accessToken = readString(raw, 'accessToken')
  const refreshRaw = raw['refreshToken']
  const refreshToken = refreshRaw === null ? null : typeof refreshRaw === 'string' ? refreshRaw : undefined
  const expiresAtMs = readFiniteNumber(raw, 'expiresAtMs')
  if (accessToken === null || accessToken === '' || refreshToken === undefined || expiresAtMs === null) {
    return null
  }
  return { accessToken, refreshToken, expiresAtMs }
}

/** 诊断用的安全摘要：只说明「有没有、什么时候过期」，**不含任何凭据** */
export interface SessionRedaction {
  readonly accountId: string
  readonly email: string
  readonly hasAccessToken: boolean
  readonly hasRefreshToken: boolean
  readonly expiresAtMs: number
}

export const redactSession = (session: StoredSession): SessionRedaction => ({
  accountId: session.identity.accountId,
  email: session.identity.email,
  hasAccessToken: session.token.accessToken !== '',
  hasRefreshToken: session.token.refreshToken !== null,
  expiresAtMs: session.token.expiresAtMs,
})

export interface SecureSessionStore extends SessionStorePort {
  /** 清掉某账号的 token 槽与模型 Key 槽（退出登录 / 切号时用；**不动别的账号**） */
  clearAccount(accountId: string): Promise<void>
}

export const createSecureSessionStore = (options: SecureSessionStoreOptions): SecureSessionStore => {
  const { kv } = options
  const prefix = options.keyPrefix ?? DEFAULT_SECURE_KEY_PREFIX
  const sessionKeyOf = (accountId: string): string => `${prefix}session.${sanitizeKeySegment(accountId)}`
  const modelKeyOf = (accountId: string): string => `${prefix}modelkey.${sanitizeKeySegment(accountId)}`
  const indexKey = `${prefix}index`

  const readIndex = async (): Promise<readonly string[]> => {
    let raw: string | null
    try {
      raw = await kv.get(indexKey)
    } catch {
      // 索引读不出来当作「没有本地会话」：失败关闭，不要凭猜测恢复
      return []
    }
    if (raw === null) {
      return []
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return []
    }
    if (!Array.isArray(parsed)) {
      return []
    }
    return parsed.filter((entry): entry is string => typeof entry === 'string' && ACCOUNT_ID_PATTERN.test(entry))
  }

  const writeIndex = async (accountIds: readonly string[]): Promise<void> => {
    try {
      await kv.set(indexKey, JSON.stringify([...new Set(accountIds)]))
    } catch {
      throw storeFailure('index')
    }
  }

  const addToIndex = async (accountId: string): Promise<void> => {
    const current = await readIndex()
    if (current.includes(accountId)) {
      return
    }
    await writeIndex([...current, accountId])
  }

  const removeFromIndex = async (accountId: string): Promise<void> => {
    const current = await readIndex()
    if (!current.includes(accountId)) {
      return
    }
    await writeIndex(current.filter((entry) => entry !== accountId))
  }

  const writeSession: SessionStorePort['writeSession'] = async (session) => {
    const accountId = session.identity.accountId
    assertAccountId(accountId)
    if (session.token.accessToken === '') {
      throw new Error('拒绝写入空 token')
    }
    const payload = JSON.stringify({ identity: session.identity, token: session.token })
    // 超限就失败：被 SecureStore 截断的 JSON 读回来会变成「会话损坏」，那比写失败更难排查
    if (payload.length > MAX_SECURE_VALUE_BYTES) {
      throw storeFailure('write:too-large')
    }
    try {
      await kv.set(sessionKeyOf(accountId), payload)
    } catch {
      throw storeFailure('write')
    }
    await addToIndex(accountId)
  }

  const readSession: SessionStorePort['readSession'] = async (accountId) => {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) {
      return null
    }
    let raw: string | null
    try {
      raw = await kv.get(sessionKeyOf(accountId))
    } catch {
      throw storeFailure('read')
    }
    if (raw === null) {
      return null
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return null
    }
    if (!isRecord(parsed)) {
      return null
    }
    const identity = parseIdentity(parsed['identity'])
    const token = parseTokenSlot(parsed['token'])
    if (identity === null || token === null) {
      return null
    }
    return { identity, token }
  }

  const dropSession: SessionStorePort['dropSession'] = async (accountId) => {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) {
      return
    }
    try {
      await kv.remove(sessionKeyOf(accountId))
    } catch {
      throw storeFailure('drop')
    }
    await removeFromIndex(accountId)
  }

  const readModelKey: SessionStorePort['readModelKey'] = async (accountId) => {
    if (!ACCOUNT_ID_PATTERN.test(accountId)) {
      return null
    }
    try {
      return await kv.get(modelKeyOf(accountId))
    } catch {
      throw storeFailure('read:modelkey')
    }
  }

  const writeModelKey: SessionStorePort['writeModelKey'] = async (accountId, key) => {
    assertAccountId(accountId)
    try {
      if (key === null || key === '') {
        await kv.remove(modelKeyOf(accountId))
        return
      }
      await kv.set(modelKeyOf(accountId), key)
    } catch {
      throw storeFailure('write:modelkey')
    }
  }

  const listAccountIds: SessionStorePort['listAccountIds'] = async () => readIndex()

  return {
    readSession,
    writeSession,
    dropSession,
    readModelKey,
    writeModelKey,
    listAccountIds,
    async clearAccount(accountId: string): Promise<void> {
      assertAccountId(accountId)
      await dropSession(accountId)
      await writeModelKey(accountId, null)
    },
  }
}
