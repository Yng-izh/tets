/**
 * SQLite 版会话仓储：把 `SessionRepositoryWithFiles` 合同实现在 `sqlite/schema.ts` 的表上。
 *
 * 与 IDB 版（`chat/db.ts`）的两处结构性差异，都是为了「08 §5.1 的 schema 不许丢数据」：
 *
 *  1. **`payload` 是保真的唯一真相，具名列是可查询的投影**。SQLite 的列是强形状的，
 *     而会话/消息/块里都可能带当前版本不认识的字段（C06）。方案是把整份对象 JSON 存进 `payload`，
 *     需要查询/约束的字段另存具名列，写入时由同一个对象派生 —— 两者只能同源，不会漂移。
 *     读取时以 `payload` 还原对象，所以「存进去什么，读出来就是什么」，一个字节都不改。
 *  2. **附件规范化成三张表**（`attachment_meta` / `file_objects` / `message_attachments`）。
 *     IDB 里附件是消息对象里的数组 + 一张按 fileId 存字节的表；SQLite 里必须拆开，
 *     否则「共用附件的引用计数」与「原件删除」只能靠遍历所有会话做（08 明确要求按引用关系清理）。
 *
 * 失败面一律失败关闭：读到更高 `schemaVersion` 抛 `UnsupportedSchemaVersionError`（不降级、不覆盖写），
 * 载荷不自洽抛 `StorageIntegrityError`（不「跳过坏行继续用」，那会把损坏伪装成空数据）。
 */
import type { RepositoryCapabilities } from '../../../services/chat/storage/capabilities.js'
import {
  requireIntegerTimestamp,
  StorageIntegrityError,
  withoutUndefined,
} from '../../../services/chat/storage/integrity.js'
import type { SessionRepositoryWithFiles, StoredFile } from '../../../services/chat/storage/sessionRepository.js'
import type { Session, SessionSummary } from '../../../services/chat/types.js'
import type { SqlParams, SqlRow, SqlValue, SqliteDriverPort, SqliteTransactionScope } from './driver.js'
import {
  assertSupportedSchemaVersion,
  migrateFileObjectsStoragePathColumn,
  tableSchemaVersion,
} from './schema.js'
import type { ContentAddressedStorePort } from '@jingluo/contracts/files'

/**
 * 载荷不自洽（不是「查不到」）：payload 不是合法 JSON、块没有 type、时间戳不是整数……
 * 这些只可能来自写坏的库或被别的东西改过的库，必须立刻停，不能当成空数据继续渲染。
 *
 * 类**定义**在 `services/chat/storage/integrity.ts`（W10-06）：Fake / IDB / SQLite 三方必须抛同一个类，
 * 用例的 `error instanceof StorageIntegrityError` 才有意义（三方各抛各的类 = 三方不一致）。
 * 这里再导出一次，是为了不改动既有 `sqlite/repository.ts` 的导入点。
 */
export { StorageIntegrityError }

/**
 * SQLite 后端的能力声明。与 IDB 版逐字一致并非巧合：两者共用同一份合同套件，
 * 行为差异必须先改能力声明（让用例按能力裁剪），而不是让某一边偷偷「不一样」。
 * `summaryOrder: 'id-asc'` 由 `loadSessionSummaries` 的 `ORDER BY id ASC` 兑现。
 */
export const SQLITE_SESSION_REPOSITORY_CAPABILITIES: RepositoryCapabilities = {
  transactions: true,
  revision: false,
  writeConflict: 'last-write-wins',
  summaryOrder: 'id-asc',
}

export type SqliteSessionRepositoryOptions = {
  /** 原件摘要算法（默认 WebCrypto SHA-256）。注入是为了让用例能断言「摘要参与了写入」。 */
  readonly hasher?: (bytes: Uint8Array) => Promise<string>
  /** 写入 `file_objects.created_at` 用的时钟（默认 `Date.now`）。 */
  readonly now?: () => number
  /**
   * 内容寻址原件仓（P0-02）。**注入 = 新路径**：原件落仓，`file_objects` 只存
   * `storage_path + sha256 + byte_length`；**不注入 = 兼容窗口内的老路径**：原件仍进 `bytes` 列。
   *
   * 为什么不给个默认值/自动探测：仓需要 `DurableFilePort` 与时钟，仓储层凭空造一个就是
   * 「在生产里悄悄用了内存实现」。装配层（`productionAssembly`）必须显式绑定；用例按需绑定。
   */
  readonly objects?: ContentStoreBinding
}

export type SqliteSessionRepository = SessionRepositoryWithFiles

/** 默认摘要：WebCrypto SHA-256 → 64 位小写 hex（与 `file_objects.sha256` 的 `length = 64` 约束对齐）。 */
const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  const subtle = globalThis.crypto.subtle
  // 复制一份独立 buffer：不把调用方可能复用的视图内存借给 digest。
  const digest = await subtle.digest('SHA-256', new Uint8Array(bytes).buffer)
  let hex = ''
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return hex
}

const describeSqlValue = (value: SqlValue | undefined): string => {
  if (value === undefined) {
    return 'undefined（列不存在）'
  }
  if (value === null) {
    return 'NULL'
  }
  if (typeof value === 'number') {
    return `number(${value})`
  }
  if (typeof value === 'string') {
    return `text(${value.length} 字)`
  }
  return `blob(${value.byteLength}B)`
}

const asText = (value: SqlValue | undefined, what: string): string => {
  if (typeof value !== 'string') {
    throw new StorageIntegrityError(`${what} 期望 TEXT，实际 ${describeSqlValue(value)}`)
  }
  return value
}

const asInteger = (value: SqlValue | undefined, what: string): number => {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new StorageIntegrityError(`${what} 期望 INTEGER，实际 ${describeSqlValue(value)}`)
  }
  return value
}

const asObject = (value: unknown, what: string): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new StorageIntegrityError(`${what} 不是对象`)
  }
  return value as Record<string, unknown>
}

const parseJsonObject = (text: string, what: string): Record<string, unknown> => {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new StorageIntegrityError(`${what} 不是合法 JSON`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new StorageIntegrityError(`${what} 不是 JSON 对象`)
  }
  return parsed as Record<string, unknown>
}

/**
 * payload 的写法只有这一处（W10-06 D1）：**先剥显式 `undefined` 键，再序列化**。
 *
 * 为什么不让「JSON.stringify 顺手丢掉 undefined」继续当唯一保障：三方统一口径的定义是
 * 「显式 undefined 一律不落盘」，三个后端都得是同一个**显式**动作（Fake / IDB 走 structured clone，
 * 本来会保留这个键）。把剥键放在序列化前面，口径就与后端用不用 JSON 文本无关了。
 */
const jsonText = (value: unknown): string => JSON.stringify(withoutUndefined(value))

