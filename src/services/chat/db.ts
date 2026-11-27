import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction, type StoreNames } from 'idb'
import { createId } from '../../utils/id.js'
import {
  planMerge,
  type MergePlan,
  type MergePolicy,
  type SessionRef,
} from './history/mergeSessions.js'
import { utf8, webCryptoSha256 } from './protection/canonical.js'
import {
  bootContinuation,
  decideBoot,
  mayInitializeEmptyDatabase,
  refuseBoot,
  type BootContinuation,
  type BootPorts,
} from './storage/migration/boot.js'
import { databaseExists } from './storage/migration/idbPorts.js'
import { beginAttempt, emptyJournal, finishAttempt, writeJournal } from './storage/migration/journal.js'
import type { Checksum, StorageWitness, TextStore } from './storage/migration/ports.js'
import { writeStateFile } from './storage/migration/state.js'
import type { LaunchDecision, MigrationFailure } from './storage/migration/types.js'
import { assertSessionTimestamps, requireIntegerTimestamp, withoutUndefined } from './storage/integrity.js'
import type { StoredFile } from './storage/sessionRepository.js'
import { toSessionSummary, type Session, type SessionSummary } from './types.js'

/**
 * IndexedDB 存储结构版本；新增或调整存储、索引时递增。
 *
 * W13-01：12 → 15，与线上 2.0.2 的 `DB_VERSION = 15` 对齐。差的三步是
 * v13（`attachments` + `attachmentTexts`）、v14（`sessionMemory`）、v15（`sessionSummaries.branchOf` 索引）。
 * 升级回调见 `upgradeChatDB`：只建结构，不搬数据，任何一步都可重复执行。
 */
const DB_VERSION = 15

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份；用于缩略图、打开查看，以及没有 serverId 时补传。类型定义迁至 storage/，此处再导出。 */
export type { StoredFile }

/** 文件引用留在摘要中，删除会话时通过索引判断原件是否仍被引用。 */
type StoredSessionSummary = SessionSummary & { fileIds: string[] }

/** 应用级素材（如聊天背景图）：按固定 key 存取，与会话/附件数据互不影响。 */
export type StoredAsset = { key: string; blob: Blob; updatedAt: number }

/**
 * v13 起：文档附件元数据（主键 `id`；`sha256` / `parsedTextPath` 两个索引供「同内容还有没有人引用」计数用）。
 *
 * 字段集合与线上 2.0.2 的 `DocumentAttachment` 一致（`filename` / `mimeType` / `size` / `sha256` /
 * `localPath` / `parsedTextPath` / `status` / `parserVersion` / `createdAt` …）。
 * 本包只用它做**结构声明**（建库 + 迁移桥读写），不在这里断言 UI 语义，所以用开放索引签名：
 * 2.0.2 后续加的字段不会被一份过期的类型定义挡住。
 */
export type StoredAttachmentRecord = { id: string; [field: string]: unknown }

/** v13 起：附件解析全文（主键 `key` = `${sha256}:${parserVersion}`，`sha256` 索引用于反查引用）。 */
export type StoredAttachmentText = { key: string; [field: string]: unknown }

/** v14 起：窗口记忆（主键 `id` = `${sessionId}:${key}`，`sessionId` 索引用于按会话取全量 / 整批删除）。 */
export type StoredSessionMemory = { id: string; [field: string]: unknown }

interface ChatDB extends DBSchema {
  /** 当前使用的会话，界面读写都在这里 */
  sessions: { key: string; value: Session }
  sessionSummaries: {
    key: string
    value: StoredSessionSummary
    /** `branchOf` 是 v15 加的索引（#831 会话级分支）：老记录没有该字段，自然不进索引。 */
    indexes: { fileIds: string; branchOf: string }
  }
  /** 当前使用的文件原件 */
  files: { key: string; value: StoredFile }
  /**
   * 历史导入的暂存：导入过程中会话与原件只写入这两个存储，`sessions` / `files` 保持不变；
   * 全部校验通过后在一个事务中替换正式数据并清空暂存，失败时只清空暂存。
   */
  sessionsStaging: { key: string; value: Session }
  filesStaging: { key: string; value: StoredFile }
  /** 应用素材：聊天背景等全局资源，主键是固定 key，不随会话删除 */
  appAssets: { key: string; value: StoredAsset }
  /** v13（#480）：文档附件元数据，与消息分表存，消息只存 id 引用 */
  attachments: { key: string; value: StoredAttachmentRecord; indexes: { sha256: string; parsedTextPath: string } }
  /** v13（#480）：附件解析全文，按 `sha256:parserVersion` 去重缓存 */
  attachmentTexts: { key: string; value: StoredAttachmentText; indexes: { sha256: string } }
  /** v14（#399）：会话级窗口记忆，主键里带会话 ID，天然按会话隔离 */
  sessionMemory: { key: string; value: StoredSessionMemory; indexes: { sessionId: string } }
}

