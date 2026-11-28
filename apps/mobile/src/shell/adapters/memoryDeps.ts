/**
 * F11 memory 的**派生存储**接线（W14-01 子项 B）。
 *
 * `DerivedMemoryStorePort` 的三个动作（read / replace / drop）落在 W13 schema 的
 * `session_memory` 表上，键 `(session_id, memory_key)` —— 一个会话一条 JSON 数组。
 * 为什么整份存 JSON 而不是把每条派生记录拆成行：本层只是**持久化实现**，
 * 「一条派生记录长什么样」由 `features/memory` 的领域类型定义；拆行就等于在这里
 * 再造一份列级真源，领域加字段时必然漂移。
 *
 * 三条口径：
 *   · 读出来不是合法 JSON / 不是数组 ⇒ **抛错**（`derived-store-corrupt` 那一族），
 *     绝不返回 `[]` 冒充「这个会话没有记忆」；
 *   · `replace` 是整份覆盖（与端口合同一致），先删后插在**同一事务**里；
 *   · `drop` 返回**实际删掉的条数**（领域层用它对账「清了多少」）。
 *
 * `transcript`（原文只读端口）**不在本文件实现**：原文归会话存储，需要在
 * `services/chat/storage` 的会话文本投影上做一次映射，属未接线部分（见 W14-01 报告）。
 */
import type { DerivedEntry, DerivedMemoryStorePort, MemoryDeps, ClockPort, IdPort, TranscriptPort } from '../../../../../src/features/memory/index.js'
import type { SqlExecutorPort } from '../../../../../src/features/memory/index.js'

/** 派生记忆在 `session_memory` 里的固定 memoryKey（一个会话一条）。 */
export const DERIVED_MEMORY_KEY = 'derived:v1'

const SESSION_MEMORY_SCHEMA_VERSION = 1

const ENTRIES_TABLE_ROWS = [
  'session_id',
  'memory_key',
  'content',
  'derived_summary',
  'updated_at',
  'schema_version',
] as const

export const createSqlDerivedMemoryStore = (executor: SqlExecutorPort, now: () => number = Date.now): DerivedMemoryStorePort => {
  const deleteSession = async (sessionId: string): Promise<number> => {
    const rows = await executor.query<{ total: number | null }>(
      'SELECT COUNT(*) AS total FROM session_memory WHERE session_id = ? AND memory_key = ?',
      [sessionId, DERIVED_MEMORY_KEY],
    )
    const total = rows[0]?.total ?? 0
    await executor.exec('DELETE FROM session_memory WHERE session_id = ? AND memory_key = ?', [
      sessionId,
      DERIVED_MEMORY_KEY,
    ])
    return typeof total === 'number' ? total : 0
  }

  return {
    read: async (sessionId) => {
      const rows = await executor.query<{ content: string }>(
        'SELECT content FROM session_memory WHERE session_id = ? AND memory_key = ?',
        [sessionId, DERIVED_MEMORY_KEY],
      )
      const raw = rows[0]?.content
      if (raw === undefined) {
        return []
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        throw new Error(`派生记忆不是合法 JSON（session=${sessionId}）：不返回空列表冒充「没有记忆」`)
      }
      if (!Array.isArray(parsed)) {
        throw new Error(`派生记忆不是数组（session=${sessionId}）：不返回空列表冒充「没有记忆」`)
      }
      return parsed as readonly DerivedEntry[]
    },
    replace: async (sessionId, entries) => {
      const content = JSON.stringify(entries)
      const write = async (): Promise<void> => {
        await deleteSession(sessionId)
        await executor.exec(
          `INSERT OR REPLACE INTO session_memory (${ENTRIES_TABLE_ROWS.join(', ')}) VALUES (?, ?, ?, ?, ?, ?)`,
          [sessionId, DERIVED_MEMORY_KEY, content, null, now(), SESSION_MEMORY_SCHEMA_VERSION],
        )
      }
      if (executor.transaction === undefined) {
        await write()
        return
      }
      await executor.transaction(write)
    },
    drop: (sessionId) => deleteSession(sessionId),
  }
}

export type MobileMemoryDepsInput = {
  readonly executor: SqlExecutorPort
  /** 原文只读端口（由会话存储侧提供；未接线时调用方传入会显式失败的实现，不要塞空实现） */
  readonly transcript: TranscriptPort
  readonly clock: ClockPort
  readonly ids: IdPort
  readonly now?: () => number
}

export const createMobileMemoryDeps = (input: MobileMemoryDepsInput): MemoryDeps => ({
  transcript: input.transcript,
  store: createSqlDerivedMemoryStore(input.executor, input.now ?? Date.now),
  clock: input.clock,
  ids: input.ids,
})
