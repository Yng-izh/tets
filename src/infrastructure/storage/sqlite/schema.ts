/**
 * SQLite schema（08 §5.1）：DDL、索引、CHECK 与外键约束，以及「每表独立的 schemaVersion 演进位」。
 *
 * 设计取舍（为什么长成这样，而不是把 IDB 的 object store 一比一搬过来）：
 *  1. **表清单**照 08 §5.1 的建议表落地，15 张业务表 + `message_attachments`（附件引用关系，
 *     08 把「引用关系」明确划在附件三表里）+ `schema_tables`（版本登记表）。
 *  2. **每张表都有一份 `payload` JSON 列**（messages/message_blocks 除外的是块表本身）。
 *     08 与 C06 都要求「未知字段不得静默丢失」，而 SQLite 的列是强形状的：
 *     把未知字段塞进具名列等于放弃保真，塞进 `payload` 才能原样往返。
 *     其余具名列是**可查询的投影**（时间、状态、关联、计数），写入时从同一个对象派生，
 *     所以两者不可能漂移；约束与索引都建在具名列上，`payload` 只负责「一个字节都不丢」。
 *  3. **每表独立的 schemaVersion**：行上带 `schema_version` 列 + `schema_tables` 登记当前版本。
 *     读到更高版本一律**失败关闭**（`UnsupportedSchemaVersionError`），绝不「先按老的解释再用」——
 *     那会把新版本数据静默改写成旧语义（C02）。
 *  4. `PRAGMA foreign_keys = ON` 是第一条语句：SQLite 默认**不**启用外键，忘了这句外键就只是注释。
 */
import type { SqliteDriverPort } from './driver.js'

/** 本文件创建的全部表（含登记表与引用关系表）。 */
export type SqlTableName =
  | 'schema_tables'
  | 'session_groups'
  | 'sessions'
  | 'messages'
  | 'message_blocks'
  | 'message_attachments'
  | 'attachment_meta'
  | 'file_objects'
  | 'attachment_texts'
  | 'drafts'
  | 'settings'
  | 'session_memory'
  | 'app_assets'
  | 'import_jobs'
  | 'migration_journal'
  | 'orders_cache'
  | 'wallet_cache'

export type TableSchemaEntry = {
  readonly table: SqlTableName
  /** 该表的当前结构版本。改列/加约束必须 +1，并补一条迁移；只加索引不用动它。 */
  readonly version: number
  /** 这张表存什么（给下一个人看，不参与运行）。 */
  readonly purpose: string
}

/**
 * 每表版本登记。**新增表必须同时**：在这里登记、在 DDL 里建表、在 `SqlTableName` 里加名字。
 * 三者缺一，`applySqliteSchema` 写登记或仓储读写时会立刻报错（宁可启动就红，也不要半张表上线）。
 */
export const TABLE_SCHEMAS: readonly TableSchemaEntry[] = [
  { table: 'session_groups', version: 1, purpose: '会话分组（原 ID、名称、排序、时间戳）' },
  { table: 'sessions', version: 1, purpose: '会话主体：标题、时间戳、置顶、根消息、分支来源、未知字段 payload' },
  { table: 'messages', version: 1, purpose: '消息：角色、顺序、父子分支、正文、请求快照、usage 投影 + 完整 payload' },
  { table: 'message_blocks', version: 1, purpose: '消息内容块（思考/文本/工具/引用/未知块），按 ordinal 有序' },
  { table: 'message_attachments', version: 1, purpose: '消息 → 附件的引用关系（带顺序），共用引用只存一份元数据' },
  { table: 'attachment_meta', version: 1, purpose: '附件元数据：名称、大小、类别、MIME、serverId、未知字段 payload' },
  { table: 'file_objects', version: 1, purpose: '原件字节：sha256、字节数、MIME、内容（真机应改为原件路径 + 哈希）' },
  { table: 'attachment_texts', version: 1, purpose: '附件解析文本：解析器版本、字符数、解析状态、正文' },
  { table: 'drafts', version: 1, purpose: '草稿：归属（新对话 / 某个会话）、正文、附件' },
  { table: 'settings', version: 1, purpose: '用户设置：key/value + “缺省还是显式”标记' },
  { table: 'session_memory', version: 1, purpose: '会话记忆：(sessionId, memoryKey) 复合隔离的原文与派生摘要' },
  { table: 'app_assets', version: 1, purpose: '应用素材（聊天背景等），按固定 key 存取' },
  { table: 'import_jobs', version: 1, purpose: '导入任务：来源指纹、阶段、计数、校验和、最后完成步骤' },
  { table: 'migration_journal', version: 1, purpose: '迁移日志：尝试 ID、版本区间、阶段、结论、失败原因' },
  { table: 'orders_cache', version: 1, purpose: '订单缓存（服务端投影，按账号隔离，不新增本地权威余额）' },
  { table: 'wallet_cache', version: 1, purpose: '钱包缓存（同上）' },
]

