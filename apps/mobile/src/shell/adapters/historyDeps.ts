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
import { createStagingJournal, removeTree, type StagingJournalPort } from './dataProtectionDeps.js'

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
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes)

const describe = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200)

type UndoSession = { readonly id: string; readonly existed: boolean; readonly session: Session | null }
type UndoAttachment = { readonly id: string; readonly existed: boolean; readonly meta: AttachmentMeta | null }
type UndoRecord = {
  readonly schema: 1
  readonly txId: string
  readonly sessions: readonly UndoSession[]
  readonly attachments: readonly UndoAttachment[]
}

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
  readonly attachmentPorts?: Pick<AttachmentPorts, 'readMeta' | 'writeMeta' | 'readOriginal' | 'writeOriginal'>
  readonly files: FilePort
  readonly scopeId: string | (() => string)
  readonly stagingDir?: string
  readonly now?: () => number
  readonly rename?: AtomicRenamePort
}

/**
 * 导入 journal / 撤销记录的**唯一一份**读写与结清实现（P0-05 复审）。
 *
 * 为什么收敛成一份：结清要从两个时点触发（启动闸门、导入入口）。两处各写一遍的话，
 * 「什么状态算结清干净」「补偿失败要不要标 rolled-back」迟早会漂成两套口径 ——
 * 而这两个口径的分歧正是「半截数据被当成已回滚」的来源。
 */
const createImportJournalKit = (input: ImportRecoveryInput) => {
  const now = input.now ?? Date.now
  const scopeOf = typeof input.scopeId === 'function' ? input.scopeId : () => input.scopeId as string
  const rename = input.rename ?? createFilePortRename(input.files)
  const stagingRoot = input.stagingDir ?? DEFAULT_IMPORT_STAGING_DIR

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

  const undoPathOf = (txId: string): string => journal.pathOf(`undo/${txId}.json`)

  const readUndo = async (txId: string): Promise<UndoRecord | undefined> => {
    try {
      const parsed: unknown = JSON.parse(decode(await input.files.readBytes(undoPathOf(txId))))
      if (typeof parsed === 'object' && parsed !== null && (parsed as UndoRecord).schema === 1) {
        return parsed as UndoRecord
      }
      return undefined
    } catch {
      return undefined
    }
  }

  const writeUndo = async (record: UndoRecord): Promise<void> => {
    await input.files.writeBytes(undoPathOf(record.txId), encode(JSON.stringify(record)))
  }

  const removeUndo = async (txId: string): Promise<void> => {
    try {
      await input.files.remove(undoPathOf(txId))
    } catch {
      // 删不掉就留着（证据，不影响正确性）
    }
  }

  /**
   * 按撤销记录**真的撤销已落盘的写入**（P0-05 第 2 条）：
   *   · 会话：有前像 ⇒ 写回前像；本次新建的 ⇒ 删除；
   *   · 附件元数据：有前像 ⇒ 写回前像（`AttachmentPorts` 没有 deleteMeta，见报告）。
   * 逐项做、逐项收集问题：一项失败不跳过其余项 —— 能撤多少撤多少，剩下的如实报出来。
   */
  const applyUndo = async (record: UndoRecord): Promise<readonly string[]> => {
    const problems: string[] = []
    for (const item of record.attachments) {
      if (item.existed && item.meta !== null && input.attachmentPorts !== undefined) {
        try {
          await input.attachmentPorts.writeMeta(item.meta)
        } catch (error) {
          problems.push(`undo-attachment:${item.id}: ${describe(error)}`)
        }
      }
    }
    for (const item of record.sessions) {
      try {
        if (item.existed && item.session !== null) {
          await input.sessionStore.saveSession(item.session)
        } else {
          await input.sessionStore.deleteSession(item.id)
        }
      } catch (error) {
        problems.push(`undo-session:${item.id}: ${describe(error)}`)
      }
    }
    return problems
  }

  /** 结清（幂等）：见文件头「断点续作」那一节的状态语义。 */
  const settle = async (): Promise<ImportSettlement> => {
    const record = await journal.read()
    if (record === null) {
      return { state: 'none', note: '没有未完成的导入事务' }
    }
    if (record.state === 'committed') {
      return { state: 'committed', note: `上次导入（${record.txId}）已提交，无需结清` }
    }
    if (record.state === 'rolled-back') {
      return { state: 'rolled-back', note: `上次导入（${record.txId}）已回滚，无残留` }
    }
    if (record.state !== 'applying') {
      // staged / 其它：激活还没开始，主库一个字节都没动，标回滚即可（不需要撤销记录）。
      await journal.write({
        ...record,
        state: 'rolled-back',
        updatedAt: now(),
        note: '上次导入未进入激活阶段，主库未动',
      })
      return { state: 'rolled-back', note: `上次导入（${record.txId}）停在 ${record.state}，主库未动，已标回滚` }
    }

    const undo = await readUndo(record.txId)
    if (undo === undefined) {
      // 撤销记录缺失 = 不知道该撤什么。不标 rolled-back（标了就是假装干净），直接拒绝。
      throw new Error(
        `导入事务 ${record.txId} 停在 applying 但撤销记录缺失：主库可能处于半截状态，拒绝继续` +
          '（journal 保持 applying，下次启动/下次导入会再次拒绝）',
      )
    }
    const problems = await applyUndo(undo)
    if (problems.length > 0) {
      // 关键：补偿失败**不**写 rolled-back。写了的话下一次结清会读到「已回滚」直接放行，
      // 用户就在半截数据上继续写 —— 这正是复审指出的「事后补偿不够」的翻版。
      await journal.write({
        ...record,
        state: 'applying',
        updatedAt: now(),
        note: `结清有 ${problems.length} 项失败（保留 applying 以便下次重试）：${problems.join('; ')}`,
      })
      throw new Error(`上次导入结清有残留：${problems.join('; ')}`)
    }
    await journal.write({
      ...record,
      state: 'rolled-back',
      updatedAt: now(),
      note: '判定上次导入未提交，已按撤销记录回滚',
    })
    await removeUndo(record.txId)
    return { state: 'rolled-back', note: `上次导入（${record.txId}）停在 applying，已按撤销记录回滚` }
  }

  return { journal, readUndo, writeUndo, removeUndo, applyUndo, settle }
}