/**
 * `pinned_at` 列的取值（W10-06 D3）：缺省 / null → NULL（未置顶）；数字 → 必须是非负整数。
 * 以前是 `typeof x === 'number' ? x : null`，会让 `1_700_000_000_123.5` 悄悄落进 INTEGER 列
 * （payload 里还是小数，具名列被截断，两处当场漂移），所以这里补上整型校验并失败关闭。
 */
const pinnedAtColumn = (value: unknown, what: string): number | null => {
  if (value === undefined || value === null) {
    return null
  }
  if (typeof value !== 'number') {
    return null
  }
  return requireIntegerTimestamp(value, what)
}


// ───────────────────── 原件：内容寻址仓 × 兼容窗口（P0-02） ─────────────────────

/**
 * 内容寻址原件仓的绑定。`scopeId` 是**账号（作用域）隔离边界**：仓把它的哈希拼进对象路径，
 * 所以跨账号既不复用对象，也无法从「对方有没有这个文件」上探测（§4.4）。
 */
export type ContentStoreBinding = {
  readonly store: ContentAddressedStorePort
  readonly scopeId: string
}

/** 原件字节的来源：读路径据此说明「走的是新存储还是兼容窗口内的老列」。 */
export type FileObjectSource = 'content-store' | 'legacy-bytes'

/** 一次落盘的结果。`storagePath === null` = 兼容窗口内的老路径（字节仍在主库）。 */
export type PublishedFileObject = {
  readonly sha256: string
  readonly byteLength: number
  readonly storagePath: string | null
  readonly deduplicated: boolean
}

/** 读原件的结果：字节 + 来源 + MIME（MIME 随同一行取回，省一次查询）。 */
export type StoredFileObject = {
  readonly bytes: Uint8Array
  readonly source: FileObjectSource
  readonly mimeType: string
}

/** 带来源标注的 Blob（`loadFile` 的返回值）：属性非枚举，不改变 Blob 的可见形状。 */
export type SourcedFileBlob = Blob & { readonly originalSource?: FileObjectSource }

/**
 * 兼容窗口内**新行**的 `bytes` 占位值（0 字节）。
 *
 * 为什么必须有：v1 的 `bytes BLOB NOT NULL` 是表定义的一部分，SQLite 不能就地放宽它，
 * 窗口期内也不允许重建表（见 `schema.ts` 文件头）。读路径只认非空 `storage_path`，
 * 永远不会把这个占位读成原件；Phase 7 删列时它随列一起消失。
 */
export const LEGACY_BYTES_PLACEHOLDER: Uint8Array = new Uint8Array(0)

/** 只读句柄的形状：驱动与事务 scope 都满足（新老两条写路径都要用它）。 */
type SqlPreparer = Pick<SqliteTransactionScope, 'prepare'>

/**
 * 把一份原件写进内容寻址仓并回读校验；返回「要登记到 `file_objects` 的三件事」。
 *
 * **先落盘后提交引用**：`putObject`（staging → 原子发布 → 回读重算哈希）与 `verifyObject`
 * 都成功之后，调用方才可能把 `storage_path` 写进主库。反过来（先写引用再落盘）会留下
 * 「引用指向不存在的对象」，那是 L1 明令禁止的形态；本顺序最坏只留一个**孤儿对象**
 * （没人引用它），由 `sweepUnreferenced` 回收。
 *
 * 两处摘要核对都不能省：`putObject` 返回的摘要必须等于这里算出的那份（仓与仓储的哈希口径
 * 不一致就当场停），`verifyObject` 必须回 `'ok'`（长度或内容不符都算失败）。
 * 不绑仓（兼容窗口）时不落盘，只给出摘要与长度 —— 那条路径的原件仍进 `bytes` 列。
 */
export const publishFileObject = async (
  bytes: Uint8Array,
  hasher: ((bytes: Uint8Array) => Promise<string>) | undefined,
  binding: ContentStoreBinding | undefined,
  label: string,
): Promise<PublishedFileObject> => {
  const digest = hasher ?? sha256Hex
  const sha256 = await digest(bytes)
  if (sha256.length !== 64) {
    throw new StorageIntegrityError(`${label} 的 sha256 长度 ${sha256.length}，期望 64`)
  }
  if (binding === undefined) {
    return { sha256, byteLength: bytes.byteLength, storagePath: null, deduplicated: false }
  }
  const receipt = await binding.store.putObject(binding.scopeId, bytes)
  if (receipt.sha256 !== sha256) {
    throw new StorageIntegrityError(
      `${label} 落盘摘要 ${receipt.sha256} 与本地计算 ${sha256} 不一致：仓的哈希口径与仓储不同，拒绝登记`,
    )
  }
  if (receipt.byteLength !== bytes.byteLength) {
    throw new StorageIntegrityError(
      `${label} 落盘长度 ${receipt.byteLength} 与源 ${bytes.byteLength} 不一致：拒绝登记一份已被改过的原件`,
    )
  }
  const state = await binding.store.verifyObject(binding.scopeId, sha256, bytes.byteLength)
  if (state !== 'ok') {
    throw new StorageIntegrityError(`${label} 落盘后回读校验失败（${state}）：不把引用写进主库`)
  }
  return {
    sha256,
    byteLength: bytes.byteLength,
    storagePath: receipt.storagePath,
    deduplicated: receipt.deduplicated,
  }
}

/**
 * `file_objects` 的行写入：新老两条路径的**合流点**。
 * `published.storagePath` 非空 → 原件在仓里，`bytes` 写占位；为空 → 兼容窗口老路径，`bytes` 写真字节。
 *
 * 先查再写（不用 `INSERT OR REPLACE`）：REPLACE 会先删行再插，把别处写的列（例如 `created_at`
 * 的既有值）一起抹掉。与 `attachment_meta` 的处理同口径。
 */
