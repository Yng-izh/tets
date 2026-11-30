/**
 * 内存 SQL 替身：`SqliteDriverPort` 的纯 JS 实现（**不是**真 SQLite，也不假装是）。
 *
 * 它的用途只有一个：让「仓储 × 真约束」这条链路在 CI 里能被合同用例逐条验证。
 * 真机接线（`expo-sqlite` / 原生驱动）属于 W8-16 / W8-17，本文件不引入任何平台依赖。
 *
 * 三件容易被做成 no-op、这里刻意做真的东西：
 *  1. **事务**：`transaction(work)` = BEGIN → work → COMMIT；work 抛错就整体回滚并抛原始错误。
 *     并发调用按发起顺序串行（真 SQLite 只有一个写者），所以「并发两份写谁最后生效」是可复现的。
 *  2. **回滚**：回滚恢复整库快照（表集合、行、索引、延迟外键队列），不存在「删了一半的表」这种中间态。
 *  3. **约束**：主键 / UNIQUE / NOT NULL / CHECK / 外键全在 `sql/engine.ts` 里真的判定，违例抛 `SqliteError`。
 *
 * 与真 SQLite 的已知差异（写在这里，避免下一个人误判「替身跑绿 = 真机没问题」）：
 *  · 无查询优化器：索引被真实维护（写入/更新/删除同步），但 SELECT 仍走全表扫描；
 *  · 强类型：声明 TEXT 的列拒收数字（真 SQLite 会按 affinity 转换）—— 宁可早失败，也不要静默换类型；
 *  · 不支持 JOIN / 聚合 / 子查询 / 触发器 / 视图 / ALTER，遇到抛 `sql-unsupported`；
 *  · 无磁盘：BLOB 在进程内存里，掉电/磁盘满/加密等真机故障面完全没覆盖（NOT_RUN）。
 */
import {
  SqliteError,
  type SqliteDriverPort,
  type SqlParams,
  type SqlRow,
  type SqliteRunResult,
  type SqliteStatement,
  type SqliteTransactionScope,
} from './driver.js'
import { MemorySqliteEngine } from './sql/engine.js'
import { parseSingleStatement, parseSql } from './sql/parser.js'

/** 内存驱动的诊断面：合同用例用它确认「约束/索引/事务真的在工作」，而不是靠看代码判断。 */
export type MemorySqliteDriver = SqliteDriverPort & {
  /** 只读引擎句柄（表清单、列清单、索引条目数）。改动数据必须走端口，不要直接调它。 */
  readonly engine: MemorySqliteEngine
  /** 当前是否处于事务中（回滚后必须为 false，用例据此断言没有残留事务）。 */
  inTransaction(): boolean
}

export const createMemorySqliteDriver = (): MemorySqliteDriver => {
  const engine = new MemorySqliteEngine()
  let closed = false
  /** 串行队列的队尾：`transaction()` 排队执行，保证同一连接上的事务不交错。 */
  let tail: Promise<void> = Promise.resolve()

  const assertOpen = (): void => {
    if (closed) {
      throw new SqliteError('driver-closed', '连接已关闭，不能再执行语句')
    }
  }

  const buildStatement = (sql: string): SqliteStatement => {
    // 解析放在这里（prepare 期）：语法错误在拿到句柄时就暴露，而不是等到某个分支第一次执行才发现。
    const statement = parseSingleStatement(sql)
    const all = async (params: SqlParams = []): Promise<SqlRow[]> => {
      assertOpen()
      if (statement.kind !== 'select') {
        throw new SqliteError('sql-unsupported', 'all()/get() 只能用于 SELECT（写语句用 run()）')
      }
      return engine.selectRows(statement, params)
    }
    return {
      sql,
      run: async (params: SqlParams = []): Promise<SqliteRunResult> => {
        assertOpen()
        return engine.execute(statement, params)
      },
      all,
      get: async (params: SqlParams = []): Promise<SqlRow | undefined> => {
        const rows = await all(params)
        return rows[0]
      },
    }
  }

  const exec = async (sql: string): Promise<void> => {
    assertOpen()
    for (const statement of parseSql(sql)) {
      engine.execute(statement, [])
    }
  }

  const prepare = async (sql: string): Promise<SqliteStatement> => {
    assertOpen()
    return buildStatement(sql)
  }

  const transaction = async <T>(work: (tx: SqliteTransactionScope) => Promise<T>): Promise<T> => {
    assertOpen()
    const run = async (): Promise<T> => {
      engine.execute({ kind: 'begin' }, [])
      const scope: SqliteTransactionScope = {
        exec: async (sql: string): Promise<void> => {
          for (const statement of parseSql(sql)) {
            engine.execute(statement, [])
          }
        },
        prepare: async (sql: string): Promise<SqliteStatement> => buildStatement(sql),
      }
      try {
        const result = await work(scope)
        engine.execute({ kind: 'commit' }, [])
        return result
      } catch (error) {
        // 回滚失败不应该把原始错误盖掉：调用方要知道的是「为什么失败」。
        if (engine.inTransaction) {
          engine.execute({ kind: 'rollback' }, [])
        }
        throw error
      }
    }
    const previous = tail
    let release: () => void = () => undefined
    tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await run()
    } finally {
      release()
    }
  }

  const close = async (): Promise<void> => {
    closed = true
    engine.close()
  }

  return {
    engine,
    exec,
    prepare,
    transaction,
    close,
    inTransaction: () => engine.inTransaction,
  }
}
