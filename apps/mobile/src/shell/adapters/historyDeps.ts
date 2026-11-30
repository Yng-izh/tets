/**
 * F07 history 的真实端口接线（W15-02 子项 A；P0-05 收口：导入也走 staging → 校验 → 原子激活）。
 *
 * 三块依赖（`FeaturePorts['history']`）：
 *   · `export: ExportPorts` —— 基于 `SessionStorePort` 导出会话（含消息树与附件元数据）并从 `AttachmentPorts` 读原件字节；
 *   · `commit: ImportCommitPorts` —— 导入事务：**暂存区 → 全量哈希校验 → 撤销记录 → 激活 → 回读核对**，
 *     任何一步失败都按撤销记录**真的撤回已落盘的写入**；
 *   · `protection: ProtectionPort` —— 导入前必须经过保护凭据守卫（`operation: 'import-overwrite'`, `verified: true`）。
 *
 * ── P0-05：为什么不能再「边 put 边写主库」 ───────────────────────────────────────────
 *   旧实现里 `beginTransaction()` 只是三个内存 Map：`commit()` 逐条 `saveSession` 直接改主库，
 *   `rollback()` 只 `clear()` 内存 —— 已经写进库的那几条**撤不掉**，中途被杀更是留下半导入
 *   （用户看到「有会话、图片全丢」，而且没有回退点）。现在的口径：
 *     ① put* 只进暂存（内存 + 暂存区文件），主库一个字节都不动；
 *     ② `commit()` 先把全部对象写进暂存区并**逐个回读算摘要**比对（不通过就不激活）；
 *     ③ 激活前把受影响对象的前像写成**撤销记录**并落盘 journal（`staged` → `applying`）；
 *     ④ 激活顺序：原件 → 元数据 → 会话（避免「会话有了、附件没写」被读到）；
 *     ⑤ 激活后逐条回读核对（会话消息数、原件 sha256），通过才把 journal 标 `committed`；
 *     ⑥ 任一步失败 ⇒ 按撤销记录回滚（会话：前像回写 / 本次新建的删掉；附件元数据：前像回写），
 *        journal 标 `rolled-back`，原始错误照常抛出（`commitImport` 会再调一次 `rollback()`，幂等）。
 *
 *   **不假装有事务**：底座没有给「SQLite 单事务提交」的端口（`SessionStorePort` 只有 CRUD），
 *   所以这里给的是 journal + 撤销记录 + 幂等（按 id upsert）。真事务需要底座补端口，
 *   已写进报告，不在本层伪造。
 *
 * ── 断点续作（P0-05 复审：结清必须早于「开放正常写入」）───────────────────────────
 *   旧版本只在 `beginTransaction()` 里结清（= 下一次导入时才收拾上一次的半截事务），
 *   于是从崩溃到「用户再次导入」之间，主库一直带着半导入状态对着用户敞开：这期间任何一次
 *   正常写入（改标题、发消息、上传附件）都在半截数据上继续叠；补偿本身又是逐项写主库，
 *   补偿半路再被杀就又多出一层「部分补偿」。**事后补偿补不了这段时间**。
 *
 *   所以结清动作被提到两个时点，且是同一份实现（`createImportJournalKit().settle()`）：
 *     · **启动闸门**：`settlePendingImport()` 由装配层在交出任何写端口之前调用
 *       （`assembleFullMobileEnvironment` → `built.settlePendingImport()`）；
 *       结清失败就抛错 ⇒ 装配失败 ⇒ 不进正常模式（不静默继续，也不给半截数据装没事）。
 *     · **导入入口**：`beginTransaction()` 进来再结清一次（导入可以在任意时刻发生，
 *       不能只靠启动那一下）。
 *
 *   结清语义（回滚而不是前推：前推需要原始导入计划还在，撤销记录是**确定**可用的那一半）：
 *     · `none` / `committed` / `rolled-back` ⇒ 无事可做（幂等：重复结清是 no-op）；
 *     · `staged` 及其它未激活状态 ⇒ 主库未动，标 `rolled-back`；
 *     · `applying` ⇒ 按撤销记录真的撤回（会话前像回写 / 新建的删掉、附件元数据前像回写），
 *       全部成功才标 `rolled-back` 并删撤销记录；**有任何一项失败就保留 `applying` 并抛错** ——
 *       标了 `rolled-back` 等于对下一次启动说「已经干净了」，那才是真正的静默放行。
 *
 *   重复导入同一批数据不产生重复：会话按 id upsert，撤销记录也是 upsert，
 *   暂存区/journal 路径都带 `scopeKey`（scope 参与路径，账号之间不共用暂存区）。
 */