const versionOfTable = (table: SqlTableName): number => {
  const entry = TABLE_SCHEMAS.find((candidate) => candidate.table === table)
  if (entry === undefined) {
    throw new Error(`表 ${table} 没有在 TABLE_SCHEMAS 里登记（新增表必须登记，否则版本演进无从谈起）`)
  }
  return entry.version
}

export const tableSchemaVersion = (table: SqlTableName): number => versionOfTable(table)

/**
 * 「读到/要写一份比本版本更新的数据」——必须失败关闭。
 * 为什么不是「降级读取」：新版本可能把旧字段的含义改了（例如把 pinnedAt 从时间戳改成排序位），
 * 按旧语义解释并再写回去，等于把用户的真实数据改写成另一个故事，且不可逆。
 */
export class UnsupportedSchemaVersionError extends Error {
  readonly table: SqlTableName
  readonly found: number
  readonly supported: number

  constructor(table: SqlTableName, found: number, supported: number) {
    super(`拒绝处理表 ${table}：行 schemaVersion=${found} 高于本版本支持的 ${supported}。未知较新版本必须失败关闭，不能降级读取或覆盖写入`)
    this.name = 'UnsupportedSchemaVersionError'
    this.table = table
    this.found = found
    this.supported = supported
  }
}

export const assertSupportedSchemaVersion = (table: SqlTableName, version: number): void => {
  const supported = versionOfTable(table)
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`表 ${table} 的 schemaVersion 非法：${String(version)}（必须是 >= 1 的整数，说明行被写坏了）`)
  }
  if (version > supported) {
    throw new UnsupportedSchemaVersionError(table, version, supported)
  }
}

/**
 * 建库语句，**按顺序**执行。第一条必须是 `PRAGMA foreign_keys = ON`：
 * SQLite 默认关闭外键，而这套 schema 的完整性（删会话清消息、删消息清块、删附件清原件）
 * 全靠外键动作，漏掉这一句所有 ON DELETE 都只是装饰。
 */
