/**
 * expo-sqlite 驱动（W11-01）：`SqliteDriverPort` 的**生产实现**，仓储一行不用改。
 *
 * W8-11 只冻结了端口形状 + 一个真约束的内存替身，真机上一张表都没建过。本文件把端口接到真
 * `expo-sqlite`（SQLite 3）上。四条「写错就静默出错」的地方刻意显式：
 *
 *  1. **外键真的开**：SQLite 默认 `foreign_keys=OFF`，而 `PRAGMA` 只作用于当前连接 —— 打开就设**并读回校验**；
 *     设不上就抛，绝不带着关闭的外键继续跑（那会让 schema 里所有 `ON DELETE` 变成注释）。
 *  2. **WAL 真的生效**：`journal_mode` 是持久化属性，但内存库 / 只读盘会退回 `delete` / `memory`；
 *     读回不是 `wal` 就抛 —— 「以为在 WAL 上其实不在」只在掉电那一刻暴露。
 *  3. **user_version 只认既有口径**：值取自 `BRIDGE_TARGET_SCHEMA_VERSION`（08 §5.2 桥接迁移里
 *     「SQLite 侧目标 schema 版本」，全仓唯一的**库级**版本口径），本文件不发明版本号。
 *     库里已标记**更高**版本 = 未知的更新数据 → 放弃打开（不降级、不覆盖写）。
 *  4. **事务用 expo-sqlite 的真事务 API**：优先 `withExclusiveTransactionAsync`，其次 `withTransactionAsync`；
 *     两者都没有就**抛**。绝不 `async (run) => run()` 冒充 —— 那种写法没有 BEGIN/ROLLBACK，
 *     失败时会留下半次写入，而这正是仓储层唯一指望驱动兜底的事。
 *
 * 可测试性（硬要求）：`expo-sqlite` 的 import 全仓只出现在本文件，且句柄一律经注入的
 * `openDatabase` 工厂拿。单测注入假模块即可断言「发了哪些 SQL / 绑了哪些参数 / 回滚有没有被调用」，
 * 不需要原生运行时，也不会把「替身跑绿」当成「真机通过」。
 *
 * 未做的（写在这里，避免下一任误判）：没有真机 / 模拟器证据（本包跑不了原生 SQLite）；
 * 没有 `busy_timeout`、没有加密、没有 `prepareAsync` 的语句级复用（见报告「已知风险」）。
 */
import * as expoSQLite from 'expo-sqlite'

import { BRIDGE_TARGET_SCHEMA_VERSION } from '../bridgeMigration/types.js'
import {
  SqliteError,
  type SqlParams,
  type SqliteDriverPort,
  type SqliteRunResult,
  type SqlRow,
  type SqliteStatement,
  type SqliteTransactionScope,
  type SqlValue,
} from './driver.js'

/**
 * 写进 `PRAGMA user_version` 的库级版本。
 *
 * 为什么是这个常量：仓库里**只有** `BRIDGE_TARGET_SCHEMA_VERSION` 表达「SQLite 库整体是第几版」；
 * 每表版本是另一套（`schema_tables` / `TABLE_SCHEMAS`，当前全为 1），不能拿来当库级版本。
 * 本文件不新增版本数值：要升级得先改那份口径。
 */
export const SQLITE_DRIVER_USER_VERSION: number = BRIDGE_TARGET_SCHEMA_VERSION

/** 打开阶段在哪一步失败。运行期 SQL 失败不用它（原样抛调用方的错误，端口合同如此）。 */
export type ExpoSqliteOpenStage = 'open' | 'pragma' | 'verify'

/**
 * 打开失败：**不返回半可用连接**。
 * 分 stage 而不是靠 message 匹配 —— 用例要断言「是打开失败还是 PRAGMA 没生效」。
 */
export class ExpoSqliteOpenError extends Error {
  readonly stage: ExpoSqliteOpenStage

  constructor(stage: ExpoSqliteOpenStage, detail: string) {
    super(`expo-sqlite 打开失败（${stage}）：${detail}`)
    this.name = 'ExpoSqliteOpenError'
    this.stage = stage
  }
}

/**
 * 驱动真正用到的 expo-sqlite 句柄面（结构最小集）。
 *
 * `getAllAsync` 故意返回 `unknown[]`：列值域由 SQLite 决定，转成 `SqlRow` 的**唯一**一处在这里，
 * 别在端口上假装「返回的就是 SqlRow」。
 */