import type { AttachmentMeta, AttachmentPorts } from '@jingluo/core/assets'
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
} from '@jingluo/core/history'
import type { FilePort } from '@jingluo/contracts/files'
import {
  createFilePortRename,
  type AtomicRenamePort,
} from '@jingluo/infrastructure/backup/private-dir'
import type { SessionStorePort } from '../../../../../src/features/sessions/index.js'
import { getReplyText } from '../../../../../src/services/chat/pure/reply.js'
import type { HashFn } from '../../../../../src/services/chat/protection/types.js'
import type { AssistantMessage, FileAttachment, Message, Session, UserMessage } from '../../../../../src/services/contracts/chat.js'
import type { FeaturePorts } from '../featurePorts.js'
import {
  applyUndoRecord,
  collectBeforeImages,
  createHighRiskTxn,
  createStagingJournal,
  DEFAULT_PROTECT_WINDOW_MS,
  settleAllPending,
  settlePendingJournal,
  summarizeSettlements,
  type BeforeImageQuery,
  type BeforeImageRead,
  type HighRiskTxn,
  type StagingJournalPort,
  type TxnHook,
  type TxnSettlement,
  type UndoRecord,
} from '@jingluo/core/data-protection'

/** 默认暂存区根目录（导入与恢复各占一份 journal，互不覆盖）。 */
export const DEFAULT_IMPORT_STAGING_DIR = 'import-staging'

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
  /**
   * 暂存区载体（P0-05）：导入的 staging / journal / 撤销记录都在它下面。
   * **必填**：没有 durable 暂存区就没法留 journal，「断点续作」与「真回滚」都无从谈起。
   */
  readonly files: FilePort
  /** 当前账号 scope（scope 参与暂存区与 journal 路径，账号之间不共用暂存区）。 */
  readonly scopeId: string | (() => string)
  readonly stagingDir?: string
  readonly now?: () => number
  readonly rename?: AtomicRenamePort
  /** 关键步骤注入点（生产不注入）：单测用它模拟「进程死在第 N 步之后」。 */
  readonly txnHook?: TxnHook
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)

const describe = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200)

/** 失败原因的完整文本（不截断到 200 字；上限只防失控的超长输出）。导入失败的 reason 用它。 */
const describeFull = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 4000)

// 撤销记录的类型只有一份：`@jingluo/core/data-protection` 的 `UndoRecord`（entries 口径，
// 覆盖会话/附件元数据/原件字节/草稿/设置/素材/记忆，并带保护窗口 protectUntil）。
// 本文件早期那份 `{sessions, attachments}` 的局部形状已删除 —— 两套形状正是「导入漏撤原件」的根。

/** 结清结果（启动闸门与导入入口共用同一份口径；装配层据此写启动日志）。 */
export type ImportSettlement = {
  readonly state: 'none' | 'committed' | 'rolled-back'
  readonly note: string
}

/**
 * 结清导入事务所需的依赖：比导入本身少（不要 hash、不要快照守卫、不要 export 端口）。
 * 单列一份是为了让「启动闸门」不必为了结清去造一整套导入依赖。
 */
