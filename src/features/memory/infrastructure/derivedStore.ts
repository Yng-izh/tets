/**
 * 派生记忆存储的**真实现**：注入一个键值存储（`StorageLike`，与 localStorage 同形），
 * 自己决定键空间、编码与"读不出来怎么办"。
 *
 * 为什么不写进 `src/services/memory/`：那个目录是 **vendored 的第三方实现**（SillyTavern 扩展
 * Summaryception，AGPL-3.0，见该目录 README「来源、许可证与门禁」），且被 `.oxlintrc.json`
 * 用 `ignorePatterns` 整体排除在 lint 之外。把自研 MIT 代码混进那个目录有两个问题：
 * 许可传染，以及新代码拿不到 lint / 格式化保护。所以 TS 端口 + 实现落在本模块，
 * 旧目录保持"只同步上游、不就地重写"的原状（详见 W8-07-REPORT.md）。
 *
 * 三条实现口径：
 * 1. 键里带会话 id：**没有跨会话的共享键**，从数据结构上就没有串槽的地方。
 * 2. 解析失败抛 `derived-store-corrupt`，绝不返回空数组——返回空等于「假装这个会话没记忆」，
 *    下一轮会重算并把坏数据覆盖掉，用户原来看得见的记忆就无声消失了。
 * 3. 只有 `drop(sessionId)`，没有「清空全部」：清库这种动作不该由记忆层提供。
 */
import { MemoryError } from '../domain/errors.js'
import type { DerivedEntry, DerivedKind, SessionId } from '../domain/memoryRecord.js'
import type { DerivedMemoryStorePort } from '../ports/index.js'

export type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

/** 版本号进键名：换 schema 时老数据不会被按新格式误读（要么读不到，要么报损坏） */
export const DERIVED_KEY_PREFIX = 'jl:memory:derived:v1:'

export const derivedKey = (sessionId: SessionId): string => {
  if (sessionId.trim() === '') {
    throw new MemoryError('session-id-required', '派生记忆存储必须指名会话')
  }
  return `${DERIVED_KEY_PREFIX}${sessionId}`
}

const KINDS: readonly DerivedKind[] = ['summary', 'vector']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const asString = (source: Record<string, unknown>, key: string): string | null => {
  const value = source[key]
  return typeof value === 'string' ? value : null
}

const asNumber = (source: Record<string, unknown>, key: string): number | null => {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

const asStringArray = (source: Record<string, unknown>, key: string): readonly string[] | null => {
  const value = source[key]
  if (!Array.isArray(value)) {
    return null
  }
  const items: unknown[] = value
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== 'string') {
      return null
    }
    out.push(item)
  }
  return out
}

const toEntry = (value: unknown): DerivedEntry | null => {
  if (!isRecord(value)) {
    return null
  }
  const entryId = asString(value, 'entryId')
  const sessionId = asString(value, 'sessionId')
  const kind = asString(value, 'kind')
  const text = asString(value, 'text')
  const revision = asNumber(value, 'revision')
  const builtAtMs = asNumber(value, 'builtAtMs')
  const sourceTurnIds = asStringArray(value, 'sourceTurnIds')
  if (
    entryId === null ||
    sessionId === null ||
    kind === null ||
    text === null ||
    revision === null ||
    builtAtMs === null ||
    sourceTurnIds === null ||
    !(KINDS as readonly string[]).includes(kind)
  ) {
    return null
  }
  return {
    entryId,
    sessionId,
    kind: kind as DerivedKind,
    sourceTurnIds,
    text,
    revision,
    builtAtMs,
  }
}

/** 解析一个会话的派生记录；任何一条不合规都整体报损坏（半个真相比没有更危险） */
const parseEntries = (raw: string, sessionId: SessionId): readonly DerivedEntry[] => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new MemoryError('derived-store-corrupt', `会话 ${sessionId} 的派生记忆不是合法 JSON`)
  }
  if (!Array.isArray(parsed)) {
    throw new MemoryError('derived-store-corrupt', `会话 ${sessionId} 的派生记忆不是数组`)
  }
  const items: unknown[] = parsed
  const entries: DerivedEntry[] = []
  for (const item of items) {
    const entry = toEntry(item)
    if (entry === null) {
      throw new MemoryError('derived-store-corrupt', `会话 ${sessionId} 的派生记录字段不完整`)
    }
    if (entry.sessionId !== sessionId) {
      throw new MemoryError(
        'cross-session-entry',
        `会话 ${sessionId} 的键下出现了 ${entry.sessionId} 的记录`
      )
    }
    entries.push(entry)
  }
  return entries
}

const assertSameSession = (sessionId: SessionId, entries: readonly DerivedEntry[]): void => {
  for (const entry of entries) {
    if (entry.sessionId !== sessionId) {
      throw new MemoryError(
        'cross-session-entry',
        `拒绝把 ${entry.sessionId} 的记录写进 ${sessionId} 的槽`
      )
    }
  }
}

export const createDerivedMemoryStore = (storage: StorageLike): DerivedMemoryStorePort => ({
  read: async (sessionId) => {
    const raw = storage.getItem(derivedKey(sessionId))
    return raw === null ? [] : parseEntries(raw, sessionId)
  },
  replace: async (sessionId, entries) => {
    assertSameSession(sessionId, entries)
    storage.setItem(derivedKey(sessionId), JSON.stringify(entries))
  },
  drop: async (sessionId) => {
    const key = derivedKey(sessionId)
    const raw = storage.getItem(key)
    if (raw === null) {
      return 0
    }
    const existing = parseEntries(raw, sessionId)
    storage.removeItem(key)
    return existing.length
  },
})
