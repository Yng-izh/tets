/**
 * 单调 revision（P0-05 复审第 1 条）：**所有核心写入共用的一个递增记号**。
 *
 * ── 为什么不能再拿 `PRAGMA data_version` + 各表最新时间戳判「备份期间有没有变」 ──────────────
 * 旧判据是两半拼起来的：`PRAGMA data_version`（只反映**别的连接**的提交）+ 六张表的
 * `MAX(时间戳)`（`ORDER BY <ts> DESC LIMIT 1`）。它有三处**结构性**漏洞，不是调参能补的：
 *   1. **同一连接内的写入不改变 `data_version`**。本机 app 只有一个连接，改标题、写草稿、
 *      删会话全部走它 —— 关键的那一半判据对「本进程的写入」整个失灵；
 *   2. **删掉非最新行不改变最新时间戳**。`messages` 里删一条中间消息、`attachments` 里删一条
 *      旧附件，`ORDER BY created_at DESC LIMIT 1` 读到的还是同一行 ⇒ 判据说「没变」，
 *      而快照已经跨在删除前后两侧；
 *   3. **原地部分更新（不改时间戳列）也不改变最新时间戳**，同理漏判。此外旧判据只点了六张表，
 *      `message_blocks` / `message_attachments` / `attachment_meta` / `file_objects` /
 *      `attachment_texts`（附件三表 + 原件表）根本没在采集点里 —— 附件写入可以在「判据不变」的
 *      情况下发生。
 *
 * ── 现在的机制：一张 `revision` 表 + 写入在**端口层**统一记一次 ────────────────────────
 *   · 存储：单行表 `revision (id = 1, value INTEGER NOT NULL)`，`value` 只增不减，落库（跨重启不归零）；
 *   · 递增：`bumpIn(scope)` 在**同一个事务/同一个连接**里先读后写（`INSERT OR REPLACE ... value + 1`）。
 *     仓内 SQL 引擎（`storage/sqlite/sql`）没有聚合也不支持 `SET value = value + 1` 这类表达式，
 *     所以自增在 JS 里算、再单条写回；代价是每次写入多两条语句 —— 换来的是「不需要改任何仓储代码、
 *     也不依赖时间戳/行数这类会被漏掉的代理量」；
 *   · 覆盖面：`wrap(driver)` 把 `SqliteDriverPort` 包一层，凡是经它下发的 `INSERT / UPDATE /
 *     DELETE / REPLACE`（含 `exec()`、`prepare().run()`、事务内 `tx.exec()` / `tx.prepare().run()`）
 *     都先 bump 再执行。**按语句判、不按表判**，所以新增表/新建索引都不需要回来登记，
 *     也就不存在「某张附件相关表忘了加进采集点」这种第二次踩坑。
 *   · 为什么 bump 在写之前：写成功了但进程在 bump 之前被杀，会漏掉一次「变了」——那是**不安全**的方向
 *     （快照可能撕裂却判成稳定）。反过来多记一次只会让采集多跑一轮。安全方向优先。
 *
 * ── 边界（不假装覆盖）────────────────────────────────────────────────────────────
 *   · 这个包装器只看得见**经它**下发的写入。同进程里如果有人在拿到 `input.driver` 之后
 *     绕过包装器直接写库，revision 会漏记 —— 所以装配层只把包装后的 `driver` 交给各 feature，
 *     原始驱动只保留给 `revision.read()` 这类读口用；
 *   · **进程外**（另一个连接 / 另一个进程）写入没有经过这里，`read()` 因此仍把
 *     `PRAGMA data_version` 拼在返回值后面当**补充信号**（真 SQLite 上它反映别的连接的提交；
 *     内存替身没有这条 PRAGMA，如实记 `no-pragma`，不编数字顶上）。它是补充，不是主判据：
 *     主判据是 revision 本身，两者任何一半变了都判「采集期间有写入」。
 */
import type {
  SqliteDriverPort,
  SqliteRunResult,
  SqliteStatement,
  SqliteTransactionScope,
} from './sqlite/driver.js'

/** revision 表名（单行表，`id` 恒为 1）。 */
export const REVISION_TABLE = 'revision'

/** revision 行的主键（只有这一行；业务代码不得删它 —— 删了下次 bump 会从 1 重新数）。 */
export const REVISION_ROW_ID = 1

/**
 * 是否「改数据」的语句：只认 `INSERT / UPDATE / DELETE / REPLACE`。
 * DDL（`CREATE` / `ALTER` / `PRAGMA` / 事务控制）不算 —— 建表不改变**已有数据**的内容，
 * 而 revision 的用途恰恰是「数据内容有没有变」。
 */
const isWriteStatement = (sql: string): boolean =>
  /^[\s(]*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)

/** 读一行 → 单调整数（读不到 / 形状不认识 ⇒ 从 0 起算，绝不抛「读不懂就当没变」）。 */
const readCounter = async (
  scope: { prepare(sql: string): Promise<SqliteStatement> },
): Promise<number> => {
  const statement = await scope.prepare(`SELECT value FROM ${REVISION_TABLE} WHERE id = ?`)
  const rows = await statement.all([REVISION_ROW_ID])
  const raw = rows[0]?.value
  const value = typeof raw === 'number' ? raw : Number(raw ?? 0)
  return Number.isFinite(value) ? value : 0
}