export const writeFileObjectRow = async (
  scope: SqlPreparer,
  input: {
    readonly attachmentId: string
    readonly mimeType: string
    readonly bytes: Uint8Array
    readonly published: PublishedFileObject
    readonly createdAt: number
  },
): Promise<void> => {
  const { attachmentId, mimeType, published, createdAt } = input
  const bytesValue = published.storagePath === null ? input.bytes : LEGACY_BYTES_PLACEHOLDER
  const existing = await (
    await scope.prepare('SELECT attachment_id FROM file_objects WHERE attachment_id = ?')
  ).get([attachmentId])
  if (existing === undefined) {
    await (
      await scope.prepare(
        `INSERT INTO file_objects (attachment_id, sha256, byte_length, mime_type, bytes, storage_path, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
    ).run([
      attachmentId,
      published.sha256,
      published.byteLength,
      mimeType,
      bytesValue,
      published.storagePath,
      createdAt,
    ])
    return
  }
  await (
    await scope.prepare(
      `UPDATE file_objects
          SET sha256 = ?, byte_length = ?, mime_type = ?, bytes = ?, storage_path = ?, created_at = ?
        WHERE attachment_id = ?`,
    )
  ).run([
    published.sha256,
    published.byteLength,
    mimeType,
    bytesValue,
    published.storagePath,
    createdAt,
    attachmentId,
  ])
}

/**
 * 读原件字节：`storage_path` 非空 → 内容寻址仓；为空 → 兼容窗口内的 `bytes` 列。
 *
 * 为什么把 `source` 一起返回：调用方（尤其用例与诊断页）必须能分辨「已迁到仓」还是
 * 「还在主库」，而不是靠猜 —— 兼容窗口能不能结束，看的就是这条分布。
 *
 * **不回退**：`storage_path` 非空但仓里对象不见了 → 抛错，绝不拿 `bytes` 顶替。新行的 `bytes`
 * 是 0 字节占位，静默顶替等于把「原件丢了」伪装成「原件是空的」（DS01 明令禁止的降级）。
 */
export const readFileObjectBytes = async (
  scope: SqlPreparer,
  binding: ContentStoreBinding | undefined,
  attachmentId: string,
): Promise<StoredFileObject | undefined> => {
  const row = await (
    await scope.prepare(
      'SELECT bytes, sha256, byte_length, mime_type, storage_path FROM file_objects WHERE attachment_id = ?',
    )
  ).get([attachmentId])
  if (row === undefined) {
    return undefined
  }
  const mimeType = asText(row.mime_type, 'file_objects.mime_type')
  const storagePath = typeof row.storage_path === 'string' && row.storage_path !== '' ? row.storage_path : null
  if (storagePath !== null) {
    const sha256 = asText(row.sha256, 'file_objects.sha256')
    if (binding === undefined) {
      throw new StorageIntegrityError(
        `附件 ${attachmentId} 的原件已迁到内容寻址仓（storage_path=${storagePath}），但仓储没有绑定 ContentAddressedStorePort：拒绝降级去读 bytes 占位`,
      )
    }
    // 端口以 sha256 定位对象（路径就是该摘要的投影），所以这里用摘要取、不用 storage_path 拼路径。
    const bytes = await binding.store.getObjectBytes(binding.scopeId, sha256)
    if (bytes === undefined) {
      throw new StorageIntegrityError(
        `附件 ${attachmentId} 的原件在仓里不存在（storage_path=${storagePath}，sha256=${sha256}）：引用还在、对象没了，必须失败关闭`,
      )
    }
    const byteLength = row.byte_length
    if (typeof byteLength === 'number' && bytes.byteLength !== byteLength) {
      throw new StorageIntegrityError(
        `附件 ${attachmentId} 的原件长度 ${bytes.byteLength} 与登记的 byte_length ${byteLength} 不符`,
      )
    }
    // 给调用方一份独立副本：动自己手里那份不能影响仓里的字节（合同 ISOLATION 同口径）。
    return { bytes: Uint8Array.from(bytes), source: 'content-store', mimeType }
  }
  const raw = row.bytes
  if (!(raw instanceof Uint8Array)) {
    throw new StorageIntegrityError(
      `附件 ${attachmentId} 既没有 storage_path，原件也不是 BLOB（${describeSqlValue(raw)}）`,
    )
  }
  return { bytes: Uint8Array.from(raw), source: 'legacy-bytes', mimeType }
}

/**
 * 消息的代理主键：`session_id + \u001f + id`。
 * 为什么不用裸 id：消息 id 只保证会话内唯一（三个会话共用 id 'u' 在真实数据与合同 fixture 里都出现）。
 * 为什么不用复合主键：`parent_key` 的 `ON DELETE SET NULL` 会把复合外键的**每一列**都置空，
 * 连 NOT NULL 的 session_id 一起抹掉 —— 单列代理键让父子外键只碰 parent_key 一列。
 */
const MESSAGE_KEY_SEPARATOR = '\u001f'
const messageKeyOf = (sessionId: string, messageId: string): string => `${sessionId}${MESSAGE_KEY_SEPARATOR}${messageId}`

/**
 * 消息里被拆表保存的字段：助手消息的 `blocks`、用户消息的 `files`。
 * 只按 role 拆自己那个字段 —— 若某天某种消息带了另一个字段，它会留在 payload 里原样往返，不会被这里吃掉。
 */
const splitFieldOfRole = (role: unknown): 'blocks' | 'files' | null => {
  if (role === 'assistant') {
    return 'blocks'
  }
  if (role === 'user') {
    return 'files'
  }
  return null
}

/**
 * 分支来源 → 两列（W14-08）。`branchOf = { sessionId, messageId }`（上游 #831 / W13-05 fork.ts）。
 *
 * 为什么在这里校验而不是「不是对象就当 NULL」：分支来源决定 UI 上「这条会话从哪来」，
 * 写坏了就会被渲染成「没有来源」——那与「真的没分支」在界面上无法区分，
 * 属于必须失败关闭的静默降级。所以形状不对一律抛 `StorageIntegrityError`。
 *
 * `messageId` 允许 null（W13-05：从未有任何消息的会话也能被分叉，`branchOf.messageId === null`）。
 */
const branchColumnsOf = (
  value: unknown,
): { readonly sessionId: string | null; readonly messageId: string | null } => {
  if (value === undefined || value === null) {
    return { sessionId: null, messageId: null }
  }
  const branch = asObject(value, 'sessions.branchOf')
  const branchSessionId = branch.sessionId
  if (typeof branchSessionId !== 'string' || branchSessionId.length === 0) {
    throw new StorageIntegrityError(
      `sessions.branchOf.sessionId 期望非空 TEXT，实际 ${typeof branchSessionId}（${String(branchSessionId)}）`,
    )
  }
  const branchMessageId = branch.messageId
  if (branchMessageId === undefined || branchMessageId === null) {
    return { sessionId: branchSessionId, messageId: null }
  }
  if (typeof branchMessageId !== 'string') {
    throw new StorageIntegrityError(
      `sessions.branchOf.messageId 期望 TEXT 或 null，实际 ${typeof branchMessageId}（${String(branchMessageId)}）`,
    )
  }
  return { sessionId: branchSessionId, messageId: branchMessageId }
}

/**
 * 「某个会话分叉出去的会话」—— W14-08 加列 + 加索引后**才**做得成的查询。
 * 返回的 `messageId` 是分叉点（`null` = 从空白会话分叉而来）。父会话可能已被删除：
 * 子会话的 `branch_of_session_id` 是故意保留的悬空引用（见 `schema.ts` 的列注释），
 * 本函数不假设父还在。
 */
export const readSessionBranches = async (
  driver: SqliteDriverPort,
  sessionId: string,
): Promise<readonly { readonly sessionId: string; readonly messageId: string | null }[]> => {
  const statement = await driver.prepare(
    'SELECT id, branch_of_message_id FROM sessions WHERE branch_of_session_id = ? ORDER BY id ASC',
  )
  const rows = await statement.all([sessionId])
  return rows.map((row) => ({
    sessionId: asText(row.id, 'sessions.id'),
    messageId: typeof row.branch_of_message_id === 'string' ? row.branch_of_message_id : null,
  }))
}

export const createSqliteSessionRepository = (
  driver: SqliteDriverPort,
  options: SqliteSessionRepositoryOptions = {},
): SqliteSessionRepository => {
  const hasher = options.hasher ?? sha256Hex
  const now = options.now ?? Date.now
  /** 未绑定 = 兼容窗口内的老路径（原件仍进 `bytes`），见 `SqliteSessionRepositoryOptions.objects`。 */
  const objects = options.objects
  const sessionsVersion = tableSchemaVersion('sessions')
  const messagesVersion = tableSchemaVersion('messages')
  const blocksVersion = tableSchemaVersion('message_blocks')
  const attachmentsVersion = tableSchemaVersion('attachment_meta')

  // 只读查询也走端口（真机上 SELECT 同样是连接上的语句）；写操作一律在事务里。
  const readScope: SqliteTransactionScope = driver

  const all = async (scope: SqliteTransactionScope, sql: string, params: SqlParams = []): Promise<SqlRow[]> => {
    const statement = await scope.prepare(sql)
    return await statement.all(params)
  }
  const get = async (scope: SqliteTransactionScope, sql: string, params: SqlParams = []): Promise<SqlRow | undefined> => {
    const statement = await scope.prepare(sql)
    return await statement.get(params)
  }
  const run = async (scope: SqliteTransactionScope, sql: string, params: SqlParams = []): Promise<void> => {
    const statement = await scope.prepare(sql)
    await statement.run(params)
  }

  const loadBlocks = async (scope: SqliteTransactionScope, messageKey: string): Promise<unknown[]> => {
    const rows = await all(
      scope,
      'SELECT payload, schema_version FROM message_blocks WHERE message_key = ? ORDER BY ordinal ASC',
      [messageKey],
    )
    return rows.map((row) => {
      assertSupportedSchemaVersion('message_blocks', asInteger(row.schema_version, 'message_blocks.schema_version'))
      return parseJsonObject(asText(row.payload, 'message_blocks.payload'), `消息 ${messageKey} 的块`)
    })
  }

  const loadFiles = async (scope: SqliteTransactionScope, messageKey: string): Promise<unknown[]> => {
    const refs = await all(
      scope,
      'SELECT attachment_id FROM message_attachments WHERE message_key = ? ORDER BY ordinal ASC',
      [messageKey],
    )
    const files: unknown[] = []
    for (const ref of refs) {
      const attachmentId = asText(ref.attachment_id, 'message_attachments.attachment_id')
      const meta = await get(scope, 'SELECT payload, schema_version FROM attachment_meta WHERE id = ?', [attachmentId])
      if (meta === undefined) {
        throw new StorageIntegrityError(`消息 ${messageKey} 引用的附件 ${attachmentId} 没有元数据行`)
      }
      assertSupportedSchemaVersion('attachment_meta', asInteger(meta.schema_version, 'attachment_meta.schema_version'))
      files.push(parseJsonObject(asText(meta.payload, 'attachment_meta.payload'), `附件 ${attachmentId}`))
    }
    return files
  }

  const hydrateSession = async (
    scope: SqliteTransactionScope,
    envelope: Record<string, unknown>,
    sessionId: string,
  ): Promise<Session> => {
    const rows = await all(
      scope,
      'SELECT id, schema_version, payload FROM messages WHERE session_id = ? ORDER BY ordinal ASC',
      [sessionId],
    )
    const messages: unknown[] = []
    for (const row of rows) {
      assertSupportedSchemaVersion('messages', asInteger(row.schema_version, 'messages.schema_version'))
      const messageId = asText(row.id, 'messages.id')
      const messageKey = messageKeyOf(sessionId, messageId)
      const message = parseJsonObject(asText(row.payload, 'messages.payload'), `消息 ${messageId}`)
      // 拆出去的那个字段按 ordinal 顺序补回原位（键序不影响 deepEqual 与渲染）。
      const splitField = splitFieldOfRole(message.role)
      if (splitField === 'blocks') {
        message.blocks = await loadBlocks(scope, messageKey)
      } else if (splitField === 'files') {
        message.files = await loadFiles(scope, messageKey)
      }
      messages.push(message)
    }
    return { ...envelope, messages } as Session
  }

  const loadSession = async (id: string): Promise<Session | undefined> => {
    const row = await get(readScope, 'SELECT schema_version, payload FROM sessions WHERE id = ?', [id])
    if (row === undefined) {
      return undefined
    }
    assertSupportedSchemaVersion('sessions', asInteger(row.schema_version, 'sessions.schema_version'))
    const envelope = parseJsonObject(asText(row.payload, 'sessions.payload'), `会话 ${id}`)
    return await hydrateSession(readScope, envelope, id)
  }

  const loadSessionSummaries = async (): Promise<SessionSummary[]> => {
    // `ORDER BY id ASC` 是能力声明 summaryOrder='id-asc' 的兑现点（合同用例逐字比对顺序）。
    const rows = await all(
      readScope,
      'SELECT id, title, created_at, updated_at, pinned_at, schema_version FROM sessions ORDER BY id ASC',
    )
    return rows.map((row) => {
      assertSupportedSchemaVersion('sessions', asInteger(row.schema_version, 'sessions.schema_version'))
      const summary: SessionSummary = {
        id: asText(row.id, 'sessions.id'),
        title: asText(row.title, 'sessions.title'),
        createdAt: asInteger(row.created_at, 'sessions.created_at'),
        updatedAt: asInteger(row.updated_at, 'sessions.updated_at'),
      }
      // 未置顶时**不能**留 `pinnedAt: undefined` 键：列表 UI 用 `'pinnedAt' in summary` 判断。
      if (row.pinned_at !== null && row.pinned_at !== undefined) {
        return { ...summary, pinnedAt: asInteger(row.pinned_at, 'sessions.pinned_at') }
      }
      return summary
    })
  }

  type FilePayload = { readonly bytes: Uint8Array; readonly mimeType: string }

  /**
   * 序列化原件字节。`blob.arrayBuffer()` 可能失败（不可序列化对象、失效 Blob），
   * 所以这一步在**任何写入之前**完成：失败时库里一个字节都没动（合同 SAVE-ATOMIC）。
   */
  const readProvidedFiles = async (files: readonly StoredFile[]): Promise<Map<string, FilePayload>> => {
    const prepared = new Map<string, FilePayload>()
    for (const file of files) {
      const { id, blob } = file
      if (typeof id !== 'string' || id.length === 0) {
        throw new StorageIntegrityError(`附件缺少 id（收到 ${String(id)}）`)
      }
      if (!(blob instanceof Blob)) {
        throw new StorageIntegrityError(`附件 ${id} 的 blob 不是 Blob（收到 ${typeof blob}）`)
      }
      if (prepared.has(id)) {
        continue
      }
      prepared.set(id, { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type })
    }
    return prepared
  }

  const writeSessionsRow = async (
    scope: SqliteTransactionScope,
    sessionId: string,
    envelope: Record<string, unknown>,
    messageCount: number,
  ): Promise<void> => {
    const title = asText(envelope.title as SqlValue | undefined, 'sessions.title')
    const createdAt = asInteger(envelope.createdAt as SqlValue | undefined, 'sessions.createdAt')
    const updatedAt = asInteger(envelope.updatedAt as SqlValue | undefined, 'sessions.updatedAt')
    const pinnedAt = envelope.pinnedAt
    const rootMessageId = envelope.rootMessageId
    // W14-08：分支来源**既进 payload 也进具名列**（双写）。列是查询投影（会话列表按分支分组），
    // payload 里那份保证老读路径与「未知字段不丢」的口径不变。
    const branch = branchColumnsOf(envelope.branchOf)
    // `INSERT OR REPLACE`：整会话覆盖写（能力声明 writeConflict='last-write-wins'）。
    // REPLACE 先删旧行，外键级联把旧消息/块/引用一起带走 —— 这正是「不留残余旧消息」的保证。
    await run(
      scope,
      `INSERT OR REPLACE INTO sessions
        (id, title, created_at, updated_at, pinned_at, root_message_id, branch_of_session_id, branch_of_message_id, message_count, schema_version, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sessionId,
        title,
        createdAt,
        updatedAt,
        pinnedAtColumn(pinnedAt, 'sessions.pinnedAt'),
        typeof rootMessageId === 'string' ? rootMessageId : null,
        branch.sessionId,
        branch.messageId,
        messageCount,
        sessionsVersion,
        jsonText(envelope),
      ],
    )
  }

  const writeAttachmentMeta = async (
    scope: SqliteTransactionScope,
    attachmentId: string,
    attachment: Record<string, unknown>,
  ): Promise<void> => {
    const name = typeof attachment.name === 'string' ? attachment.name : ''
    const size = typeof attachment.size === 'number' && attachment.size >= 0 ? attachment.size : 0
    const isImage = attachment.isImage === true ? 1 : 0
    const mimeType = typeof attachment.mimeType === 'string' ? attachment.mimeType : ''
    const serverId = typeof attachment.serverId === 'string' ? attachment.serverId : null
    const payload = jsonText(attachment)
    // 不能 `INSERT OR REPLACE`：别的会话可能正引用这行，REPLACE 先删行会撞上
    // `message_attachments.attachment_id ON DELETE RESTRICT`。先查再 UPDATE 才是安全写法。
    const existing = await get(scope, 'SELECT id FROM attachment_meta WHERE id = ?', [attachmentId])
    if (existing === undefined) {
      await run(
        scope,
        `INSERT INTO attachment_meta (id, name, size, is_image, mime_type, server_id, schema_version, payload)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [attachmentId, name, size, isImage, mimeType, serverId, attachmentsVersion, payload],
      )
      return
    }
    await run(
      scope,
      `UPDATE attachment_meta
          SET name = ?, size = ?, is_image = ?, mime_type = ?, server_id = ?, schema_version = ?, payload = ?
        WHERE id = ?`,
      [name, size, isImage, mimeType, serverId, attachmentsVersion, payload, attachmentId],
    )
  }

  /**
   * 写一份原件：落盘已经在 `saveSession` 里先做完了（`publishFileObject`），这里只负责
   * 「把引用写进 `file_objects`」—— 顺序就是 P0-02 要求的**先落盘、后提交引用**。
   */
  const writeFileObject = async (
    scope: SqliteTransactionScope,
    attachmentId: string,
    payload: FilePayload,
    published: PublishedFileObject,
  ): Promise<void> => {
    await writeFileObjectRow(scope, {
      attachmentId,
      mimeType: payload.mimeType,
      bytes: payload.bytes,
      published,
      createdAt: now(),
    })
  }

  const writeMessage = async (
    scope: SqliteTransactionScope,
    sessionId: string,
    ordinal: number,
    message: Record<string, unknown>,
    referenced: Map<string, Record<string, unknown>>,
  ): Promise<void> => {
    const id = asText(message.id as SqlValue | undefined, `第 ${ordinal} 条消息 id`)
    const role = message.role
    if (role !== 'user' && role !== 'assistant') {
      throw new StorageIntegrityError(`消息 ${id} 的 role=${String(role)}，只支持 user / assistant`)
    }
    const messageKey = messageKeyOf(sessionId, id)
    const createdAt = asInteger(message.createdAt as SqlValue | undefined, `消息 ${id} 的 createdAt`)
    // 父消息一定在同一会话内：parent_key 用同一个 session_id 前缀拼出来。
    const parentKey = typeof message.parentId === 'string' ? messageKeyOf(sessionId, message.parentId) : null
    const selectedChildId = typeof message.selectedChildId === 'string' ? message.selectedChildId : null

    let content: string | null = null
    let status: string | null = null
    let blocks: unknown[] = []
    if (role === 'user') {
      content = asText(message.content as SqlValue | undefined, `消息 ${id} 的 content`)
    } else {
      status = asText(message.status as SqlValue | undefined, `消息 ${id} 的 status`)
      if (!Array.isArray(message.blocks)) {
        throw new StorageIntegrityError(`助手消息 ${id} 缺少 blocks 数组`)
      }
      blocks = message.blocks
    }

    // 拆出去的字段不进 payload（它单独成表）；其余字段一个不动地留在 payload 里。
    const splitField = splitFieldOfRole(role)
    const rest: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(message)) {
      if (key !== splitField) {
        rest[key] = value
      }
    }

    await run(
      scope,
      `INSERT INTO messages
        (message_key, id, session_id, ordinal, role, parent_key, selected_child_id, created_at, content, status, blocks_count, schema_version, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        messageKey,
        id,
        sessionId,
        ordinal,
        role,
        parentKey,
        selectedChildId,
        createdAt,
        content,
        status,
        blocks.length,
        messagesVersion,
        jsonText(rest),
      ],
    )

    for (let blockOrdinal = 0; blockOrdinal < blocks.length; blockOrdinal += 1) {
      const block = asObject(blocks[blockOrdinal], `消息 ${id} 的第 ${blockOrdinal} 个内容块`)
      // 块类型**不设枚举**：未知块（opaque / 未来新增类型）照样入库，这是「不静默丢失」的落点。
      const kind = asText(block.type as SqlValue | undefined, `消息 ${id} 第 ${blockOrdinal} 个块的 type`)
      await run(
        scope,
        'INSERT INTO message_blocks (message_key, ordinal, kind, schema_version, payload) VALUES (?, ?, ?, ?, ?)',
        [messageKey, blockOrdinal, kind, blocksVersion, jsonText(block)],
      )
    }

    if (role !== 'user') {
      return
    }
    if (!Array.isArray(message.files)) {
      throw new StorageIntegrityError(`用户消息 ${id} 缺少 files 数组`)
    }
    const files = message.files
    for (let fileOrdinal = 0; fileOrdinal < files.length; fileOrdinal += 1) {
      const attachment = asObject(files[fileOrdinal], `消息 ${id} 的第 ${fileOrdinal} 个附件`)
      const attachmentId = asText(attachment.id as SqlValue | undefined, `消息 ${id} 第 ${fileOrdinal} 个附件 id`)
      const previous = referenced.get(attachmentId)
      if (previous === undefined) {
        referenced.set(attachmentId, attachment)
        // 元数据必须先落库：`message_attachments.attachment_id` 有外键指向它（外键是立即校验的）。
        await writeAttachmentMeta(scope, attachmentId, attachment)
      } else if (jsonText(previous) !== jsonText(attachment)) {
        // 同一 id 在一次保存里出现两份不同元数据：无法判断以哪份为准，拒绝（不猜）。
        throw new StorageIntegrityError(`附件 ${attachmentId} 在同一次保存里出现了不一致的元数据`)
      }
      await run(
        scope,
        'INSERT INTO message_attachments (session_id, message_key, ordinal, attachment_id) VALUES (?, ?, ?, ?)',
        [sessionId, messageKey, fileOrdinal, attachmentId],
      )
    }
  }

  const collectReferencedIds = async (scope: SqliteTransactionScope, sessionId: string): Promise<Set<string>> => {
    // 不用 DISTINCT：替身的 SQL 子集没有它，去重在 JS 里做（语义一样，且不扩大 SQL 支持面）。
    const rows = await all(scope, 'SELECT attachment_id FROM message_attachments WHERE session_id = ?', [sessionId])
    const ids = new Set<string>()
    for (const row of rows) {
      ids.add(asText(row.attachment_id, 'message_attachments.attachment_id'))
    }
    return ids
  }

  /**
   * 清理「这次保存之后已经没人引用」的附件元数据（原件随 `ON DELETE CASCADE` 一起走）。
   * 判定必须跨会话：共用附件只要还有一个引用就不能删。
   * 合同的 `KD-FILE-ORPHAN-ON-REPLACE` / `DELETE-FILE-CLEANUP` 都在钉这条。
   */
  const dropUnreferencedAttachments = async (
    scope: SqliteTransactionScope,
    candidates: ReadonlySet<string>,
    stillReferenced: ReadonlySet<string>,
  ): Promise<void> => {
    for (const attachmentId of candidates) {
      if (stillReferenced.has(attachmentId)) {
        continue
      }
      const other = await get(
        scope,
        'SELECT attachment_id FROM message_attachments WHERE attachment_id = ? LIMIT 1',
        [attachmentId],
      )
      if (other !== undefined) {
        continue
      }
      await run(scope, 'DELETE FROM attachment_meta WHERE id = ?', [attachmentId])
    }
  }

  const saveSession = async (session: Session, files: readonly StoredFile[] = []): Promise<void> => {
    const raw = session as unknown as Record<string, unknown>
    const sessionId = asText(raw.id as SqlValue | undefined, 'sessions.id')
    if (sessionId.length === 0) {
      throw new StorageIntegrityError('会话 id 不能为空')
    }
    const rawMessages = raw.messages
    if (!Array.isArray(rawMessages)) {
      throw new StorageIntegrityError(`会话 ${sessionId} 的 messages 不是数组`)
    }
    const envelope: Record<string, unknown> = { ...raw }
    delete envelope.messages

    // 事务在这里同步开（`driver.transaction` 在调用瞬间就拿到串行队列的位次），
    // 这样「谁先发起谁先写」是可复现的（合同 LWW-* 系列就是钉这个顺序）。
    await driver.transaction(async (scope) => {
      const provided = await readProvidedFiles(files)

      // P0-02：原件先落盘（内容寻址仓 + 回读校验），再写引用。
      // 为什么放在事务**内**而不是事务之前：`driver.transaction` 在调用瞬间取队列位次，
      // 这个位次就是本仓储 last-write-wins 语义的一部分；把 Blob 读取/落盘挪到事务外会改变
      // 「谁先发起谁先写」的可复现性。代价是文件 IO 期间持有写事务（真机上会挡住别的写者），
      // 换来的是**引用与对象不会错位**：事务回滚最多留一个孤儿对象（GC 回收），绝不会留下
      // 指向不存在文件的行。
      const publishedFiles = new Map<string, PublishedFileObject>()
      for (const [attachmentId, payload] of provided.entries()) {
        publishedFiles.set(
          attachmentId,
          await publishFileObject(payload.bytes, hasher, objects, `附件 ${attachmentId} 的原件`),
        )
      }

      const existing = await get(scope, 'SELECT schema_version FROM sessions WHERE id = ?', [sessionId])
      if (existing !== undefined) {
        // 库里那份是更高版本写的：拒绝覆盖（否则会把新版本数据静默改写成旧语义）。
        assertSupportedSchemaVersion('sessions', asInteger(existing.schema_version, 'sessions.schema_version'))
      }
      const previousRefs = await collectReferencedIds(scope, sessionId)
      const referenced = new Map<string, Record<string, unknown>>()

      await writeSessionsRow(scope, sessionId, envelope, rawMessages.length)
      for (let ordinal = 0; ordinal < rawMessages.length; ordinal += 1) {
        const message = asObject(rawMessages[ordinal], `会话 ${sessionId} 的第 ${ordinal} 条消息`)
        await writeMessage(scope, sessionId, ordinal, message, referenced)
      }

      // 元数据在写引用时已经落库（见 writeMessage）；这里只补原件字节。
      for (const attachmentId of referenced.keys()) {
        const payload = provided.get(attachmentId)
        if (payload !== undefined) {
          const published = publishedFiles.get(attachmentId)
          if (published === undefined) {
            throw new StorageIntegrityError(`附件 ${attachmentId} 没有落盘结果（saveSession 内部状态不一致）`)
          }
          await writeFileObject(scope, attachmentId, payload, published)
        }
      }
      // 传了字节、但会话里没有引用它的附件：`file_objects` 的外键要求元数据行先存在，
      // 而没有元数据的原件本身也读不出来（`loadFile` 只认 attachment_id）。
      // 静默丢字节比报错更危险 —— 直接拒绝，让调用方先写会话再补字节。
      for (const attachmentId of provided.keys()) {
        if (referenced.has(attachmentId)) {
          continue
        }
        const meta = await get(scope, 'SELECT id FROM attachment_meta WHERE id = ?', [attachmentId])
        if (meta === undefined) {
          throw new StorageIntegrityError(
            `附件 ${attachmentId} 传了字节但会话里没有引用它，且库里没有元数据行（无法建立 file_objects 外键）`,
          )
        }
        const payload = provided.get(attachmentId)
        if (payload !== undefined) {
          const published = publishedFiles.get(attachmentId)
          if (published === undefined) {
            throw new StorageIntegrityError(`附件 ${attachmentId} 没有落盘结果（saveSession 内部状态不一致）`)
          }
          await writeFileObject(scope, attachmentId, payload, published)
        }
      }

      await dropUnreferencedAttachments(scope, previousRefs, new Set(referenced.keys()))
    })
  }

  /**
   * pin / rename 只动 `sessions` 一行，但**必须同时改 `payload`**：
   * payload 才是读出来给调用方的那份真相，只改列会让 `loadSession` 把旧标题/旧置顶读回来。
   */
  const mutateEnvelope = async (
    scope: SqliteTransactionScope,
    sessionId: string,
    mutate: (envelope: Record<string, unknown>) => void,
  ): Promise<void> => {
    const row = await get(scope, 'SELECT schema_version, payload FROM sessions WHERE id = ?', [sessionId])
    if (row === undefined) {
      // pin/rename 不存在的会话：静默忽略（合同 PIN-MISSING / RENAME-MISSING；不凭空造行）。
      return
    }
    assertSupportedSchemaVersion('sessions', asInteger(row.schema_version, 'sessions.schema_version'))
    const envelope = parseJsonObject(asText(row.payload, 'sessions.payload'), `会话 ${sessionId}`)
    mutate(envelope)
    const title = asText(envelope.title as SqlValue | undefined, 'sessions.title')
    const pinnedAt = envelope.pinnedAt
    await run(scope, 'UPDATE sessions SET payload = ?, title = ?, pinned_at = ? WHERE id = ?', [
      jsonText(envelope),
      title,
      pinnedAtColumn(pinnedAt, `会话 ${sessionId} 的 pinnedAt`),
      sessionId,
    ])
  }

  const pinSession = async (id: string, pinnedAt: number | undefined): Promise<void> => {
    await driver.transaction(async (scope) => {
      await mutateEnvelope(scope, id, (envelope) => {
        if (pinnedAt === undefined) {
          delete envelope.pinnedAt
          return
        }
        envelope.pinnedAt = pinnedAt
      })
    })
  }

  const renameSession = async (id: string, title: string): Promise<void> => {
    await driver.transaction(async (scope) => {
      await mutateEnvelope(scope, id, (envelope) => {
        // 合同 RENAME 明确「updatedAt 不刷新」：只改标题，其余字段一个都不动。
        envelope.title = title
      })
    })
  }

  const deleteSession = async (sessionId: string): Promise<void> => {
    await driver.transaction(async (scope) => {
      const previousRefs = await collectReferencedIds(scope, sessionId)
      // 删会话行 → 外键级联清消息/块/引用（依赖 `PRAGMA foreign_keys = ON`，见 schema.ts 第一条语句）。
      await run(scope, 'DELETE FROM sessions WHERE id = ?', [sessionId])
      await dropUnreferencedAttachments(scope, previousRefs, new Set())
    })
  }

  const loadFile = async (id: string): Promise<SourcedFileBlob | undefined> => {
    const stored = await readFileObjectBytes(readScope, objects, id)
    if (stored === undefined) {
      return undefined
    }
    // 每次返回新 Blob + 新视图（`readFileObjectBytes` 已复制）：调用方动自己手里那份不影响库/仓里的字节。
    const blob = new Blob([Uint8Array.from(stored.bytes)], { type: stored.mimeType }) as SourcedFileBlob
    // 来源标注（P0-02「返回值上标注来源」）：**非枚举**属性，Blob 的可见形状不变
    // （三方比对 / 深比较看到的仍是同一个 Blob），但用例与诊断能读到 bytes 到底来自哪里。
    Object.defineProperty(blob, 'originalSource', {
      value: stored.source,
      enumerable: false,
      configurable: true,
    })
    return blob
  }

  return {
    loadSessionSummaries,
    loadSession,
    saveSession,
    pinSession,
    renameSession,
    deleteSession,
    loadFile,
  }
}

// ───────────────────── v2 第 ② 步：把老行的 bytes 迁进内容寻址仓（P0-02） ─────────────────────

/** 迁出用的 journal 尝试 ID。固定值 = 重跑**就地覆写**同一条记录（一次迁移一条，不追加流水）。 */
export const FILE_OBJECTS_MIGRATION_ATTEMPT = 'file-objects-v2-content-store'

export type MigrateFileObjectsOptions = {
  readonly store: ContentAddressedStorePort
  readonly scopeId: string
  /** 摘要算法（默认与仓储同一份 WebCrypto SHA-256）。 */
  readonly hasher?: (bytes: Uint8Array) => Promise<string>
  readonly now?: () => number
  /** 本批最多迁多少行（默认不限）。被截断时 `remaining > 0`，下次接着跑。 */
  readonly batchLimit?: number
  readonly attemptId?: string
}

export type FileObjectsMigrationResult = {
  readonly attemptId: string
  /** 本批开始时还没迁的行数（`storage_path IS NULL`）。 */
  readonly pendingBefore: number
  readonly migrated: number
  readonly remaining: number
  readonly deduplicated: number
  /** 最后一个**真正迁完**的 attachment_id（journal 上记的就是它，续跑从它的下一行开始）。 */
  readonly lastCompletedStep: string | null
  readonly note: string
}

/** journal 的 `failure` 列只存一句可读原因：长栈没有价值，截断保长度可控。 */
const describeFailure = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 500)

/**
 * **v2 第 ② 步：把 `file_objects.bytes` 里的原件迁进内容寻址仓。**
 *
 * 逐行流程（顺序不可调换）：
 *   读 `bytes` → `putObject` 落盘并回读校验 → 校对摘要与长度 → `UPDATE storage_path`
 *   → journal 记 `last_completed_step`。**只有 `storage_path` 落库才算这行迁完**。
 *
 * 幂等（跑第二次不重复迁）：待迁集合就是 `WHERE storage_path IS NULL`，迁完的行天然不在里面，
 * 不需要额外状态；第二次调用 `pendingBefore = 0`、下发 0 次 UPDATE，仓那边也不会多出对象
 * （内容寻址：同内容重复 `putObject` 是去重命中）。
 *
 * 续跑（中途失败不半迁）：任何一行失败 → 该行的 `UPDATE`（以及它的事务）没有提交，
 * 行的 `storage_path` 仍是 NULL；journal 立即记 `failed` + 失败原因 + 最后完成行，然后
 * **把错误原样抛出**（不吞）。下次从 `storage_path IS NULL` 接着跑，从失败那行重新开始。
 *
 * 为什么不把「回写 bytes = 空」也算进来：P0-02 铁律要求 `bytes` 列留到兼容窗口结束
 * （老行只有这一份副本）。清空/删列是 Phase 7 的动作，不是迁移的一部分。
 *
 * 失败边界如实说明：落盘与回写之间进程被杀，会留下一个**没人引用**的对象（孤儿），
 * 由 GC 的 `sweepUnreferenced`（存活集合 = 主库里仍被引用的 sha256）回收；
 * 绝不会出现「引用还在、对象没有」的反向破损。
 */
export const migrateFileObjectsToContentStore = async (
  driver: SqliteDriverPort,
  options: MigrateFileObjectsOptions,
): Promise<FileObjectsMigrationResult> => {
  const binding: ContentStoreBinding = { store: options.store, scopeId: options.scopeId }
  const hasher = options.hasher
  const now = options.now ?? Date.now
  const attemptId = options.attemptId ?? FILE_OBJECTS_MIGRATION_ATTEMPT
  const journalVersion = tableSchemaVersion('migration_journal')
  const fromVersion = 1
  const toVersion = tableSchemaVersion('file_objects')

  // 前置：先保证列在（第 ① 步）。老库没跑过建库路径时，`storage_path IS NULL` 会直接是语法错，
  // 所以这里显式补一次幂等加列，并把它的结论带进 note（不吞证据）。
  const columnMigration = await migrateFileObjectsStoragePathColumn(driver)

  // 待迁清单：`storage_path IS NULL` 就是「还没迁」。顺序固定（按 id），进度可复现。
  const pendingRows = await (
    await driver.prepare('SELECT attachment_id FROM file_objects WHERE storage_path IS NULL ORDER BY attachment_id ASC')
  ).all()
  const pending = pendingRows.map((row) => asText(row.attachment_id, 'file_objects.attachment_id'))
  const batch = options.batchLimit === undefined ? pending : pending.slice(0, Math.max(0, options.batchLimit))
  const startedAt = now()

  const journalWrite = async (sql: string, params: readonly (string | number | null)[]): Promise<void> => {
    await (await driver.prepare(sql)).run(params as readonly SqlValue[])
  }

  // journal 开一条（同 attempt 就地覆写）：进程被杀后，「最后一次尝试走到哪、结论是什么」可读。
  await journalWrite(
    `INSERT OR REPLACE INTO migration_journal
       (attempt_id, from_version, to_version, phase, outcome, failure, last_completed_step, started_at, updated_at, schema_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [attemptId, fromVersion, toVersion, 'running', 'running', null, null, startedAt, startedAt, journalVersion],
  )

  let migrated = 0
  let deduplicated = 0
  let lastCompleted: string | null = null

  try {
    for (const attachmentId of batch) {
      // ① 读整份原件（事务外：这是老数据的唯一副本，读失败就整批停在这行）。
      const row = await (
        await driver.prepare('SELECT sha256, byte_length, bytes FROM file_objects WHERE attachment_id = ?')
      ).get([attachmentId])
      if (row === undefined) {
        throw new StorageIntegrityError(`迁移时附件 ${attachmentId} 的行不见了（清单与数据不一致）`)
      }
      const bytes = row.bytes
      if (!(bytes instanceof Uint8Array)) {
        throw new StorageIntegrityError(`附件 ${attachmentId} 的原件不是 BLOB（${describeSqlValue(bytes)}），无法迁出`)
      }
      const rowSha256 = asText(row.sha256, 'file_objects.sha256')
      const rowLength = asInteger(row.byte_length, 'file_objects.byte_length')
      // 长度先自检：`byte_length` 是写入时的投影，与 BLOB 实长不符说明这行已经被改过/写坏了。
      if (rowLength !== bytes.byteLength) {
        throw new StorageIntegrityError(
          `附件 ${attachmentId} 的 byte_length=${rowLength} 与 BLOB 实长 ${bytes.byteLength} 不符：拒绝把一份对不上的原件写进仓`,
        )
      }

      // ② 落盘 + 回读校验（事务外：文件 IO 不占写锁）。
      const published = await publishFileObject(bytes, hasher, binding, `附件 ${attachmentId} 的原件`)
      const storagePath = published.storagePath
      if (storagePath === null) {
        throw new StorageIntegrityError(`附件 ${attachmentId} 的迁出没有拿到 storage_path（内部状态不一致）`)
      }
      // 摘要核对：BLOB 的摘要必须等于登记值。不等 = 原件在库里已经被改过，迁出去只会把错误固化。
      if (published.sha256 !== rowSha256) {
        throw new StorageIntegrityError(
          `附件 ${attachmentId} 的 BLOB 摘要 ${published.sha256} 与登记的 sha256 ${rowSha256} 不符：原件已被改过，拒绝迁出`,
        )
      }

      // ③ 切引用：一行一个事务，只有 storage_path 提交了才算这行迁完。
      const changes = await driver.transaction(async (scope) => {
        const statement = await scope.prepare(
          'UPDATE file_objects SET storage_path = ? WHERE attachment_id = ? AND storage_path IS NULL',
        )
        const result = await statement.run([storagePath, attachmentId])
        return result.changes
      })
      if (changes !== 1) {
        throw new StorageIntegrityError(
          `附件 ${attachmentId} 的 storage_path 回写影响了 ${changes} 行（期望 1）：并发迁移或行已变，停在这一行`,
        )
      }
      migrated += 1
      if (published.deduplicated) {
        deduplicated += 1
      }
      lastCompleted = attachmentId

      // ④ 进度落 journal（续跑的锚点：下次从「storage_path IS NULL」里这行之后继续）。
      await journalWrite(
        'UPDATE migration_journal SET last_completed_step = ?, updated_at = ? WHERE attempt_id = ?',
        [attachmentId, now(), attemptId],
      )
    }
  } catch (error) {
    // 失败：整批停在这里。**不回滚已迁完的行** —— 它们各自是一个已提交、已校验过的单行迁移，
    // 回滚只会把已经落盘校验好的成果丢掉。journal 记下失败与最后完成行，续跑读它就知道进度。
    await journalWrite(
      `UPDATE migration_journal
          SET phase = ?, outcome = ?, failure = ?, last_completed_step = ?, updated_at = ?
        WHERE attempt_id = ?`,
      ['failed', 'failed', describeFailure(error), lastCompleted, now(), attemptId],
    )
    throw error
  }

  const remaining = pending.length - migrated
  // 结论：跑完（哪怕 pendingBefore = 0）一律记 committed/succeeded ——「这次尝试结束了」，
  // 而不是「还剩几行」。`remaining` 只作为返回值告诉调用方要不要再来一轮。
  await journalWrite(
    `UPDATE migration_journal
        SET phase = ?, outcome = ?, failure = ?, last_completed_step = ?, updated_at = ?
      WHERE attempt_id = ?`,
    ['committed', 'succeeded', null, lastCompleted, now(), attemptId],
  )

  return {
    attemptId,
    pendingBefore: pending.length,
    migrated,
    remaining,
    deduplicated,
    lastCompletedStep: lastCompleted,
    note:
      pending.length === 0
        ? `没有待迁的行（storage_path 全部非空）：本次下发 0 次回写；加列结论：${columnMigration.note}`
        : `迁出 ${migrated}/${pending.length} 行（去重命中 ${deduplicated} 行），剩余 ${remaining} 行；加列结论：${columnMigration.note}`,
  }
}