export type ImportRecoveryInput = {
  readonly sessionStore: Pick<SessionStorePort, 'saveSession' | 'deleteSession'>
  /**
   * `deleteMeta` / `deleteOriginal` 只在**撤销「本次新增的记录」**时才用到：
   * 缺了它们，该撤销项就撤不掉 —— 那时协议保留 `applying`（如实报残留），不假装回滚成功。
   */
  readonly attachmentPorts?: Pick<AttachmentPorts, 'readMeta' | 'writeMeta' | 'readOriginal' | 'writeOriginal'> & {
    readonly deleteMeta?: (attachmentId: string) => Promise<void>
    readonly deleteOriginal?: (attachmentId: string) => Promise<void>
  }
  readonly files: FilePort
  readonly scopeId: string | (() => string)
  readonly stagingDir?: string
  readonly now?: () => number
  readonly rename?: AtomicRenamePort
  /** 摘要端口：只在写入前像 blob（旧原件字节）时需要；纯结清路径不要求接线。 */
  readonly hash?: HashFn
}

/**
 * 导入 journal / 撤销记录的**唯一一份**读写与结清实现（P0-05 复审）。
 *
 * 为什么收敛成一份：结清要从两个时点触发（启动闸门、导入入口）。两处各写一遍的话，
 * 「什么状态算结清干净」「补偿失败要不要标 rolled-back」迟早会漂成两套口径 ——
 * 而这两个口径的分歧正是「半截数据被当成已回滚」的来源。
 */
const notWiredHash = async (): Promise<string> => {
  throw new Error('结清不需要重算摘要：这条 hash 端口未接线（只有写入前像 blob 时才需要）')
}

/**
 * 导入撤销的执行顺序：**写入的严格逆序**。写入是 元数据 → 会话 → 原件，所以撤销是
 * 原件 → 会话（连同消息与 `message_attachments` 引用）→ 元数据。
 *
 * 为什么不能只靠记录里的入账顺序：`applyUndoRecord` 对 `record.entries` 取逆序执行，而旧版本
 * 把前像按 会话 → 元数据 → 原件 入账，逆序执行就成了 原件 → 元数据 → 会话：元数据先于会话被处理，
 * 引用方（本次导入写进去的消息）还在，`deleteMeta` 的引用保护（用户主动删除时是对的）把撤销拒了，
 * 回滚永远不干净。已经落盘在用户手机上的旧 journal 也是那个入账顺序，所以这里按**类型**重排，
 * 对新旧记录一视同仁；`deleteMeta` 的引用保护一个字不放宽。
 *
 * 同类型内保持记录原有相对顺序（`applyUndoRecord` 再整体逆序，所以这里先给它「执行顺序的逆序」）。
 */
const UNDO_RANK: Readonly<Record<string, number>> = {
  // 数字越小越先执行
  'attachment-original': 0,
  session: 1,
  'attachment-meta': 2,
}

const inUndoOrder = (record: UndoRecord): UndoRecord => {
  const rankOf = (kind: string): number => UNDO_RANK[kind] ?? 3
  const execution = record.entries
    .map((entry, index) => ({ entry, index }))
    // 同类型内：后入账的先执行（与 applyUndoRecord 的整体逆序一致）
    .sort((a, b) => rankOf(a.entry.kind) - rankOf(b.entry.kind) || b.index - a.index)
    .map((item) => item.entry)
  return { ...record, entries: execution.reverse() }
}