export type ExpoSqliteHandle = {
  execAsync(source: string): Promise<void>
  runAsync(
    source: string,
    ...params: SqlValue[]
  ): Promise<{ readonly lastInsertRowId: number; readonly changes: number }>
  getAllAsync(source: string, ...params: SqlValue[]): Promise<unknown[]>
  /** 真事务（排他）：事务期间本连接上的其他语句进不来。有就用它。 */
  withExclusiveTransactionAsync?(task: (txn: unknown) => Promise<void>): Promise<void>
  /** 真事务（非排他）：没有排他版时的退路。**不是**「有没有都行」——两者都没有就拒绝工作。 */
  withTransactionAsync?(task: () => Promise<void>): Promise<void>
  closeAsync(): Promise<void>
}

/** 打开工厂：生产缺省用 expo-sqlite 的 `openDatabaseAsync`；单测注入假模块。 */
export type OpenExpoSqliteDatabase = (databaseName: string) => Promise<ExpoSqliteHandle>

export type ExpoSqliteDriverOptions = {
  /** 数据库文件名（app 沙箱内）。**没有默认值**：文件名叫什么属于接线决策，驱动不猜。 */
  readonly databaseName: string
  /** 注入点（单测用）。缺省 = 真 `expo-sqlite`。 */
  readonly openDatabase?: OpenExpoSqliteDatabase
}

/** 打开时要发的三条 PRAGMA，**顺序即语义**（先定日志模式，再开外键，最后写版本）。 */
const openPragmas = (userVersion: number): readonly string[] => [
  'PRAGMA journal_mode = WAL',
  'PRAGMA foreign_keys = ON',
  `PRAGMA user_version = ${userVersion}`,
]

/** 句柄必须有的方法：缺一个就等于拿到半个连接，直接拒绝。 */
const REQUIRED_HANDLE_METHODS = ['execAsync', 'runAsync', 'getAllAsync', 'closeAsync'] as const

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** PRAGMA 的第一列（不依赖列名的字母大小写：真 SQLite 与替身返回的列名不保证一致）。 */
const firstColumn = (rows: readonly unknown[]): unknown => {
  const first = rows[0]
  if (first === null || typeof first !== 'object') {
    return undefined
  }
  return Object.values(first as Record<string, unknown>)[0]
}

/**
 * 打开连接 → 设 PRAGMA 并读回校验 → 返回端口实现。
 *
 * 任何一步失败都**抛**（`ExpoSqliteOpenError`），调用方拿不到实例：没有「先返回个能用的，回头再修」。
 */