/**
 * 库结构升级回调：**只新增、不迁移、不清空**（v12→v13、v13→v14、v14→v15 一律如此）。
 *
 * 为什么从 `openDB(...)` 里提出来单独导出：升级路径必须能在**一个历史版本的真库**上被用例跑同一份
 * 回调（`tests/unit/w13-01-bridge-v15.test.mjs` 造 v12 真库 → 升到 15 → 逐项断言 store / 索引 /
 * 旧数据都在）。用例里另写一份 schema 就等于把被验的东西换成替身，替身漂移时不会报错。
 * 版本号的唯一来源仍是 `openDB(..., DB_VERSION, ...)` 上的那个常量。
 *
 * 三条口径：
 *  1. **只加不删**：老壳升过级才有 v13–v15 的三张表，新装直接建齐；任何时候都不重建、不清空。
 *  2. **每一步都有 `contains` 守卫**：v12 库升到 15 会依次穿过 v13/v14/v15 三段，新装（oldVersion = 0）
 *     会一口气全建 —— 守卫保证两条路径都不会因「已存在」抛错（`createIndex` 重复建会抛 ConstraintError）。
 *  3. **数据一行不动**：这里只建结构。真机上的数据搬运归 W8-12/W11-02 的迁移桥，与本回调无关。
 */
export const upgradeChatDB = (
  db: IDBPDatabase<ChatDB>,
  _oldVersion: number,
  _newVersion: number | null,
  tx: IDBPTransaction<ChatDB, StoreNames<ChatDB>[], 'versionchange'>,
): void => {
  // 初始化当前格式需要的存储与索引，不迁移旧消息。
  for (const name of ['sessions', 'files', 'sessionsStaging', 'filesStaging'] as const) {
    if (!db.objectStoreNames.contains(name)) {
      db.createObjectStore(name, { keyPath: 'id' })
    }
  }
  const summaries = db.objectStoreNames.contains('sessionSummaries')
    ? tx.objectStore('sessionSummaries')
    : db.createObjectStore('sessionSummaries', { keyPath: 'id' })
  if (!summaries.indexNames.contains('fileIds')) {
    summaries.createIndex('fileIds', 'fileIds', { multiEntry: true })
  }
  /**
   * v14 → v15（#831 会话级分支）：`branchOf.sessionId` 索引。
   *
   * 用 `indexNames.contains()` 守卫是**可重复执行**的前提；老记录没有 `branchOf` 字段 →
   * 不进索引，读起来与升级前完全一样，不需要回填。
   */
  if (!summaries.indexNames.contains('branchOf')) {
    summaries.createIndex('branchOf', 'branchOf.sessionId')
  }
  // 应用素材（聊天背景等）单独一个 store：只新增，不重建、不清空已有会话/原件
  if (!db.objectStoreNames.contains('appAssets')) {
    db.createObjectStore('appAssets', { keyPath: 'key' })
  }
  /**
   * v12 → v13（#480 文档附件）：同样只新增。
   *
   * `sha256` 索引用于「同内容的原件/全文还有没有人引用」的计数，`parsedTextPath` 索引用于
   * 「这段全文还有没有附件指向它」的计数 —— 都走索引计数，不扫全表。
   * 未解析的附件没有 `parsedTextPath`，IndexedDB 会自然跳过这类记录，正是想要的行为。
   */
  if (!db.objectStoreNames.contains('attachments')) {
    const attachments = db.createObjectStore('attachments', { keyPath: 'id' })
    attachments.createIndex('sha256', 'sha256')
    attachments.createIndex('parsedTextPath', 'parsedTextPath')
  }
  if (!db.objectStoreNames.contains('attachmentTexts')) {
    const texts = db.createObjectStore('attachmentTexts', { keyPath: 'key' })
    texts.createIndex('sha256', 'sha256')
  }
  /**
   * v13 → v14（#399 窗口记忆）：只新增，不动任何已有 store。
   *
   * 为什么主键里带会话 ID（`sessionId:key`）而不是裸 key：跨会话同名的记忆键是常态，
   * 裸 key 会互相覆盖；`sessionId` 索引只用于「按会话取全量 / 整批删除」。
   */
  if (!db.objectStoreNames.contains('sessionMemory')) {
    const memory = db.createObjectStore('sessionMemory', { keyPath: 'id' })
    memory.createIndex('sessionId', 'sessionId')
  }
}