const createImportJournalKit = (input: ImportRecoveryInput) => {
  const now = input.now ?? Date.now
  const scopeOf = typeof input.scopeId === 'function' ? input.scopeId : () => input.scopeId as string
  const rename = input.rename ?? createFilePortRename(input.files)
  const stagingRoot = input.stagingDir ?? DEFAULT_IMPORT_STAGING_DIR
  const hash = input.hash ?? notWiredHash

  /**
   * journal 路径**每次调用都按当前 scope 重新解析**（不缓存死一个账号的目录）：
   * 账号在装配之后才登录/切换时，缓存住旧 scope 会让「写 journal」与「结清 journal」
   * 落在两个不同目录上 —— 那等于没有 journal。同一个 scope 内复用同一个端口。
   */
  let cached: { readonly key: string; readonly journal: StagingJournalPort } | null = null
  const journalOf = (): StagingJournalPort => {
    const scope = scopeOf()
    if (cached !== null && cached.key === scope) {
      return cached.journal
    }
    const created = createStagingJournal({
      files: input.files,
      rename,
      root: stagingRoot,
      scopeId: scope,
      name: 'import',
    })
    cached = { key: scope, journal: created }
    return created
  }
  const journal: StagingJournalPort = {
    read: () => journalOf().read(),
    write: (record) => journalOf().write(record),
    clear: () => journalOf().clear(),
    pathOf: (name) => journalOf().pathOf(name),
    get root(): string {
      return journalOf().root
    },
  }

  /**
   * 导入的撤销执行器：会话（前像回写 / 新增删除）、附件元数据（前像回写 / 新增删除）、
   * 附件原件（旧字节回写 / 新增删除）。每一项失败都**如实返回**（协议据此保留 applying），
   * 不吞、不跳过。
   */
  const applyUndoEntries = async (record: UndoRecord): Promise<readonly string[]> =>
    applyUndoRecord(inUndoOrder(record), async (entry) => {
      switch (entry.kind) {
        case 'session': {
          if (entry.existed && entry.before !== null) {
            await input.sessionStore.saveSession(entry.before as Session)
            return
          }
          await input.sessionStore.deleteSession(entry.id)
          return
        }
        case 'attachment-meta': {
          if (entry.existed && entry.before !== null) {
            if (input.attachmentPorts === undefined) {
              throw new Error('附件端口未接线，前像写不回去')
            }
            await input.attachmentPorts.writeMeta(entry.before as AttachmentMeta)
            return
          }
          const deleteMeta = input.attachmentPorts?.deleteMeta
          if (deleteMeta === undefined) {
            throw new Error('本次新增的附件元数据无法删除（附件端口缺 deleteMeta）')
          }
          await deleteMeta(entry.id)
          return
        }
        case 'attachment-original': {
          if (input.attachmentPorts === undefined) {
            throw new Error('附件端口未接线，原件撤不回去')
          }
          if (entry.existed) {
            if (entry.blobPath === undefined) {
              throw new Error('前像里没有旧原件字节（blobPath 缺失）')
            }
            const bytes = await input.files.readBytes(entry.blobPath)
            await input.attachmentPorts.writeOriginal(entry.id, bytes)
            return
          }
          const deleteOriginal = input.attachmentPorts.deleteOriginal
          if (deleteOriginal === undefined) {
            throw new Error('本次新增的原件无法删除（附件端口缺 deleteOriginal）')
          }
          await deleteOriginal(entry.id)
          return
        }
        case 'draft':
        case 'settings':
        case 'app-asset':
        case 'session-memory':
        case 'record': {
          throw new Error(`导入事务不该出现 ${entry.kind} 类撤销项（导入只写会话与附件）`)
        }
      }
    })

  /**
   * 结清（幂等）：实现只有一处 —— core 的 `settlePendingJournal`（恢复/导入/迁移/批删共用）。
   * 语义见文件头「断点续作」：`applying` 撤不干净就保留 applying 并抛错，绝不标 `rolled-back`。
   */
  const settle = async (): Promise<TxnSettlement> =>
    settlePendingJournal({
      journal: journalOf(),
      files: input.files,
      hash,
      now,
      applyUndo: applyUndoEntries,
    })

  return { journal, applyUndoEntries, settle }
}