export const SQLITE_SCHEMA_STATEMENTS: readonly string[] = [
  'PRAGMA foreign_keys = ON',

  `CREATE TABLE IF NOT EXISTS schema_tables (
    table_name TEXT NOT NULL PRIMARY KEY,
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0)
  )`,

  `CREATE TABLE IF NOT EXISTS session_groups (
    id TEXT NOT NULL PRIMARY KEY CHECK (length(id) > 0),
    title TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  )`,

  // sessions.payload：除 messages 之外的整份会话对象（保真往返）；具名列是查询/约束投影。
  // 刻意**不**放 group_id / 分支来源列：仓储现在不写它们，加了就是永远 NULL 的死列；
  // 会话分组（session_groups）等 W8-16/17 真正接线时按 schemaVersion+1 迁移补列。
  // 尚未接线的字段（如未来的 groupId）留在 payload 里原样往返，不会丢。
  `CREATE TABLE IF NOT EXISTS sessions (
    id TEXT NOT NULL PRIMARY KEY CHECK (length(id) > 0),
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    pinned_at INTEGER NULL CHECK (pinned_at IS NULL OR pinned_at >= 0),
    root_message_id TEXT NULL,
    message_count INTEGER NOT NULL CHECK (message_count >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    payload TEXT NOT NULL
  )`,

  // 主键是 message_key（= session_id + 分隔符 + id）而不是裸 id：消息 id 只保证**会话内**唯一
  // （IDB 里消息挂在会话对象下，跨会话重名是常态，合同 fixture 就是三个会话共用 id 'u'）。
  // 用复合主键 (session_id, id) 也能表达，但 `parent_key` 的 ON DELETE SET NULL 会把两列一起置空，
  // 连 NOT NULL 的 session_id 都会被抹掉 —— 所以引入单列代理键，父子外键只碰 parent_key 一列。
  `CREATE TABLE IF NOT EXISTS messages (
    message_key TEXT NOT NULL PRIMARY KEY CHECK (length(message_key) > 0),
    id TEXT NOT NULL CHECK (length(id) > 0),
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
    parent_key TEXT NULL REFERENCES messages(message_key) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
    selected_child_id TEXT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    content TEXT NULL,
    status TEXT NULL,
    blocks_count INTEGER NOT NULL CHECK (blocks_count >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    payload TEXT NOT NULL,
    UNIQUE (session_id, id),
    UNIQUE (session_id, ordinal),
    CHECK (role <> 'user' OR content IS NOT NULL),
    CHECK (role <> 'assistant' OR status IS NOT NULL)
  )`,

  // kind 不设枚举 CHECK：未知块类型必须能存下来（C06），枚举会把「未来版本的块」挡在门外。
  `CREATE TABLE IF NOT EXISTS message_blocks (
    message_key TEXT NOT NULL REFERENCES messages(message_key) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    kind TEXT NOT NULL CHECK (length(kind) > 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    payload TEXT NOT NULL,
    PRIMARY KEY (message_key, ordinal)
  )`,

  // 引用关系上冗余 session_id：删会话/换会话原件时要一句 SQL 就能取到「本会话引用过哪些附件」，
  // 而替身（与真机合同）都不该被迫为一个后台清理任务引入 JOIN。
  `CREATE TABLE IF NOT EXISTS message_attachments (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    message_key TEXT NOT NULL REFERENCES messages(message_key) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
    attachment_id TEXT NOT NULL REFERENCES attachment_meta(id) ON DELETE RESTRICT,
    PRIMARY KEY (message_key, ordinal)
  )`,

  `CREATE TABLE IF NOT EXISTS attachment_meta (
    id TEXT NOT NULL PRIMARY KEY CHECK (length(id) > 0),
    name TEXT NOT NULL,
    size INTEGER NOT NULL CHECK (size >= 0),
    is_image INTEGER NOT NULL CHECK (is_image IN (0, 1)),
    mime_type TEXT NOT NULL,
    server_id TEXT NULL,
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    payload TEXT NOT NULL
  )`,

  // 真机上 bytes 会换成一个指向原件文件的路径（08 §5.1「原件路径」）；这里放 BLOB 是为了让
  // 「字节往返 + sha256 + 删除后清理」在 CI 里可验证。切换时只改这一张表，仓储接口不变。
  `CREATE TABLE IF NOT EXISTS file_objects (
    attachment_id TEXT NOT NULL PRIMARY KEY REFERENCES attachment_meta(id) ON DELETE CASCADE,
    sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
    byte_length INTEGER NOT NULL CHECK (byte_length >= 0),
    mime_type TEXT NOT NULL,
    bytes BLOB NOT NULL,
    created_at INTEGER NOT NULL CHECK (created_at >= 0)
  )`,

  `CREATE TABLE IF NOT EXISTS attachment_texts (
    attachment_id TEXT NOT NULL REFERENCES attachment_meta(id) ON DELETE CASCADE,
    parser_version TEXT NOT NULL CHECK (length(parser_version) > 0),
    status TEXT NOT NULL CHECK (status IN ('ok', 'failed', 'skipped')),
    char_count INTEGER NOT NULL CHECK (char_count >= 0),
    content TEXT NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (attachment_id, parser_version),
    CHECK (status <> 'ok' OR content IS NOT NULL)
  )`,

  `CREATE TABLE IF NOT EXISTS drafts (
    draft_key TEXT NOT NULL PRIMARY KEY,
    session_id TEXT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    attachments TEXT NOT NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    CHECK (draft_key = '' OR session_id IS NOT NULL)
  )`,

  // is_default：区分「用户显式选了默认值」与「从没设置过」——两者在 UI 上语义不同（08 第 5.1 节）。
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT NOT NULL PRIMARY KEY CHECK (length(key) > 0),
    value TEXT NOT NULL,
    is_default INTEGER NOT NULL CHECK (is_default IN (0, 1)),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  )`,

  `CREATE TABLE IF NOT EXISTS session_memory (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    memory_key TEXT NOT NULL CHECK (length(memory_key) > 0),
    content TEXT NOT NULL,
    derived_summary TEXT NULL,
    vector BLOB NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (session_id, memory_key)
  )`,

  `CREATE TABLE IF NOT EXISTS app_assets (
    key TEXT NOT NULL PRIMARY KEY CHECK (length(key) > 0),
    bytes BLOB NOT NULL,
    mime_type TEXT NOT NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  )`,

  `CREATE TABLE IF NOT EXISTS import_jobs (
    id TEXT NOT NULL PRIMARY KEY CHECK (length(id) > 0),
    source_fingerprint TEXT NOT NULL CHECK (length(source_fingerprint) > 0),
    phase TEXT NOT NULL CHECK (phase IN ('staging', 'verifying', 'committed', 'failed')),
    session_count INTEGER NOT NULL CHECK (session_count >= 0),
    file_count INTEGER NOT NULL CHECK (file_count >= 0),
    checksum TEXT NOT NULL CHECK (length(checksum) > 0),
    last_completed_step TEXT NULL,
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  )`,

  // 失败必须留下原因：phase='failed' 而 failure 为空 = 事后无法判断为什么失败（08 第 2 步的 journal 要求）。
  `CREATE TABLE IF NOT EXISTS migration_journal (
    attempt_id TEXT NOT NULL PRIMARY KEY CHECK (length(attempt_id) > 0),
    from_version INTEGER NOT NULL CHECK (from_version >= 0),
    to_version INTEGER NOT NULL CHECK (to_version >= 0),
    phase TEXT NOT NULL CHECK (phase IN ('running', 'committed', 'failed')),
    outcome TEXT NOT NULL CHECK (outcome IN ('running', 'succeeded', 'failed')),
    failure TEXT NULL,
    last_completed_step TEXT NULL,
    started_at INTEGER NOT NULL CHECK (started_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    CHECK (to_version >= from_version),
    CHECK (phase <> 'failed' OR failure IS NOT NULL)
  )`,

  // 只缓存服务端投影，按账号隔离；不新增本地权威余额（08 表末一行的硬约束）。
  `CREATE TABLE IF NOT EXISTS orders_cache (
    account_id TEXT NOT NULL CHECK (length(account_id) > 0),
    order_id TEXT NOT NULL CHECK (length(order_id) > 0),
    payload TEXT NOT NULL,
    fetched_at INTEGER NOT NULL CHECK (fetched_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
    PRIMARY KEY (account_id, order_id)
  )`,

  `CREATE TABLE IF NOT EXISTS wallet_cache (
    account_id TEXT NOT NULL PRIMARY KEY CHECK (length(account_id) > 0),
    payload TEXT NOT NULL,
    fetched_at INTEGER NOT NULL CHECK (fetched_at >= 0),
    schema_version INTEGER NOT NULL CHECK (schema_version >= 1)
  )`,

  // 索引：都建在「读会话列表 / 读消息 / 清理孤儿原件」这三条热路径用到的列上。
  'CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions(updated_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, ordinal)',
  'CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(parent_key)',
  'CREATE INDEX IF NOT EXISTS idx_message_attachments_session ON message_attachments(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_message_attachments_attachment ON message_attachments(attachment_id)',
  'CREATE INDEX IF NOT EXISTS idx_attachment_meta_server ON attachment_meta(server_id)',
  'CREATE INDEX IF NOT EXISTS idx_import_jobs_phase ON import_jobs(phase)',
  'CREATE INDEX IF NOT EXISTS idx_migration_journal_phase ON migration_journal(phase)',
]

export type ApplySchemaOptions = {
  /** 时间注入（默认 `Date.now`）；用例注入固定时钟才能断言 schema_tables.updated_at。 */
  readonly now?: () => number
}

/**
 * 建库 + 写版本登记。幂等：DDL 都是 `IF NOT EXISTS`，登记表用 `INSERT OR REPLACE`。
 * 每次启动都跑（真机上还要与 08 §5.2 的迁移流程串起来，那是 W8-16/W8-17 的事）。
 */
export const applySqliteSchema = async (driver: SqliteDriverPort, options: ApplySchemaOptions = {}): Promise<void> => {
  for (const statement of SQLITE_SCHEMA_STATEMENTS) {
    await driver.exec(statement)
  }
  const now = options.now === undefined ? Date.now() : options.now()
  const upsert = await driver.prepare(
    'INSERT OR REPLACE INTO schema_tables (table_name, schema_version, updated_at) VALUES (?, ?, ?)',
  )
  for (const entry of TABLE_SCHEMAS) {
    await upsert.run([entry.table, entry.version, now])
  }
}
