// mod-deps: features/attachments
/**
 * F09 history：归档格式、导入计划、原子提交与导出（DTO + 端口）。
 *
 * 这一层的边界（09-backup-design / C05 / C06 / E10）：
 *   - **归档文档**是本层自己的往返单位：会话树（`parentId` 表达分支）、附件元数据、原件条目；
 *   - 未知**关键**格式（格式版本更高 / 声明了本版不认识的能力）→ 拒绝恢复，原件一个字节不动；
 *   - 未知**非关键**字段（对象上多出来的键）→ 收进 `extras`，导出时原样写回（无损）；
 *   - 缺原件是合法状态，必须可见（`ArchiveWarning` + 导入后 `resolve` 降级），不得伪造字节。
 *
 * IO 全部走端口：会话/原件/事务由装配方提供，本层只做「决定与校验」。
 */

import type { HashFn } from '../../services/chat/protection/types.js'
import type { AttachmentMeta } from '../attachments/index.js'

/** JSON 对象：未知字段的搬运容器（不含函数、不含二进制）。 */
export type JsonObject = Record<string, unknown>

/** 归档里的一条附件记录。 */
export type ArchiveAttachment = {
  /** 与原件内容摘要绑定：`att:<sha256>` */
  id: string
  name: string
  mimeType: string
  size: number
  /** 归档记录的摘要；旧归档可能没有（缺省 = 未记录，导入后按实际字节补） */
  sha256: string | null
  /** 原件条目路径；缺省 = 归档本来就没带原件（缺原件是合法状态） */
  originalPath?: string
  /** 未知非关键字段（C06）：整份搬运，导出时写回同一层级 */
  extras?: JsonObject
}

export type ArchiveMessage = {
  id: string
  role: 'user' | 'assistant'
  /** 分支靠父指针表达；null = 该会话的根 */
  parentId: string | null
  content: string
  createdAt: number
  attachments: readonly ArchiveAttachment[]
  extras?: JsonObject
}

export type ArchiveSession = {
  id: string
  title: string | null
  /** 当前停留的消息（决定哪条分支是「当前分支」） */
  rootMessageId: string | null
  createdAt: number
  updatedAt: number
  messages: readonly ArchiveMessage[]
  extras?: JsonObject
}

export type ArchiveManifest = {
  formatVersion: number
  /** 归档作者声明「不理解这些能力就不要导入」 */
  requiredFeatures: readonly string[]
}

export type ArchiveDocument = ArchiveManifest & {
  sessions: readonly ArchiveSession[]
  extras?: JsonObject
}

/** 归档里的一个条目（路径 + 原始字节）；顺序即写出顺序。 */
export type ArchiveEntry = {
  path: string
  bytes: Uint8Array
}

export type ArchiveStats = {
  entryCount: number
  totalBytes: number
  sessions: number
  messages: number
  attachments: number
  originals: number
  /** 引用了原件但归档里没有条目（缺原件，合法但必须可见） */
  missingOriginals: number
}

/** 显式降级提示：界面必须能看到，不允许被折叠成「导入成功」。 */
export type ArchiveWarning =
  | { code: 'original-missing'; attachmentId: string; name: string }
  | { code: 'original-unverified'; attachmentId: string; name: string }

export type ArchiveLimits = {
  maxEntries: number
  maxEntryBytes: number
  maxTotalBytes: number
  maxSessions: number
  maxMessagesPerSession: number
  /** 条目路径字节上限：解压后要落成文件路径，过长路径在 Android/ext4 上无法落盘 */
  maxPathBytes: number
}

/** 与现有导入上限同口径（200MB 包 / 单条目更小），只防「压缩炸弹 / 异常构造」。 */
export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxEntries: 4096,
  maxEntryBytes: 128 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  maxSessions: 2000,
  maxMessagesPerSession: 20_000,
  maxPathBytes: 512,
}

/** 目标库里已有的东西（判断冲突用；只读，计划阶段不允许写）。 */
export type ExistingTarget = {
  sessionIds: readonly string[]
  attachments: readonly { id: string; sha256: string | null }[]
}

export type ImportStrategy = 'replace' | 'merge' | 'skip'

export type ImportSessionAction = 'insert' | 'replace' | 'merge' | 'skip'
export type ImportAttachmentAction = 'write' | 'keep' | 'missing'

export type ImportPlan = {
  strategy: ImportStrategy
  sessions: readonly { id: string; action: ImportSessionAction }[]
  attachments: readonly {
    id: string
    action: ImportAttachmentAction
    /** 期望写入的摘要（write 时用于提交前核对；归档未记录时为 null） */
    sha256: string | null
  }[]
  /** 计划层面的可见提示（缺原件等） */
  warnings: readonly ArchiveWarning[]
  stats: ArchiveStats
}

/**
 * 导入事务端口：**一个事务**内落会话、附件元数据与原件，失败整体回滚。
 * 为什么强制事务：半导入（会话写进去了、原件没写）比导入失败更糟 —— 用户看到的是
 * 「有会话、图片全丢」，而且没有回滚点可退。
 */
export type ImportTransaction = {
  putSession: (session: ArchiveSession, action: ImportSessionAction) => Promise<void>
  /** merge 需要先读本地那一条（只读同一事务内的一致视图） */
  readSession: (sessionId: string) => Promise<ArchiveSession | undefined>
  putAttachment: (meta: AttachmentMeta) => Promise<void>
  putOriginal: (attachmentId: string, bytes: Uint8Array) => Promise<void>
  commit: () => Promise<void>
  rollback: () => Promise<void>
}

export type ImportCommitPorts = {
  beginTransaction: () => Promise<ImportTransaction>
  hash: HashFn
}

export type ImportCommitResult = {
  written: readonly string[]
  replaced: readonly string[]
  merged: readonly string[]
  skipped: readonly string[]
  writtenAttachments: readonly string[]
  missingOriginals: readonly string[]
  warnings: readonly ArchiveWarning[]
}

/**
 * 保护端口：唯一的授权来源是 `services/chat/protection/guard.ts` 的快照守卫
 * （破坏性操作前必须有可验证快照）。没有它就不许写 —— 见 commitImport 的运行时校验。
 */
export type ProtectionReceipt = {
  operation: 'import-overwrite'
  /** 只有真跑过「捕获 → 对账 → 提交快照」的守卫才会给出 true */
  verified: true
}

export type ProtectionPort = {
  run: <T>(run: (receipt: ProtectionReceipt) => Promise<T>) => Promise<T>
}

export type ExportPorts = {
  /** 读会话（含消息树与附件元数据）；不传 ids = 全量 */
  readSessions: (sessionIds?: readonly string[]) => Promise<readonly ArchiveSession[]>
  /** 读原件字节；缺失返回 undefined（缺原件是合法状态） */
  readOriginal: (attachmentId: string) => Promise<Uint8Array | undefined>
  hash: HashFn
}

export type ExportResult = {
  entries: readonly ArchiveEntry[]
  warnings: readonly ArchiveWarning[]
  stats: ArchiveStats
}