let dbPromise: Promise<IDBPDatabase<ChatDB>> | null = null

/** 会话引用的本地原件 id（去重）：删除会话时判断原件是否还有主，增量导入时判断要搬哪些原件。 */
const referencedFileIds = (session: Session): string[] => [
  ...new Set(
    session.messages.flatMap((message) =>
      message.role === 'user' ? message.files.map((file) => file.id) : []
    )
  ),
]

const storedSummary = (session: Session): StoredSessionSummary => ({
  ...toSessionSummary(session),
  fileIds: referencedFileIds(session),
})

/**
 * 落盘前的统一归一化（W10-06 D1/D3，口径见 `storage/integrity.ts`，与 SQLite / 内存 fake 同一处实现）：
 *
 *  1. 时间戳必须是非负整数毫秒 —— 非整数直接 `StorageIntegrityError`（不静默截断）；
 *  2. 深剥显式 `undefined` 键 —— structured clone 本来会把 `{ a: 1, b: undefined }` 原样存成带 `b`
 *     的对象，而 SQLite 的 payload 是 JSON 文本（自己就会丢这个键）。两边都按「不落盘」办，
 *     读回来才是同一份形状。
 *
 * 归一化在**开事务之前**做：校验失败时库里一个字节都没动（与 `SAVE-ATOMIC` 同一口径）。
 */
const storableSession = (session: Session): Session => {
  assertSessionTimestamps(session)
  return withoutUndefined(session)
}

const abortTransaction = (tx: { abort(): void }) => {
  try {
    tx.abort()
  } catch {
    // 事务已因请求失败中止。
  }
}

// 每个操作拿到连接后立即创建事务；IndexedDB 按创建顺序执行范围重叠的事务，读取总能看到之前发起的写入。
const getDB = () =>
  (dbPromise ??= openDB<ChatDB>('chat-demo', DB_VERSION, {
    // 建库/升级的全部结构动作都在这一份回调里（v12 → v15，见 `upgradeChatDB` 的注释）。
    upgrade: upgradeChatDB,
  }).catch((error: unknown) => {
    // 打开失败后允许界面重试，避免一直复用已拒绝的 Promise。
    dbPromise = null
    throw error
  }))

export const loadSessionSummaries = async (): Promise<SessionSummary[]> =>
  (await (await getDB()).getAll('sessionSummaries')).map(toSessionSummary)

export const loadSession = async (id: string): Promise<Session | undefined> =>
  (await getDB()).get('sessions', id)

/**
 * 保存会话（整份覆盖），并在**同一事务内**清掉「这次不再引用」的本地原件
 * （KD-FILE-ORPHAN-ON-REPLACE：以前只写不删，去掉附件引用后原件成孤儿，之后删会话也清不掉）。
 *
 * 安全口径（误删比孤儿严重得多）：只删「旧引用集合 − 新引用集合」里的 id，并且在删之前
 * 用 `sessionSummaries` 的 `fileIds` 多值索引确认**没有任何其他会话**还引用它 ——
 * 新摘要已经写入，所以本会话自己的引用不会把自己算进去。
 */
export const saveSession = async (session: Session, files: StoredFile[] = []): Promise<void> => {
  const storable = storableSession(session)
  const summary = storedSummary(storable)
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        // 覆盖前先读旧摘要：旧引用集合只存在于这里（sessions 里的会话也会被整份覆盖）
        const previous = await summaries.get(session.id)
        for (const file of files) {
          await tx.objectStore('files').put(file)
        }
        await tx.objectStore('sessions').put(storable)
        await summaries.put(summary)
        const kept = new Set(summary.fileIds)
        for (const id of previous?.fileIds ?? []) {
          if (kept.has(id)) {
            continue
          }
          // 仍被其他会话/消息引用 → 保留（共用原件的最后一个引用消失时才清）
          if ((await summaries.index('fileIds').count(id)) === 0) {
            await tx.objectStore('files').delete(id)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 未打开的会话也可重命名，只读取该会话，原子更新详情和列表。 */
export const pinSession = async (id: string, pinnedAt: number | undefined): Promise<void> => {
  // W10-06 D3：置顶时间戳与其它时间戳同一口径（非整数失败关闭，不许把 1.5 存成列里的 REAL）。
  if (pinnedAt !== undefined) {
    requireIntegerTimestamp(pinnedAt, 'pinSession 的 pinnedAt')
  }
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = await sessions.get(id)
        if (session) {
          if (pinnedAt === undefined) {
            delete session.pinnedAt
          } else {
            session.pinnedAt = pinnedAt
          }
          await sessions.put(session)
          await tx.objectStore('sessionSummaries').put(storedSummary(session))
        }
      } catch (error) { abortTransaction(tx); throw error }
    })(),
    tx.done,
  ])
}

