/**
 * 本机已有会话 → 导入计划的 `existing.sessionIds`，以及回执里的「新增 / 合并」计数。
 *
 * 真源：`features.sessions.list()`（`assembleFeatures.ts`）返回 `SessionResult<SessionSummary[]>`，
 * 即 `{ ok: true, value: [{ id, title, ... }] }` 或 `{ ok: false, error }`。
 * 旧实现只认「数组」与「`{ sessions: [...] }`」，认不出 `value`，于是 `existing.sessionIds` 恒为空，
 * 重复导入的会话全被计划成 `insert`，回执谎报「新增 N 个对话」。
 *
 * 失败关闭：读不出来（`ok: false`）或形状认不出，一律抛错，**不回退成空列表** ——
 * 空列表会把「本机已有」说成「本机没有」，回执与预览都会虚报。
 */
import type { ExistingTarget, ImportPlan } from '@jingluo/core/history'

const rowsOf = (value: unknown): readonly unknown[] | null => {
  if (Array.isArray(value)) {
    return value
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as { ok?: unknown; value?: unknown; sessions?: unknown }
    if (record.ok === false) {
      return null
    }
    // `SessionResult` 成功形：{ ok: true, value: SessionSummary[] }（也容忍 value 里再包一层 { sessions }）
    if (record.ok === true) {
      return rowsOf(record.value)
    }
    if (Array.isArray(record.sessions)) {
      return record.sessions
    }
  }
  return null
}

/** 会话 id 列表。认不出形状 / 列表读取失败 → 抛错（不返回空表）。 */
export const sessionIdsOf = (value: unknown): readonly string[] => {
  const rows = rowsOf(value)
  if (rows === null) {
    throw new Error('sessions.list 返回了无法识别的结果，无法判断哪些对话已在本机')
  }
  const ids: string[] = []
  for (const row of rows) {
    const id = typeof row === 'object' && row !== null ? (row as { id?: unknown }).id : undefined
    if (typeof id !== 'string' || id === '') {
      throw new Error('sessions.list 的某一行没有字符串 id，无法判断哪些对话已在本机')
    }
    ids.push(id)
  }
  return ids
}

/** 导入计划用的「目标库现状」。附件摘要查询端口本机没有：附件按新增处理（commit 按 id upsert，不会写重复行）。 */
export const existingTargetOf = async (list: () => Promise<unknown>): Promise<ExistingTarget> => ({
  sessionIds: sessionIdsOf(await list()),
  attachments: [],
})

/** 回执计数：全部来自计划里每个会话的 action，不另算。 */
export const receiptCountsOf = (
  plan: Pick<ImportPlan, 'sessions'>,
): { readonly added: number; readonly merged: number } => ({
  added: plan.sessions.filter((session) => session.action === 'insert').length,
  merged: plan.sessions.filter((session) => session.action === 'merge').length,
})
