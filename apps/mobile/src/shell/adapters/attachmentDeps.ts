/**
 * F08 attachments 的接线（W14-01 子项 B）。
 *
 * 两块都来自 W13 的现成实现，本文件只做**拼装**：
 *   · 存储端口 `AttachmentPorts` —— `src/infrastructure/attachments/attachmentRepository.ts`
 *     （`attachment_meta` / `file_objects` / `attachment_texts` 三张表）；
 *   · 引用计数端口 `AttachmentRefPort` —— 落在 `message_attachments` 表上
 *     （`(message_key, ordinal)` 主键，冗余 `session_id` 便于按会话取引用）。
 *
 * 引用表的两条事实必须写清（否则 add 会在真机上撞外键）：
 *   1. `message_attachments.message_key` 外键指向 `messages(message_key)`，
 *      `session_id` 外键指向 `sessions(id)` —— **会话与消息必须先落库**，再登记引用；
 *   2. `ordinal` 在一条消息内单调，本实现取「当前最大 + 1」，不做重排。
 *
 * 摘要函数 `hash` 由调用方注入（`checksum` 端口）：本层不直接摸 WebCrypto / node:crypto。
 */
import type { SqliteDriverPort } from '../../../../../src/infrastructure/storage/sqlite/driver.js'
import type { SqliteAttachmentRepositoryOptions } from '../../../../../src/infrastructure/attachments/attachmentRepository.js'
import { createSqliteAttachmentRepository } from '../../../../../src/infrastructure/attachments/attachmentRepository.js'
import type {
  AttachmentPorts,
  AttachmentRef,
  AttachmentRefPort,
} from '../../../../../src/features/attachments/index.js'
import type { HashFn } from '../../../../../src/services/chat/protection/types.js'
import { createSqlExecutor } from './sql.js'

/** `message_attachments` 的引用表端口：整表读 + 追加 + 逐条删（不存在的引用视为已删）。 */
export const createMessageAttachmentRefPort = (driver: SqliteDriverPort): AttachmentRefPort => {
  const executor = createSqlExecutor(driver)
  return {
    readAll: async () => {
      const rows = await executor.query<{ session_id: string; message_key: string; attachment_id: string }>(
        'SELECT session_id, message_key, attachment_id FROM message_attachments ORDER BY session_id, message_key, ordinal',
      )
      return rows.map((row) => ({
        sessionId: row.session_id,
        messageId: row.message_key,
        attachmentId: row.attachment_id,
      }))
    },
    add: async (ref) => {
      const rows = await executor.query<{ ordinal: number }>(
        'SELECT ordinal FROM message_attachments WHERE message_key = ? ORDER BY ordinal DESC LIMIT 1',
        [ref.messageId],
      )
      const last = rows[0]?.ordinal
      const ordinal = typeof last === 'number' ? last + 1 : 0
      await executor.exec(
        'INSERT OR REPLACE INTO message_attachments (session_id, message_key, ordinal, attachment_id) VALUES (?, ?, ?, ?)',
        [ref.sessionId, ref.messageId, ordinal, ref.attachmentId],
      )
    },
    remove: async (refs: readonly AttachmentRef[]) => {
      for (const ref of refs) {
        await executor.exec('DELETE FROM message_attachments WHERE message_key = ? AND attachment_id = ?', [
          ref.messageId,
          ref.attachmentId,
        ])
      }
    },
  }
}

export type MobileAttachmentDepsInput = {
  readonly driver: SqliteDriverPort
  readonly hash: HashFn
  readonly options?: SqliteAttachmentRepositoryOptions
}

export type MobileAttachmentWiring = {
  readonly port: AttachmentPorts
  readonly refs: AttachmentRefPort
  readonly hash: HashFn
}

/** `features/attachments` 的三件依赖（`port` / `refs` / `hash`），形状即 `AttachmentDeps`。 */
export const createMobileAttachmentDeps = (input: MobileAttachmentDepsInput): MobileAttachmentWiring => {
  const repository = createSqliteAttachmentRepository(input.driver, input.options ?? {})
  return {
    port: repository.ports,
    refs: createMessageAttachmentRefPort(input.driver),
    hash: input.hash,
  }
}