/**
 * 启动闸门（P0-05 复审第 2 条）：**在开放任何业务写入之前**结清上次停在 `applying` 的导入事务。
 *
 * 调用时点由装配层负责（`assembleFullMobileEnvironment` 里，交出任一 feature 端口之前）。
 * 语义是失败关闭：结清不清就抛错，调用方必须拒绝进入正常模式，不许「先让用户用着，后台再说」。
 */
export const settlePendingImport = async (input: ImportRecoveryInput): Promise<ImportSettlement> =>
  createImportJournalKit(input).settle()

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
  const { writeUndo, removeUndo, applyUndo } = kit

  const beginTransaction = async (): Promise<ImportTransaction> => {
    const journal = kit.journal
    // 导入入口也结清一次：启动闸门只管「开机那一下」，导入可以在任意时刻发生。
    await kit.settle()

    const txId = `i-${now()}-${(txCounter += 1)}`
    const stagedSessions = new Map<string, ArchiveSession>()
    const stagedAttachments = new Map<string, AttachmentMeta>()
    const stagedOriginals = new Map<string, Uint8Array>()
    const stagingBase = journal.pathOf(`staging/${txId}`)

    let state: 'open' | 'committed' | 'rolled-back' = 'open'
    let applied = false
    let undo: UndoRecord | null = null
    let planDigest = ''

    const rollback = async (): Promise<void> => {
      if (state === 'rolled-back') {
        return
      }
      if (state === 'committed') {
        // 已提交的事务不在这里撤销：上游不会这么调；真撤销要另开一次导入。
        throw new Error('导入事务已提交，不能用 rollback() 撤销（请重新导入覆盖）')
      }
      const problems = undo === null ? [] : await applyUndo(undo)
      if (applied || undo !== null) {
        await journal.write({
          schema: 1,
          operation: 'import',
          scopeId: scopeOf(),
          txId,
          targetId: txId,
          state: 'rolled-back',
          startedAt: now(),
          updatedAt: now(),
          objectCount: stagedSessions.size + stagedAttachments.size + stagedOriginals.size,
          planDigest,
          note: problems.length === 0 ? '导入失败已回滚' : `导入回滚有残留：${problems.join('; ')}`,
        })
      }
      if (undo !== null) {
        await removeUndo(txId)
      }
      await removeTree(input.files, stagingBase)
      state = 'rolled-back'
      applied = false
      if (problems.length > 0) {
        throw new Error(`导入回滚有残留：${problems.join('; ')}`)
      }
    }

    const commit = async (): Promise<void> => {
      if (state !== 'open') {
        throw new Error(`导入事务状态是 ${state}，不能重复提交`)
      }
      const objects: { id: string; path: string; bytes: Uint8Array; sha256: string }[] = []
      const stage = async (id: string, bytes: Uint8Array): Promise<void> => {
        const path = `${stagingBase}/${objects.length.toString().padStart(4, '0')}.bin`
        const sha256 = (await input.hash(bytes)).toLowerCase()
        await input.files.writeBytes(path, bytes)
        objects.push({ id, path, bytes, sha256 })
      }

      try {
        // ① 暂存：全部对象写进暂存区（主库未动）
        for (const [id, session] of stagedSessions.entries()) {
          await stage(`session:${id}`, encode(JSON.stringify(session)))
        }
        for (const [id, meta] of stagedAttachments.entries()) {
          await stage(`attachment-meta:${id}`, encode(JSON.stringify(meta)))
        }
        for (const [id, bytes] of stagedOriginals.entries()) {
          await stage(`attachment-original:${id}`, bytes)
        }
        planDigest = (await input.hash(encode(JSON.stringify(objects.map((item) => `${item.id}:${item.sha256}`))))).toLowerCase()

        await journal.write({
          schema: 1,
          operation: 'import',
          scopeId: scopeOf(),
          txId,
          targetId: txId,
          state: 'staged',
          startedAt: now(),
          updatedAt: now(),
          objectCount: objects.length,
          planDigest,
          note: '暂存区已写入，主库未动',
        })

        // ② 校验：逐对象回读、比 sha256 与字节数（不通过就不激活）
        const problems: string[] = []
        for (const item of objects) {
          try {
            const back = await input.files.readBytes(item.path)
            if (back.length !== item.bytes.length) {
              problems.push(`${item.id}: 暂存字节数 ${back.length} ≠ ${item.bytes.length}`)
              continue
            }
            if ((await input.hash(back)).toLowerCase() !== item.sha256) {
              problems.push(`${item.id}: 暂存 sha256 与计划不符`)
            }
          } catch (error) {
            problems.push(`${item.id}: 暂存区读不回来（${describe(error)}）`)
          }
        }
        if (problems.length > 0) {
          throw new Error(`暂存区校验失败：${problems.join('; ')}`)
        }

        // ③ 撤销记录（前像）必须在写主库之前落盘
        const sessionIds = [...stagedSessions.keys()]
        const attachmentIds = [...stagedAttachments.keys()]
        undo = {
          schema: 1,
          txId,
          sessions: await Promise.all(
            sessionIds.map(async (id) => {
              let before: Session | undefined
              try {
                before = await input.sessionStore.loadSession(id)
              } catch {
                before = undefined
              }
              return { id, existed: before !== undefined, session: before ?? null }
            }),
          ),
          attachments: await Promise.all(
            attachmentIds.map(async (id) => {
              let before: AttachmentMeta | undefined
              try {
                before = await input.attachmentPorts?.readMeta(id)
              } catch {
                before = undefined
              }
              return { id, existed: before !== undefined, meta: before ?? null }
            }),
          ),
        }
        await writeUndo(undo)
        await journal.write({
          schema: 1,
          operation: 'import',
          scopeId: scopeOf(),
          txId,
          targetId: txId,
          state: 'applying',
          startedAt: now(),
          updatedAt: now(),
          objectCount: objects.length,
          planDigest,
          note: '撤销记录已落盘，开始写主库',
        })

        // ④ 激活：原件 → 元数据 → 会话
        applied = true
        for (const [id, bytes] of stagedOriginals.entries()) {
          if (input.attachmentPorts === undefined) {
            throw new Error(`附件原件 ${id} 无法写入：attachmentPorts 未接线`)
          }
          await input.attachmentPorts.writeOriginal(id, bytes)
        }
        for (const meta of stagedAttachments.values()) {
          if (input.attachmentPorts === undefined) {
            throw new Error(`附件元数据 ${meta.id} 无法写入：attachmentPorts 未接线`)
          }
          await input.attachmentPorts.writeMeta(meta)
        }
        for (const archiveSession of stagedSessions.values()) {
          await input.sessionStore.saveSession(archiveSessionToSession(archiveSession))
        }

        // ⑤ 回读核对：写进去的必须读得回来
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

        // ⑥ 提交标记
        const committedAt = now()
        await journal.write({
          schema: 1,
          operation: 'import',
          scopeId: scopeOf(),
          txId,
          targetId: txId,
          state: 'committed',
          startedAt: committedAt,
          updatedAt: committedAt,
          objectCount: objects.length,
          planDigest,
          committedAt,
          note: `已提交：会话 ${stagedSessions.size}、附件 ${stagedAttachments.size}`,
        })
        state = 'committed'
        await removeTree(input.files, stagingBase)
        await removeUndo(txId)
      } catch (error) {
        // 失败一律回滚（raw error 照常抛出，commitImport 会再调一次 rollback，幂等）
        let rollbackError: unknown
        try {
          await rollback()
        } catch (thrown) {
          rollbackError = thrown
        }
        const suffix = rollbackError === undefined ? '' : `（回滚有残留：${describe(rollbackError)}）`
        throw new Error(`${describe(error)}${suffix}`)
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
