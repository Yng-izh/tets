/**
 * F09 planImport：把「归档里有什么」变成「这一趟要做什么」——**纯计划，不写任何东西**。
 *
 * 为什么计划必须独立成一步：界面要在用户点确认之前显示「将新增 N 条 / 覆盖 M 条 / 跳过 K 条、
 * 有 J 个附件缺原件」，而计划阶段如果动了数据，用户取消就留下了半套导入。
 *
 * 冲突口径：
 *   - 会话 id 已存在：`replace` 覆盖、`merge` 按消息 id 合并、`skip` 整个跳过；
 *   - 附件：目标库没有 → 写；有且摘要相同 → 保留（幂等）；有且摘要不同 → **拒绝**
 *     （同一个 id 由内容摘要决定，摘要不同只可能是存储坏了，静默覆盖会毁掉用户原件）。
 */

import { historyFail } from './errors.js'
import type { ArchiveInspection } from './inspect.js'
import type {
  ImportPlan,
  ImportStrategy,
  ExistingTarget,
  ImportAttachmentAction,
  ImportSessionAction,
} from './types.js'

export type PlanOptions = {
  strategy: ImportStrategy
}

const planSession = (existing: Set<string>, sessionId: string, strategy: ImportStrategy): ImportSessionAction => {
  if (!existing.has(sessionId)) {
    return 'insert'
  }
  return strategy === 'replace' ? 'replace' : strategy === 'merge' ? 'merge' : 'skip'
}

const planAttachment = (
  target: ReadonlyMap<string, string | null>,
  attachmentId: string,
  sha256: string | null,
  hasOriginal: boolean
): ImportAttachmentAction => {
  if (!hasOriginal) {
    // 归档本来就没带原件：元数据照收，状态在界面显示为「原件缺失」
    return 'missing'
  }
  if (!target.has(attachmentId)) {
    return 'write'
  }
  const existing = target.get(attachmentId)
  if (existing !== null && existing !== undefined && sha256 !== null && existing !== sha256) {
    historyFail('historyAttachmentConflict', { attachmentId, existing, incoming: sha256 })
  }
  return 'keep'
}

export const planImport = (
  inspection: ArchiveInspection,
  existing: ExistingTarget,
  options: PlanOptions
): ImportPlan => {
  const existingSessions = new Set(existing.sessionIds)
  const targetAttachments = new Map(existing.attachments.map((item) => [item.id, item.sha256]))
  const sessions: { id: string; action: ImportSessionAction }[] = []
  const attachments = new Map<string, { id: string; action: ImportAttachmentAction; sha256: string | null }>()

  const { document: doc } = inspection
  for (const session of doc.sessions) {
    sessions.push({ id: session.id, action: planSession(existingSessions, session.id, options.strategy) })
    for (const message of session.messages) {
      for (const attachment of message.attachments) {
        if (attachments.has(attachment.id)) {
          continue
        }
        attachments.set(attachment.id, {
          id: attachment.id,
          action: planAttachment(targetAttachments, attachment.id, attachment.sha256, inspection.originals.has(attachment.id)),
          sha256: attachment.sha256,
        })
      }
    }
  }

  return {
    strategy: options.strategy,
    sessions,
    attachments: [...attachments.keys()]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((id) => {
        const item = attachments.get(id)
        if (item === undefined) {
          return historyFail('historyImportPlanInvalid', { attachmentId: id })
        }
        return item
      }),
    warnings: inspection.warnings,
    stats: inspection.stats,
  }
}