export const renameSession = async (id: string, title: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const sessions = tx.objectStore('sessions')
        const session = await sessions.get(id)
        if (session) {
          session.title = title
          await sessions.put(session)
          await tx.objectStore('sessionSummaries').put(storedSummary(session))
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

/** 删除会话，仅清理已无会话引用的本地原件；远端文件不删。 */
export const deleteSession = async (sessionId: string): Promise<void> => {
  const tx = (await getDB()).transaction(['sessions', 'sessionSummaries', 'files'], 'readwrite')
  await Promise.all([
    (async () => {
      try {
        const summaries = tx.objectStore('sessionSummaries')
        const summary = await summaries.get(sessionId)
        await tx.objectStore('sessions').delete(sessionId)
        await summaries.delete(sessionId)
        for (const id of summary?.fileIds ?? []) {
          if ((await summaries.index('fileIds').count(id)) === 0) {
            await tx.objectStore('files').delete(id)
          }
        }
      } catch (error) {
        abortTransaction(tx)
        throw error
      }
    })(),
    tx.done,
  ])
}

const putFiles = async (store: 'files' | 'filesStaging', files: StoredFile[]) => {
  const tx = (await getDB()).transaction(store, 'readwrite')
  await Promise.all([...files.map((file) => tx.store.put(file)), tx.done])
}

export const saveFiles = (files: StoredFile[]): Promise<void> => putFiles('files', files)

export const loadFile = async (id: string): Promise<Blob | undefined> =>
  (await (await getDB()).get('files', id))?.blob

/** 清空导入暂存：开始导入前清除上次中断（如关闭页面）遗留的数据，导入失败后清除本次写入。 */
export const clearStaging = async (): Promise<void> => {
  const tx = (await getDB()).transaction(['sessionsStaging', 'filesStaging'], 'readwrite')
  await Promise.all([
    tx.objectStore('sessionsStaging').clear(),
    tx.objectStore('filesStaging').clear(),
    tx.done,
  ])
}

export const addStagingSession = async (session: Session): Promise<void> => {
  await (await getDB()).add('sessionsStaging', session)
}

export const saveStagingFiles = (files: StoredFile[]): Promise<void> =>
  putFiles('filesStaging', files)

/** 图片位于会话 JSON 之后；全部读完后回填具体 MIME，保留归档给出的 isImage 标识。 */
export const updateStagingFileTypes = async (types: ReadonlyMap<string, string>): Promise<void> => {
  const tx = (await getDB()).transaction('sessionsStaging', 'readwrite')
  await Promise.all([
    (async () => {
      for (let cursor = await tx.store.openCursor(); cursor; cursor = await cursor.continue()) {
        const session = cursor.value
        let changed = false
        for (const message of session.messages) {
          if (message.role !== 'user') {
            continue
          }
          for (const file of message.files) {
            const type = types.get(file.id) ?? ''
            if (file.mimeType !== type) {
              file.mimeType = type
              changed = true
            }
          }
        }
        if (changed) {
          await cursor.update(session)
        }
      }
    })(),
    tx.done,
  ])
}

/**
 * 导入完成后用暂存替换正式数据：同一事务中替换会话、摘要和原件，并清空暂存。
 * 逐条游标复制，同一时间只读取一条记录；事务失败时整体回滚，正式数据不变。
 */
export const commitStaging = async (): Promise<SessionSummary[]> => {
  const summaries: SessionSummary[] = []
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  const move = async (from: 'sessionsStaging' | 'filesStaging', to: 'sessions' | 'files') => {
    try {
      const target = tx.objectStore(to)
      await target.clear()
      if (to === 'sessions') {
        await tx.objectStore('sessionSummaries').clear()
      }
      for (
        let cursor = await tx.objectStore(from).openCursor();
        cursor;
        cursor = await cursor.continue()
      ) {
        // 暂存里的会话搬进正式库同样走落盘归一化（同一套口径，避免「导入回来的数据形状不一样」）。
        const value = to === 'sessions' ? storableSession(cursor.value as Session) : cursor.value
        await target.put(value)
        if (to === 'sessions') {
          const summary = storedSummary(value as Session)
          await tx.objectStore('sessionSummaries').put(summary)
          summaries.push(toSessionSummary(summary))
        }
      }
      await tx.objectStore(from).clear()
    } catch (error) {
      // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只提交清空和部分移入。
      abortTransaction(tx)
      throw error
    }
  }
  await Promise.all([move('sessionsStaging', 'sessions'), move('filesStaging', 'files'), tx.done])
  // 直接返回本次提交的列表，调用方无需在替换成功后再发起可能失败的读取。
  return summaries
}

/** 暂存会话的判定元数据：冲突只看 id 与更新时间，附件 id 用于判断要搬哪些原件。 */
type StagedRef = SessionRef & { files: string[] }

/**
 * 增量导入（#390）：把暂存里的会话**合并**进当前数据，一个本地会话都不清空。
 *
 * 与 `commitStaging` 的区别只在「写哪些」：这里逐条按 `planMerge` 的判定结果写入，
 * 被跳过的会话既不落库，也不搬运它的图片原件（避免留下没人引用的孤儿原件）。
 * 会话、摘要、原件仍然在同一个事务里写，中途失败整体回滚，本地数据保持导入前的样子。
 */
export const mergeStaging = async (policy: MergePolicy): Promise<MergePlan> => {
  const tx = (await getDB()).transaction(
    ['sessions', 'sessionSummaries', 'files', 'sessionsStaging', 'filesStaging'],
    'readwrite'
  )
  const run = async (): Promise<MergePlan> => {
    const sessions = tx.objectStore('sessions')
    // 第一遍：只读元数据（一条一条过游标，不把整个包读进内存）
    const staged: StagedRef[] = []
    for (
      let cursor = await tx.objectStore('sessionsStaging').openCursor();
      cursor;
      cursor = await cursor.continue()
    ) {
      const session = cursor.value
      staged.push({
        id: session.id,
        title: session.title,
        updatedAt: session.updatedAt,
        files: referencedFileIds(session),
      })
    }
    // 本地同 id 会话的更新时间先查完（全部是 IDB 请求，事务保持活跃），再纯同步地判定：
    // 事务里不 await 非 IDB 的 Promise。
    const localUpdatedAt = new Map<string, number>()
    for (const item of staged) {
      const local = await sessions.get(item.id)
      if (local !== undefined) {
        localUpdatedAt.set(item.id, local.updatedAt)
      }
    }
    const plan = planMerge(staged, (id) => localUpdatedAt.get(id), policy)
    const written = new Set(plan.written)
    const filesToMove = new Set(staged.filter((item) => written.has(item.id)).flatMap((item) => item.files))
    // 第二遍：只写判定为「新增 / 覆盖」的会话及其摘要
    for (
      let cursor = await tx.objectStore('sessionsStaging').openCursor();
      cursor;
      cursor = await cursor.continue()
    ) {
      const session = cursor.value
      if (!written.has(session.id)) {
        continue
      }
      await sessions.put(session)
      await tx.objectStore('sessionSummaries').put(storedSummary(session))
    }
    for (
      let cursor = await tx.objectStore('filesStaging').openCursor();
      cursor;
      cursor = await cursor.continue()
    ) {
      if (filesToMove.has(cursor.value.id)) {
        await tx.objectStore('files').put(cursor.value)
      }
    }
    await tx.objectStore('sessionsStaging').clear()
    await tx.objectStore('filesStaging').clear()
    return plan
  }
  try {
    const [plan] = await Promise.all([run(), tx.done])
    return plan
  } catch (error) {
    // 同步抛出的错误不会让事务自动回滚，需显式中止，避免只合并了一部分。
    abortTransaction(tx)
    throw error
  }
}

/** 本地存储失败不打断对话，只在控制台留痕 */
export const reportStorageError = (action: string) => (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error(`[storage] ${action} failed`, error)
}

/** 读取应用素材（如聊天背景）：未设置时返回 undefined。 */
export const loadAppAsset = async (key: string): Promise<StoredAsset | undefined> =>
  (await getDB()).get('appAssets', key)

/** 写入/覆盖应用素材；固定 key 保证全局只有一份背景图。 */
export const saveAppAsset = async (key: string, blob: Blob): Promise<void> => {
  await (await getDB()).put('appAssets', { key, blob, updatedAt: Date.now() })
}

export const deleteAppAsset = async (key: string): Promise<void> => {
  await (await getDB()).delete('appAssets', key)
}

// ───────────────── 启动迁移 journal 与 F15 四态检查（P3-i / W5-3） ─────────────────
//
// 为什么只接在这一个点上：启动初始化是**唯一**「还什么都没碰」的时机。四态判定必须早于任何
// 建库 / 写数据；而 journal 的「开始记录」又必须先于数据改动落盘（08 §5.2 第 1 步），
// 「meta 先于状态文件」是同一条顺序的另一半（窗口方向：先有结果见证，再改进度见证）。
// 本段之外 db.ts 不写 journal、不读状态文件 —— saveSession / loadSession / 附件逻辑不属于本 WP，
// 一行没动。

/** 与 `getDB` 里 `openDB<ChatDB>('chat-demo', DB_VERSION, …)` 的字面量必须是同一个库名。 */
const APP_DB_NAME = 'chat-demo'

/** 旧库概况只看这三张表：staging 是导入中间态、appAssets 是素材，都不算「用户创作」。 */
const LEGACY_DATA_STORES = ['sessions', 'sessionSummaries', 'files'] as const

/** journal / 状态文件在 localStorage 的前缀（单键 setItem 是原子替换，符合 TextStore 合同）。 */
const MIGRATION_KEY_PREFIX = 'chat-demo:migration:'

/**
 * 结果见证（meta）的两个键，写在 `chat-demo.appAssets` 里。
 *
 * 为什么不新建一个 `meta` store：那要动 DB_VERSION，而 v12 升级路径与既有快照按任务书必须
 * 原样保留（W13-01 之前 db.ts 一直是 v12；dp2 曾有一条「DB_VERSION = 12」的静态钉，
 * W13-01 已随 DB_VERSION 一起改成 15）；appAssets 是现成的 key-value store，
 * 往它写两个固定键既不动结构，也不碰会话 / 摘要 / 原件。
 */
const WITNESS_KEYS = {
  committedAt: 'migration.committed_at',
  migratedFrom: 'migration.migrated_from',
} as const

const messageOf = (error: unknown): string =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error)

/** FNV-1a 32 位（十六进制）：WebCrypto 不可用时的确定性弱校验和。 */
const fnv1a32 = (text: string): string => {
  let hash = 0x811c9dc5
  for (const byte of utf8(text)) {
    hash ^= byte
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 校验和端口：优先 WebCrypto SHA-256（复用 protection/canonical.ts 的同一实现）。
 *
 * 极旧内核 / 非安全上下文没有 `crypto.subtle` 时退化成 FNV-1a —— 它的用途是「发现截断、
 * 半截写入、旧值被覆盖」，不是抗篡改。宁可弱一点也不让首启因为拿不到哈希而永远停在恢复入口。
 */
const bootChecksum: Checksum = {
  sha256: async (text) => {
    if (globalThis.crypto?.subtle === undefined) {
      return `fnv1a32:${fnv1a32(text)}`
    }
    return `sha256:${await webCryptoSha256(utf8(text))}`
  },
}

/** journal / 状态文件的真实存储：localStorage 单键覆盖（读回 undefined = 从没写过）。 */
const migrationTextStore = (prefix: string): TextStore => ({
  read: async (key) => {
    const value = globalThis.localStorage.getItem(prefix + key)
    return value === null ? undefined : value
  },
  write: async (key, text) => {
    globalThis.localStorage.setItem(prefix + key, text)
  },
})

/** 启动判定用到的事实（一次只读探查同时给「旧库概况」与「结果见证」）。 */
type AppDataFacts = {
  readonly exists: boolean
  readonly version?: number
  readonly recordCount: number
  readonly witness: StorageWitness
}

/** 见证值（字符串）：空串按「没有」处理 —— `writeCommitWitness` 从不写空串。 */
const readWitnessValue = async (db: IDBPDatabase<ChatDB>, key: string): Promise<string | undefined> => {
  const row = await db.get('appAssets', key)
  if (row === undefined) {
    return undefined
  }
  const text = await row.blob.text()
  return text.length === 0 ? undefined : text
}

/**
 * 只读探查 chat-demo：**不升级 schema、不建 store、不写任何东西**。
 *
 * 三种结论要分清（launch.ts 的判定全靠它）：
 *  · 库不存在 → `exists:false`：这才是「首次安装」的机器事实；
 *  · 库在但打不开 / 读不了 → `witness.unavailable`：按「读不了 ≠ 没提交」拒启动；
 *  · 库在且读得出 → 版本 + 业务记录数 + 结果见证。
 */
const probeAppDatabase = async (): Promise<AppDataFacts> => {
  const factory = globalThis.indexedDB
  if (factory === undefined || factory === null) {
    return { exists: false, recordCount: 0, witness: { unavailable: true, unavailableReason: 'indexedDB-unavailable' } }
  }
  try {
    const known = await databaseExists(factory, APP_DB_NAME)
    if (known === false) {
      return { exists: false, recordCount: 0, witness: { absent: true } }
    }
    // 不带版本号打开 = 不触发 upgrade，不会就地建 schema。
    // （`IDBFactory.databases()` 不可用的内核上，这一步会建出一个空库；空库的存在不影响判定，
    //   因为下面按「有没有 store」把空库当不存在处理。）
    const db = await openDB<ChatDB>(APP_DB_NAME)
    try {
      const storeNames = [...db.objectStoreNames]
      if (storeNames.length === 0) {
        return { exists: false, recordCount: 0, witness: { absent: true } }
      }
      let recordCount = 0
      for (const name of LEGACY_DATA_STORES) {
        if (storeNames.includes(name)) {
          recordCount += await db.count(name)
        }
      }
      const hasWitnessStore = storeNames.includes('appAssets')
      const committedAt = hasWitnessStore ? await readWitnessValue(db, WITNESS_KEYS.committedAt) : undefined
      const migratedFrom = hasWitnessStore ? await readWitnessValue(db, WITNESS_KEYS.migratedFrom) : undefined
      // 刻意**不上报** `hasData`：本 WP 里源库与「目标库」是同一个 chat-demo（v15 迁移执行不在本 WP），
      // 所以「库里有会话」只能证明有旧数据，不能像 w4-b 设想的那样当「已提交」的更强证据用。
      // 报了它，一台有数据、从来没有 journal 的旧机器就会被判成 `migrated`（见 launch.ts 第 7 条）。
      return {
        exists: true,
        version: db.version,
        recordCount,
        witness: {
          ...(committedAt === undefined ? {} : { committedAt }),
          ...(migratedFrom === undefined ? {} : { migratedFrom }),
        },
      }
    } finally {
      db.close()
    }
  } catch (error) {
    return { exists: false, recordCount: 0, witness: { unavailable: true, unavailableReason: messageOf(error) } }
  }
}

/** 提交见证（meta）：写进 chat-demo.appAssets 的两个固定键。**必须在写状态文件之前。** */
const writeCommitWitness = async (input: { fromVersion: number; toVersion: number; at: number }): Promise<void> => {
  const db = await getDB()
  const tx = db.transaction('appAssets', 'readwrite')
  await Promise.all([
    tx.store.put({ key: WITNESS_KEYS.committedAt, blob: new Blob([String(input.at)]), updatedAt: input.at }),
    tx.store.put({ key: WITNESS_KEYS.migratedFrom, blob: new Blob([String(input.fromVersion)]), updatedAt: input.at }),
    tx.done,
  ])
}

/** 用例可以从外面换掉端口（时钟 / id / 校验和 / 存储 / 「碰数据」那一步），真实启动一个都不传。 */
export type ChatBootOverrides = {
  readonly clock?: BootPorts['clock']
  readonly ids?: BootPorts['ids']
  readonly checksum?: BootPorts['checksum']
  readonly journalStore?: BootPorts['journalStore']
  readonly stateStore?: BootPorts['stateStore']
  /** 「碰数据」那一步（缺省 = `getDB`，即建立 / 打开 chat-demo 的 v12 结构）。 */
  readonly openDatabase?: () => Promise<unknown>
}

/** 启动闸门的结果：判定 + 是否真的初始化了空库 + 往哪走。 */
export type ChatBootOutcome = {
  readonly decision: LaunchDecision
  readonly initialized: boolean
  readonly continuation: BootContinuation
}

/**
 * 启动闸门：**先判定四态，再决定是否继续启动**（`src/main.tsx` 唯一的启动入口）。
 *
 * 只有 `fresh-install` 会走到初始化，且顺序被钉死（08 §5.2 第 1 步 / §5.1）：
 *   ① 写 journal 开始记录（running 落盘）→ ② 才碰数据（建 / 开库）→ ③ 写 meta（结果见证）
 *   → ④ journal 记结果 → ⑤ 最后写状态文件。
 * 其余状态一律不建库、不清库、不改写任何文件：`legacy-data-found` 落回既有 v12 启动路径，
 * `state-unknown` / `migration-failed` 由调用方渲染只读恢复入口。
 */
export const runChatBoot = async (overrides: ChatBootOverrides = {}): Promise<ChatBootOutcome> => {
  let probed: Promise<AppDataFacts> | undefined
  const appFacts = async (): Promise<AppDataFacts> => (probed ??= probeAppDatabase())
  const ports: BootPorts = {
    clock: overrides.clock ?? { now: () => Date.now() },
    ids: overrides.ids ?? { next: () => createId() },
    checksum: overrides.checksum ?? bootChecksum,
    journalStore: overrides.journalStore ?? migrationTextStore(MIGRATION_KEY_PREFIX),
    stateStore: overrides.stateStore ?? migrationTextStore(MIGRATION_KEY_PREFIX),
    witness: async () => (await appFacts()).witness,
    source: async () => {
      const facts = await appFacts()
      if (facts.witness.unavailable === true) {
        return { available: false, recordCount: 0, unavailableReason: facts.witness.unavailableReason ?? 'chat-demo-unreadable' }
      }
      return facts.version === undefined
        ? { available: true, recordCount: facts.recordCount }
        : { available: true, version: facts.version, recordCount: facts.recordCount }
    },
  }

  let decision: LaunchDecision
  try {
    decision = await decideBoot(ports)
  } catch (error) {
    // 事实都读不出来就不能猜：拒启动，落只读恢复入口（不建库、不清库、不重试）。
    const failed = refuseBoot(`boot-facts-unreadable:${messageOf(error)}`)
    return { decision: failed, initialized: false, continuation: bootContinuation(failed) }
  }

  // 唯一的初始化分支。`mayInitializeEmptyDatabase()` 同时要求 state === 'fresh-install'，
  // 所以这里不是「按一个布尔开关初始化」，而是「只有首次安装才可能初始化」。
  if (!mayInitializeEmptyDatabase(decision)) {
    return { decision, initialized: false, continuation: bootContinuation(decision) }
  }

  const started = beginAttempt(emptyJournal(), {
    attemptId: ports.ids.next(),
    fromVersion: 0, // 0 = 还没有库（首启没有源 schema）
    toVersion: DB_VERSION, // 真实建立的 schema 版本（v15）；数据搬运不属于本 WP
    at: ports.clock.now(),
  })
  try {
    await writeJournal(ports.journalStore, started.journal) // ① 先记开始
    await (overrides.openDatabase ?? getDB)() // ② 再碰数据
    const committedAt = ports.clock.now()
    await writeCommitWitness({
      fromVersion: started.entry.fromVersion,
      toVersion: started.entry.toVersion,
      at: committedAt,
    }) // ③ meta（结果见证）先于状态文件
    const finished = finishAttempt(started.journal, started.entry.attemptId, {
      outcome: 'succeeded',
      phase: 'committed',
      at: committedAt,
    })
    await writeJournal(ports.journalStore, finished) // ④ journal 记结果
    await writeStateFile(ports.stateStore, ports.checksum, {
      phase: 'committed',
      seq: 1,
      attemptId: started.entry.attemptId,
      fromVersion: started.entry.fromVersion,
      toVersion: started.entry.toVersion,
      updatedAt: committedAt,
    }) // ⑤ 状态文件最后
    return { decision, initialized: true, continuation: bootContinuation(decision) }
  } catch (error) {
    // 初始化失败：如实补一条 failed（写不进去也照样报错，不吞），然后按补记后的事实重新判定 ——
    // 下次启动会看到这条记录，本此启动也落只读恢复入口。绝不清库、绝不「重来一次」。
    const at = ports.clock.now()
    const failure: MigrationFailure = { code: 'unknown', message: messageOf(error), at }
    try {
      const failedJournal = finishAttempt(started.journal, started.entry.attemptId, {
        outcome: 'failed',
        phase: 'failed',
        at,
        failure,
      })
      await writeJournal(ports.journalStore, failedJournal)
      await writeStateFile(ports.stateStore, ports.checksum, {
        phase: 'failed',
        seq: 1,
        attemptId: started.entry.attemptId,
        fromVersion: started.entry.fromVersion,
        toVersion: started.entry.toVersion,
        updatedAt: at,
        failure,
      })
    } catch (recordError) {
      const unrecorded = refuseBoot(
        `boot-initialization-failed:${messageOf(error)};journal-record-failed:${messageOf(recordError)}`,
      )
      return { decision: unrecorded, initialized: false, continuation: bootContinuation(unrecorded) }
    }
    probed = undefined // 事实可能已经变了（库可能建了一半），重新只读探查
    try {
      const after = await decideBoot(ports)
      return { decision: after, initialized: false, continuation: bootContinuation(after) }
    } catch (recheckError) {
      const unverified = refuseBoot(`boot-initialization-failed:${messageOf(error)};recheck:${messageOf(recheckError)}`)
      return { decision: unverified, initialized: false, continuation: bootContinuation(unverified) }
    }
  }
}
