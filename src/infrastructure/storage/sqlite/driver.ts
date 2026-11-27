/**
 * SQLite 驱动端口（08 §5.1）—— **只有形状，没有平台实现**。
 *
 * 为什么端口单独一个文件：真机接线（`expo-sqlite` / `@op-engineering/op-sqlite`）属于 W8-16/W8-17，
 * 本包不可能在 CI 里跑真 SQLite；但「仓储代码必须能在没有真机的情况下被合同用例逐条验证」这件事
 * 必须现在就成立。所以这里只冻结三件事：值域（`SqlValue`）、执行面（`exec`/`prepare`/`transaction`/`close`）、
 * 失败面（`SqliteError` 的 code）。真机驱动照这份形状实现即可，仓储一行不用改。
 *
 * 刻意**不**出现在端口里的东西（做了就是给未来埋坑）：
 *  · 没有 `open()`：连接生命周期由调用方持有（真机上还要处理 app 前后台、磁盘满、加密密钥），
 *    端口只接受「已经打开的连接」。
 *  · 没有 query builder / ORM：参数化 SQL 是 08 §5.1 的硬要求，绕过它就没有注入防线可言。
 *  · 没有静默兜底：所有失败都是抛 `SqliteError`，不存在「返回空数组当没查到」的降级路径（数据安全优先）。
 */

/**
 * 允许绑定/返回的值。
 * 为什么没有 boolean / Date / Blob：SQLite 没有这两种类型 —— 布尔存 0/1（`CHECK (x IN (0, 1))` 兜住），
 * 时间存毫秒整数，字节存 BLOB（`Uint8Array`）。类型在端口上就对齐，仓储层不需要猜。
 */
export type SqlValue = string | number | null | Uint8Array

/** 位置参数（`?` 顺序绑定）。命名参数不提供：多一套绑定规则就多一处「绑定错位」的静默风险。 */
export type SqlParams = readonly SqlValue[]

/** 一行的列名 → 值。列名来自 SQL 里的标识符，值域与绑定值一致。 */
export type SqlRow = Readonly<Record<string, SqlValue>>

export type SqliteRunResult = {
  /** 受影响的函数（INSERT/UPDATE/DELETE）。SELECT 恒为 0。 */
  readonly changes: number
  /** 最近一次 INSERT 的行号；没有插入过就是 0（与 SQLite 的 last_insert_rowid 一致）。 */
  readonly lastInsertRowId: number
}

export type SqliteStatement = {
  /** 原始 SQL，便于报错时定位是哪条语句炸的。 */
  readonly sql: string
  run(params?: SqlParams): Promise<SqliteRunResult>
  all(params?: SqlParams): Promise<SqlRow[]>
  get(params?: SqlParams): Promise<SqlRow | undefined>
}

/**
 * 事务内可用的句柄：与驱动同形，但**没有** `transaction()` 与 `close()`
 * （不允许嵌套事务，也不允许在事务中途关连接 —— 这两件事在真机上分别对应
 *  savepoint 语义丢失与「半个事务的写入凭空消失」）。
 */
export type SqliteTransactionScope = {
  exec(sql: string): Promise<void>
  prepare(sql: string): Promise<SqliteStatement>
}

/**
 * 驱动端口。`transaction(work)` 的合同：
 *  · `work` 正常返回 → 提交；
 *  · `work` 抛错 → **整体回滚**，原始错误原样抛出（不允许吞掉或替换成「已回滚」）；
 *  · 同一连接上的事务串行执行（真 SQLite 只有一个写者），不允许并发交错写。
 */
export type SqliteDriverPort = {
  exec(sql: string): Promise<void>
  prepare(sql: string): Promise<SqliteStatement>
  transaction<T>(work: (tx: SqliteTransactionScope) => Promise<T>): Promise<T>
  close(): Promise<void>
}

/**
 * 失败分类。分成 code 而不是靠 message 匹配：用例要断言「哪一种失败」
 * （外键违例 vs 未知较新 schemaVersion），靠字符串匹配的断言过一版就会漂。
 */
export type SqliteErrorCode =
  | 'bind-invalid'
  | 'constraint-check'
  | 'constraint-foreign-key'
  | 'constraint-not-null'
  | 'constraint-primary-key'
  | 'constraint-unique'
  | 'driver-closed'
  | 'sql-unsupported'
  | 'state-transaction'

export class SqliteError extends Error {
  readonly code: SqliteErrorCode

  constructor(code: SqliteErrorCode, detail: string) {
    super(`${code}: ${detail}`)
    this.name = 'SqliteError'
    this.code = code
  }
}

/** 守卫：`isSqliteError(error, 'constraint-foreign-key')`。缩小类型后调用方可安全读 code。 */
export const isSqliteError = (error: unknown, code?: SqliteErrorCode): error is SqliteError =>
  error instanceof SqliteError && (code === undefined || error.code === code)
