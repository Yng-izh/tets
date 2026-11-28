/**
 * `SqliteDriverPort` → `SqlExecutorPort` 的最小适配（W14-01）。
 *
 * 为什么需要这一层：`features/memory` 的 SQL 驱动端口是「一句 SQL + 位置参数」的窄面
 * （`exec` / `query`），而 W13 的 `infrastructure/storage/sqlite` 给的是
 * 「prepare → statement.run/all」的驱动端口。两边形状不同，**不改任何一边**，
 * 在这里翻译一次，于是 memory 的派生存储能落在同一条真连接上。
 *
 * 两条纪律：
 *   · 参数一律按位置绑定（`?`）；不做命名参数，避免多一套绑定规则；
 *   · **不吞错**：驱动抛什么就抛什么（开库失败 / 约束冲突不能被当成「没有数据」）。
 */
import type { SqlParams, SqliteDriverPort } from '../../../../../src/infrastructure/storage/sqlite/driver.js'
import type { SqlExecutorPort } from '../../../../../src/features/memory/index.js'

const toParams = (params: readonly unknown[] | undefined): SqlParams =>
  (params ?? []) as unknown as SqlParams

export const createSqlExecutor = (driver: SqliteDriverPort): SqlExecutorPort => ({
  exec: async (sql, params) => {
    const statement = await driver.prepare(sql)
    await statement.run(toParams(params))
  },
  query: async <T,>(sql: string, params?: readonly unknown[]): Promise<readonly T[]> => {
    const statement = await driver.prepare(sql)
    return (await statement.all(toParams(params))) as unknown as readonly T[]
  },
  transaction: async <T,>(work: () => Promise<T>): Promise<T> => driver.transaction(() => work()),
})