export const createExpoSqliteDriver = async (options: ExpoSqliteDriverOptions): Promise<SqliteDriverPort> => {
  const open = options.openDatabase ?? ((databaseName: string) => expoSQLite.openDatabaseAsync(databaseName))

  let db: ExpoSqliteHandle
  try {
    db = await open(options.databaseName)
  } catch (error) {
    throw new ExpoSqliteOpenError('open', `打开 ${options.databaseName} 失败：${describeError(error)}`)
  }

  const missing = REQUIRED_HANDLE_METHODS.filter(
    (name) => typeof (db as unknown as Record<string, unknown>)[name] !== 'function',
  )
  if (missing.length > 0) {
    throw new ExpoSqliteOpenError('open', `句柄缺少方法 ${missing.join(' / ')}：不是可用的 expo-sqlite 数据库`)
  }

  const target = SQLITE_DRIVER_USER_VERSION

  const readPragma = async (sql: string): Promise<unknown> => {
    try {
      return firstColumn(await db.getAllAsync(sql))
    } catch (error) {
      throw new ExpoSqliteOpenError('verify', `读回 ${sql} 失败：${describeError(error)}`)
    }
  }

  // 版本先读后写：库已被更新版本标记过就放弃打开 —— 覆盖写等于把新数据静默改写成旧语义（C02）。
  const existingVersion = await readPragma('PRAGMA user_version')
  if (typeof existingVersion !== 'number' || !Number.isInteger(existingVersion) || existingVersion < 0) {
    throw new ExpoSqliteOpenError('verify', `PRAGMA user_version 读回非法值 ${String(existingVersion)}`)
  }
  if (existingVersion > target) {
    throw new ExpoSqliteOpenError(
      'verify',
      `库里 user_version=${existingVersion} 高于本版本支持的 ${target}：未知较新库必须失败关闭，不降级、不覆盖写`,
    )
  }

  for (const statement of openPragmas(target)) {
    try {
      await db.execAsync(statement)
    } catch (error) {
      throw new ExpoSqliteOpenError('pragma', `${statement} 执行失败：${describeError(error)}`)
    }
  }

  const journalMode = await readPragma('PRAGMA journal_mode')
  if (typeof journalMode !== 'string' || journalMode.toLowerCase() !== 'wal') {
    throw new ExpoSqliteOpenError('verify', `journal_mode 读回 ${String(journalMode)}，期望 wal`)
  }
  const foreignKeys = await readPragma('PRAGMA foreign_keys')
  if (typeof foreignKeys !== 'number' || foreignKeys !== 1) {
    throw new ExpoSqliteOpenError('verify', `foreign_keys 读回 ${String(foreignKeys)}，期望 1`)
  }
  const appliedVersion = await readPragma('PRAGMA user_version')
  if (appliedVersion !== target) {
    throw new ExpoSqliteOpenError('verify', `user_version 写后读回 ${String(appliedVersion)}，期望 ${target}`)
  }

  let closed = false
  /** 事务串行队列的队尾：真 SQLite 只有一个写者，同一连接上的两个事务不许交错。 */
  let tail: Promise<void> = Promise.resolve()

  const assertOpen = (): void => {
    if (closed) {
      throw new SqliteError('driver-closed', '连接已关闭，不能再执行语句')
    }
  }

  const buildStatement = (sql: string): SqliteStatement => {
    // expo-sqlite 的 `runAsync` / `getAllAsync` 内部就是「prepare → bind → step → finalize」，
    // 参数走绑定而不是拼串（注入防线在驱动这一层就成立）。这里不自己缓存语句句柄：
    // 端口上的 `SqliteStatement` 没有 finalize，缓存原生句柄等于把它泄露到 close()。
    const select = async (params: SqlParams): Promise<SqlRow[]> => {
      assertOpen()
      const rows = await db.getAllAsync(sql, ...params)
      return rows as SqlRow[]
    }
    const run = async (params: SqlParams = []): Promise<SqliteRunResult> => {
      assertOpen()
      const result = await db.runAsync(sql, ...params)
      return { changes: result.changes, lastInsertRowId: result.lastInsertRowId }
    }
    return {
      sql,
      run,
      all: async (params: SqlParams = []): Promise<SqlRow[]> => select(params),
      get: async (params: SqlParams = []): Promise<SqlRow | undefined> => {
        const rows = await select(params)
        return rows[0]
      },
    }
  }

  const exec = async (sql: string): Promise<void> => {
    assertOpen()
    await db.execAsync(sql)
  }

  const prepare = async (sql: string): Promise<SqliteStatement> => {
    assertOpen()
    return buildStatement(sql)
  }

  const transaction = async <T>(work: (tx: SqliteTransactionScope) => Promise<T>): Promise<T> => {
    assertOpen()
    const runWork = async (): Promise<T> => {
      const scope: SqliteTransactionScope = {
        exec: async (sql: string): Promise<void> => {
          assertOpen()
          await db.execAsync(sql)
        },
        prepare: async (sql: string): Promise<SqliteStatement> => {
          assertOpen()
          return buildStatement(sql)
        },
      }
      /** 回调是否真的被执行过：事务 API 若「只调了一下就返回」，下面的检查会把它当失败而不是静默成功。 */
      let executed = false
      let value: T | undefined
      const task = async (): Promise<void> => {
        value = await work(scope)
        executed = true
      }
      if (typeof db.withExclusiveTransactionAsync === 'function') {
        await db.withExclusiveTransactionAsync(async () => {
          await task()
        })
      } else if (typeof db.withTransactionAsync === 'function') {
        await db.withTransactionAsync(task)
      } else {
        throw new SqliteError(
          'sql-unsupported',
          'expo-sqlite 句柄没有真事务 API（withExclusiveTransactionAsync / withTransactionAsync 都缺），拒绝用直通写法冒充事务',
        )
      }
      if (!executed) {
        throw new SqliteError('state-transaction', '事务 API 没有执行回调就返回了：视为失败，不假定提交成功')
      }
      return value as T
    }

    const previous = tail
    let release: () => void = () => undefined
    tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await runWork()
    } finally {
      release()
    }
  }

  const close = async (): Promise<void> => {
    if (closed) {
      return
    }
    closed = true
    await db.closeAsync()
  }

  return { exec, prepare, transaction, close }
}
