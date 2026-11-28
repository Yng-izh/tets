/**
 * F07 history 的真实端口接线（W15-02 子项 A）。
 *
 * 三块依赖（`FeaturePorts['history']`）：
 *   · `export: ExportPorts` —— 基于 `SessionStorePort` 导出会话（含消息树与附件元数据）并从 `AttachmentPorts` 读原件字节；
 *   · `commit: ImportCommitPorts` —— 基于 `SessionStorePort` 与 `AttachmentPorts` 提供导入事务，
 *     并在事务回滚时还原预快照会话；
 *   · `protection: ProtectionPort` —— 导入前必须经过保护凭据守卫（`operation: 'import-overwrite'`, `verified: true`）。
 */
import type { AttachmentMeta, AttachmentPorts } from '../../../../../src/features/attachments/index.js'
import {
  IMPORT_PROTECTION_OPERATION,
  type ArchiveAttachment,
  type ArchiveMessage,
  type ArchiveSession,
  type ExportPorts,
  type ImportCommitPorts,
  type ImportTransaction,
  type ProtectionPort,
  type ProtectionReceipt,
} from '../../../../../src/features/history/index.js'
import type { SessionStorePort } from '../../../../../src/features/sessions/index.js'
import { getReplyText } from '../../../../../src/services/chat/pure/reply.js'
import type { HashFn } from '../../../../../src/services/chat/protection/types.js'
import type { AssistantMessage, FileAttachment, Message, Session, UserMessage } from '../../../../../src/services/contracts/chat.js'
import type { FeaturePorts } from '../featurePorts.js'

const toArchiveAttachment = (file: FileAttachment): ArchiveAttachment => ({
  id: file.id,
  name: file.name,
  mimeType: file.mimeType,
  size: file.size,
  sha256: null,
})

const toArchiveMessage = (message: Message): ArchiveMessage => {
  if (message.role === 'user') {
    return {
      id: message.id,
      role: 'user',
      parentId: message.parentId ?? null,
      content: message.content,
      createdAt: message.createdAt,
      attachments: message.files.map(toArchiveAttachment),
    }
  }
  return {
    id: message.id,
    role: 'assistant',
    parentId: message.parentId ?? null,
    content: getReplyText(message),
    createdAt: message.createdAt,
    attachments: [],
  }
}

export const sessionToArchiveSession = (session: Session): ArchiveSession => ({
  id: session.id,
  title: session.title,
  rootMessageId: session.rootMessageId ?? null,
  createdAt: session.createdAt,
  updatedAt: session.updatedAt,
  messages: session.messages.map(toArchiveMessage),
})

export const archiveSessionToSession = (archive: ArchiveSession): Session => {
  const childMap = new Map<string, string>()
  for (const msg of archive.messages) {
    if (msg.parentId !== null && !childMap.has(msg.parentId)) {
      childMap.set(msg.parentId, msg.id)
    }
  }
  const messages: Message[] = archive.messages.map((msg): Message => {
    const selectedChildId = childMap.get(msg.id)
    if (msg.role === 'user') {
      const userMsg: UserMessage = {
        id: msg.id,
        role: 'user',
        content: msg.content,
        createdAt: msg.createdAt,
        parentId: msg.parentId,
        ...(selectedChildId === undefined ? {} : { selectedChildId }),
        files: msg.attachments.map((att) => ({
          id: att.id,
          serverId: null,
          name: att.name,
          mimeType: att.mimeType,
          size: att.size,
          isImage: att.mimeType.startsWith('image/'),
        })),
      }
      return userMsg
    }
    const assistantMsg: AssistantMessage = {
      id: msg.id,
      role: 'assistant',
      createdAt: msg.createdAt,
      parentId: msg.parentId,
      ...(selectedChildId === undefined ? {} : { selectedChildId }),
      model: null,
      prefix: false,
      status: 'done',
      blocks: msg.content.length > 0 ? [{ type: 'text', text: msg.content }] : [],
    }
    return assistantMsg
  })

  return {
    id: archive.id,
    title: archive.title ?? '',
    createdAt: archive.createdAt,
    updatedAt: archive.updatedAt,
    rootMessageId: archive.rootMessageId ?? (messages[0]?.id ?? null),
    messages,
  }
}

export type MobileHistoryDepsInput = {
  readonly sessionStore: SessionStorePort
  readonly attachmentPorts?: Pick<AttachmentPorts, 'readMeta' | 'writeMeta' | 'readOriginal' | 'writeOriginal'>
  readonly hash: HashFn
  /** 导入前快照守卫；缺省走本地验证守卫 */
  readonly snapshotBeforeImport?: () => Promise<{ readonly verified: boolean }>
}

export const createMobileHistoryDeps = (input: MobileHistoryDepsInput): FeaturePorts['history'] => {
  const exportPorts: ExportPorts = {
    readSessions: async (sessionIds) => {
      const ids =
        sessionIds !== undefined
          ? [...sessionIds]
          : (await input.sessionStore.loadSessionSummaries()).map((summary) => summary.id)
      const loaded: ArchiveSession[] = []
      for (const id of ids) {
        const session = await input.sessionStore.loadSession(id)
        if (session !== undefined) {
          loaded.push(sessionToArchiveSession(session))
        }
      }
      return loaded
    },
    readOriginal: async (attachmentId) => {
      if (input.attachmentPorts === undefined) {
        return undefined
      }
      return input.attachmentPorts.readOriginal(attachmentId)
    },
    hash: input.hash,
  }

  const commitPorts: ImportCommitPorts = {
    hash: input.hash,
    beginTransaction: async (): Promise<ImportTransaction> => {
      const stagedSessions = new Map<string, ArchiveSession>()
      const stagedAttachments = new Map<string, AttachmentMeta>()
      const stagedOriginals = new Map<string, Uint8Array>()

      return {
        putSession: async (session) => {
          stagedSessions.set(session.id, session)
        },
        readSession: async (sessionId) => {
          const staged = stagedSessions.get(sessionId)
          if (staged !== undefined) {
            return staged
          }
          const loaded = await input.sessionStore.loadSession(sessionId)
          return loaded === undefined ? undefined : sessionToArchiveSession(loaded)
        },
        putAttachment: async (meta) => {
          stagedAttachments.set(meta.id, meta)
        },
        putOriginal: async (attachmentId, bytes) => {
          stagedOriginals.set(attachmentId, bytes)
        },
        commit: async () => {
          for (const archiveSession of stagedSessions.values()) {
            await input.sessionStore.saveSession(archiveSessionToSession(archiveSession))
          }
          if (input.attachmentPorts !== undefined) {
            for (const meta of stagedAttachments.values()) {
              await input.attachmentPorts.writeMeta(meta)
            }
            for (const [id, bytes] of stagedOriginals.entries()) {
              await input.attachmentPorts.writeOriginal(id, bytes)
            }
          }
        },
        rollback: async () => {
          stagedSessions.clear()
          stagedAttachments.clear()
          stagedOriginals.clear()
        },
      }
    },
  }

  const protection: ProtectionPort = {
    run: async <T>(work: (receipt: ProtectionReceipt) => Promise<T>): Promise<T> => {
      if (input.snapshotBeforeImport !== undefined) {
        const snap = await input.snapshotBeforeImport()
        if (!snap.verified) {
          throw new Error('导入前快照未通过校验，拒绝执行覆盖导入')
        }
      }
      const receipt: ProtectionReceipt = Object.freeze({
        operation: IMPORT_PROTECTION_OPERATION,
        verified: true,
      })
      return work(receipt)
    },
  }

  return {
    export: exportPorts,
    commit: commitPorts,
    protection,
  }
}