/** 在给定作用域（驱动本身 / 事务句柄）里把 revision +1 并落库。 */
const bumpIn = async (scope: { prepare(sql: string): Promise<SqliteStatement> }): Promise<void> => {
  const next = (await readCounter(scope)) + 1
  const statement = await scope.prepare(
    `INSERT OR REPLACE INTO ${REVISION_TABLE} (id, value) VALUES (?, ?)`,
  )
  await statement.run([REVISION_ROW_ID, next])
}

/** 写语句句柄：`run()` 之前先记一次 revision（读语句句柄原样透传）。 */
const wrapStatement = (
  statement: SqliteStatement,
  bump: () => Promise<void>,
): SqliteStatement => ({
  sql: statement.sql,
  all: (params) => statement.all(params),
  get: (params) => statement.get(params),
  run: async (params): Promise<SqliteRunResult> => {
    await bump()
    return statement.run(params)
  },
})

export type RevisionStore = {
  /**
   * 包装后的驱动：**装配层必须把它（而不是原始驱动）交给各 feature**，
   * 否则那条写入路径不计入 revision。
   */
  readonly driver: SqliteDriverPort
  /** 建表（幂等；`CREATE TABLE IF NOT EXISTS`，第二次调用下发 0 条 DDL）。 */
  ensure(): Promise<void>
  /**
   * 读当前 revision（字符串形状 `<值>|<data_version>`，比较用等值即可）。
   * 采集前读一次、采集后读一次：不相等 ⇒ 采集期间有写入 ⇒ 重采（上限后 `stale` 失败关闭）。
   */
  read(): Promise<string>
  /** 手工记一次（幂等写；重启后的对账 / 迁移收口用）。 */
  bump(): Promise<void>
  /** 原始驱动（只给读口 / 需要绕开计数的诊断用，正常写入一律走 {@link RevisionStore.driver}）。 */
  readonly raw: SqliteDriverPort
}

/**
 * 造一个 revision 计数器（表 + 写入拦截）。**同一个库只造一个**：
 * 两个包装器各自计数会让「一次写入记两次」，虽然仍然单调，但会让采集期间的重采次数虚高。
 */
export const createRevisionStore = (input: { readonly driver: SqliteDriverPort }): RevisionStore => {
  const raw = input.driver
  let ensureOnce: Promise<void> | null = null

  const ensure = (): Promise<void> => {
    if (ensureOnce === null) {
      ensureOnce = raw
        .exec(
          `CREATE TABLE IF NOT EXISTS ${REVISION_TABLE} (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)`,
        )
        .catch((error: unknown) => {
          // 建表失败不能缓存成「已完成」：下一次读写要重试，也别把失败伪装成成功。
          ensureOnce = null
          throw error
        })
    }
    return ensureOnce
  }

  /** 补充信号：别的连接提交过 ⇒ 真 SQLite 上这个值会变（同连接写入**不会**，所以它单独不够）。 */
  const readDataVersion = async (): Promise<string> => {
    try {
      const statement = await raw.prepare('PRAGMA data_version')
      const rows = await statement.all([])
      const row = (rows[0] ?? {}) as Record<string, unknown>
      const first = Object.values(row)[0]
      return typeof first === 'number' && Number.isFinite(first) ? String(first) : 'no-data'
    } catch {
      // 内存替身 / 老宿主没有这条 PRAGMA：如实记，不编一个数字顶上。
      return 'no-pragma'
    }
  }

  const driver: SqliteDriverPort = {
    exec: async (sql: string): Promise<void> => {
      await ensure()
      if (isWriteStatement(sql)) {
        await bumpIn(raw)
      }
      return raw.exec(sql)
    },
    prepare: async (sql: string): Promise<SqliteStatement> => {
      await ensure()
      const statement = await raw.prepare(sql)
      return isWriteStatement(sql) ? wrapStatement(statement, () => bumpIn(raw)) : statement
    },
    transaction: async <T>(work: (tx: SqliteTransactionScope) => Promise<T>): Promise<T> => {
      // 建表必须在事务之外做完：在事务里建表会把「第一次写入」变成一条 DDL+写入的混合事务，
      // 回滚时连表一起没了，下一次 bump 又会撞「表不存在」。
      await ensure()
      return raw.transaction(async (tx) => {
        const scope: SqliteTransactionScope = {
          exec: async (sql: string): Promise<void> => {
            if (isWriteStatement(sql)) {
              await bumpIn(tx)
            }
            return tx.exec(sql)
          },
          prepare: async (sql: string): Promise<SqliteStatement> => {
            const statement = await tx.prepare(sql)
            return isWriteStatement(sql) ? wrapStatement(statement, () => bumpIn(tx)) : statement
          },
        }
        return work(scope)
      })
    },
    close: () => raw.close(),
  }

  return {
    driver,
    raw,
    ensure,
    bump: async () => {
      await ensure()
      await bumpIn(raw)
    },
    read: async () => {
      await ensure()
      const value = await readCounter(raw)
      return `${value}|${await readDataVersion()}`
    },
  }
}