/**
 * 启动闸门（**统一**版）：结清**所有**高风险事务 —— 导入 + 恢复 + 迁移 + 批删。
 *
 * 缺陷（复审第 4 条）：旧版只 `settlePendingImport()`，恢复事务停在 `applying` 时启动照样放行。
 * 现在恢复侧在装配 `createMobileDataProtectionDeps` 时把自己的结清器登记进
 * core 的 settlement 表（见 `registerSettlementParticipant`），这里用同一个
 * `settleAllPending()` 一起跑 —— 两套语义不可能再分叉。
 *
 * 语义仍是失败关闭：任何一个结清器不清就抛错，装配层据此拒绝进入正常模式。
 */
export const settlePending = async (input: ImportRecoveryInput): Promise<TxnSettlement> => {
  const importSettlement = await createImportJournalKit(input).settle()
  const others = await settleAllPending()
  return summarizeSettlements([importSettlement, ...others])
}

/** 历史名字（装配层按它调用）：语义已升级为「结清所有高风险事务」。 */
export const settlePendingImport = settlePending

export const createMobileHistoryDeps = (input: MobileHistoryDepsInput): FeaturePorts['history'] => {
  const now = input.now ?? Date.now
  const scopeOf = typeof input.scopeId === 'function' ? input.scopeId : () => input.scopeId as string
  let txCounter = 0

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

  /**
   * 导入 journal / 撤销记录的读写与结清**只有一份实现**（`createImportJournalKit`）：
   * 启动闸门（`settlePendingImport`）与导入入口（`beginTransaction`）用的是同一份语义，
   * 不允许「启动时按一套判、导入时按另一套判」。
   */
  const kit = createImportJournalKit(input)
  const { applyUndoEntries } = kit

  const beginTransaction = async (): Promise<ImportTransaction> => {
    const journal = kit.journal
    // 导入入口也结清一次：启动闸门只管「开机那一下」，导入可以在任意时刻发生。
    await kit.settle()

    const txId = `i-${now()}-${(txCounter += 1)}`
    const stagedSessions = new Map<string, ArchiveSession>()
    const stagedAttachments = new Map<string, AttachmentMeta>()
    const stagedOriginals = new Map<string, Uint8Array>()

    let state: 'open' | 'committed' | 'rolled-back' = 'open'
    /** 事务本体（协议句柄）：只有 commit() 真正开始写主库时才建。 */
    let txn: HighRiskTxn | null = null
    /**
     * 第一次 rollback 的残留。`commit()` 的失败路径会先回滚一次，`commitImport` 随后再调一次
     * `rollback()`（幂等）：若第二次直接 return，它就看不到残留，把 `rollback: 'failed'`
     * 报成 `'ok'`（设备上 journal 停在 applying，错误却说回滚正常）。所以残留要**记住并重抛**。
     */
    let rollbackResidue: Error | null = null

    const rollback = async (): Promise<void> => {
      if (state === 'rolled-back') {
        if (rollbackResidue !== null) {
          throw rollbackResidue
        }
        return
      }
      if (state === 'committed') {
        // 已提交的事务不在这里撤销：上游不会这么调；真撤销要另开一次导入。
        throw new Error('导入事务已提交，不能用 rollback() 撤销（请重新导入覆盖）')
      }
      if (txn === null) {
        // 还没激活（暂存都没开始）：主库一个字节都没动。
        state = 'rolled-back'
        return
      }
      const outcome = await txn.rollback('导入失败')
      state = 'rolled-back'
      if (!outcome.ok) {
        // 回滚有残留 ⇒ 保留 applying + 撤销记录（协议已写好 journal），如实抛错。
        rollbackResidue = new Error(
          `导入回滚有残留 ${outcome.problems.length} 项（journal 保留 applying，下次启动继续结清）：${outcome.problems.join('; ')}`,
        )
        throw rollbackResidue
      }
    }

    const commit = async (): Promise<void> => {
      if (state !== 'open') {
        throw new Error(`导入事务状态是 ${state}，不能重复提交`)
      }
      const created = createHighRiskTxn({
        operation: 'import',
        scopeId: scopeOf(),
        txId,
        targetId: txId,
        journal,
        files: input.files,
        hash: input.hash,
        now,
        applyUndo: applyUndoEntries,
        ...(input.txnHook === undefined ? {} : { hook: input.txnHook }),
      })
      txn = created

      try {
        // ① 暂存：全部对象写进暂存区（主库未动）
        const staged = await created.stageObjects([
          ...[...stagedSessions.entries()].map(([id, session]) => ({
            id: `session:${id}`,
            bytes: encode(JSON.stringify(session)),
          })),
          ...[...stagedAttachments.entries()].map(([id, meta]) => ({
            id: `attachment-meta:${id}`,
            bytes: encode(JSON.stringify(meta)),
          })),
          ...[...stagedOriginals.entries()].map(([id, bytes]) => ({ id: `attachment-original:${id}`, bytes })),
        ])

        // ② journal `staged`
        await created.markStaged({
          objectCount: staged.length,
          planDigest: (
            await input.hash(encode(JSON.stringify(staged.map((item) => `${item.id}:${item.sha256}`))))
          ).toLowerCase(),
        })

        // ③ 校验：逐对象回读、比 sha256 与字节数（不通过就不激活）
        await created.verifyStaged(staged)

        // ④ 前像：读失败即**终止**（不把异常当成「记录不存在」）
        // 入账顺序 = 写入顺序（元数据 → 会话 → 原件），撤销取其严格逆序（见 `inUndoOrder`）。
        const queries: BeforeImageQuery[] = [
          ...[...stagedAttachments.keys()].map((id): BeforeImageQuery => ({ kind: 'attachment-meta', id })),
          ...[...stagedSessions.keys()].map((id): BeforeImageQuery => ({ kind: 'session', id })),
          ...[...stagedOriginals.keys()].map((id): BeforeImageQuery => ({ kind: 'attachment-original', id })),
        ]
        const entries = await collectBeforeImages({
          queries,
          undo: created.undo,
          read: async (query): Promise<BeforeImageRead> => {
            if (query.kind === 'session') {
              const session = await input.sessionStore.loadSession(query.id)
              return session === undefined ? { existed: false } : { existed: true, before: session }
            }
            if (query.kind === 'attachment-meta') {
              const meta = await input.attachmentPorts?.readMeta(query.id)
              return meta === undefined ? { existed: false } : { existed: true, before: meta }
            }
            if (query.kind === 'attachment-original') {
              const bytes = await input.attachmentPorts?.readOriginal(query.id)
              return bytes === undefined ? { existed: false } : { existed: true, before: null, blob: bytes }
            }
            throw new Error(`导入事务不采这类前像：${query.kind}`)
          },
        })
        await created.point('before-images')

        // ⑤ 撤销记录 + journal `applying`（必须在写主库之前都落盘）
        await created.markApplying({
          schema: 1,
          operation: 'import',
          txId,
          scopeId: scopeOf(),
          createdAt: now(),
          protectUntil: now() + DEFAULT_PROTECT_WINDOW_MS,
          entries,
        })

        // ⑥ 结构化记录：**元数据 → 会话**
        //
        // 顺序是硬约束，不是风格问题：`writeOriginal` 要从 `attachment_meta` 里读 `mime_type`
        // 和 payload 里登记的 `sha256`（摘要不符就拒绝登记），元数据行不在就当场抛
        // `writeOriginal：attachment_meta 里没有 …`。所以**必须先写元数据、再写原件**；
        // 反过来时「含原件的导入」一律失败（数据回滚不丢，但导入做不成）。
        // 会话排在元数据之后：消息里的附件引用（`message_attachments`）指向这些元数据行。
        for (const meta of stagedAttachments.values()) {
          if (input.attachmentPorts === undefined) {
            throw new Error(`附件元数据 ${meta.id} 无法写入：attachmentPorts 未接线`)
          }
          await input.attachmentPorts.writeMeta(meta)
        }
        for (const archiveSession of stagedSessions.values()) {
          await input.sessionStore.saveSession(archiveSessionToSession(archiveSession))
        }
        await created.point('apply-structured')

        // ⑦ CAS 原件发布并校验哈希（旧原件不动：保护窗口内不回收）
        //
        // 排在元数据之后：落字节前要读回元数据登记的摘要做核对（见 ⑥ 的依赖方向）。
        for (const [id, bytes] of stagedOriginals.entries()) {
          if (input.attachmentPorts === undefined) {
            throw new Error(`附件原件 ${id} 无法写入：attachmentPorts 未接线`)
          }
          await input.attachmentPorts.writeOriginal(id, bytes)
          const back = await input.attachmentPorts.readOriginal(id)
          if (!(back instanceof Uint8Array)) {
            throw new Error(`原件 ${id} 写完读不回来`)
          }
          if ((await input.hash(back)).toLowerCase() !== (await input.hash(bytes)).toLowerCase()) {
            throw new Error(`原件 ${id} 回读 sha256 不符`)
          }
        }
        await created.point('publish-originals')

        // ⑧ 回读核对：写进去的必须读得回来
        const verifyProblems: string[] = []
        for (const [id, archiveSession] of stagedSessions.entries()) {
          try {
            const back = await input.sessionStore.loadSession(id)
            if (back === undefined) {
              verifyProblems.push(`session:${id}: 写完读不回来`)
            } else if (back.messages.length !== archiveSession.messages.length) {
              verifyProblems.push(`session:${id}: 消息数 ${back.messages.length} ≠ ${archiveSession.messages.length}`)
            }
          } catch (error) {
            verifyProblems.push(`session:${id}: 回读失败（${describe(error)}）`)
          }
        }
        for (const [id, bytes] of stagedOriginals.entries()) {
          try {
            const back = await input.attachmentPorts?.readOriginal(id)
            if (!(back instanceof Uint8Array)) {
              verifyProblems.push(`attachment:${id}: 原件写完读不回来`)
            } else if ((await input.hash(back)).toLowerCase() !== (await input.hash(bytes)).toLowerCase()) {
              verifyProblems.push(`attachment:${id}: 回读 sha256 不符`)
            }
          } catch (error) {
            verifyProblems.push(`attachment:${id}: 回读失败（${describe(error)}）`)
          }
        }
        if (verifyProblems.length > 0) {
          throw new Error(`导入后回读核对失败：${verifyProblems.join('; ')}`)
        }
        await created.point('verify-readback')

        // ⑨ 提交标记
        await created.markCommitted(`已提交：会话 ${stagedSessions.size}、附件 ${stagedAttachments.size}`)
        state = 'committed'
      } catch (error) {
        // 失败一律回滚（raw error 照常抛出，commitImport 会再调一次 rollback，幂等）
        let rollbackError: unknown
        try {
          await rollback()
        } catch (thrown) {
          rollbackError = thrown
        }
        const suffix = rollbackError === undefined ? '' : `（回滚有残留：${describeFull(rollbackError)}）`
        throw new Error(`${describeFull(error)}${suffix}`)
      }
    }

    return {
      putSession: async (session) => {
        if (state !== 'open') {
          throw new Error(`导入事务状态是 ${state}，不能再 putSession`)
        }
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
        if (state !== 'open') {
          throw new Error(`导入事务状态是 ${state}，不能再 putAttachment`)
        }
        stagedAttachments.set(meta.id, meta)
      },
      putOriginal: async (attachmentId, bytes) => {
        if (state !== 'open') {
          throw new Error(`导入事务状态是 ${state}，不能再 putOriginal`)
        }
        stagedOriginals.set(attachmentId, bytes)
      },
      commit,
      rollback,
    }
  }

  const commitPorts: ImportCommitPorts = {
    hash: input.hash,
    beginTransaction,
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
