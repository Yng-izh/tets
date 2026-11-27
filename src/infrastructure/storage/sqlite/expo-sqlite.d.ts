/**
 * `expo-sqlite` 的类型垫片（W11-01）—— **只为让仓库根的 `tsc --noEmit` 看得见这个包**。
 *
 * 为什么需要它：`expo-sqlite@58.0.18` 只装在 `apps/mobile/node_modules`（移动端包），
 * 仓库根的 `tsc --noEmit`（include 只有 `src`）解析不到它，`expoSqliteDriver.ts` 一 import 就是 TS2307。
 * 同时**不许**为了让类型过就砍掉真 import：那样驱动就变成「靠调用方注入一切」，等于没有实现。
 * 所以这里只声明驱动真正用到的那几个方法（`openDatabaseAsync` / `execAsync` / `runAsync` /
 * `getAllAsync` / `withTransactionAsync` / `withExclusiveTransactionAsync` / `closeAsync`），
 * 结构口径与 expo-sqlite 58 一致。
 *
 * **什么时候必须删掉本文件**：把根 `src` 纳入 mobile 的类型检查之后（即 `apps/mobile/tsconfig.json`
 * 的 include 一旦包含 `../../src`），那时 `expo-sqlite` 自带类型可见，这份 ambient 声明会和它冲突
 * （同一模块名两处声明），删掉本文件即可，驱动代码不用改。
 */

declare module 'expo-sqlite' {
  /** expo-sqlite 允许绑定的值域（与端口 `SqlValue` 对齐，多了 boolean 是上游口径）。 */
  export type SQLiteBindValue = string | number | null | boolean | Uint8Array

  export type SQLiteRunResult = {
    readonly lastInsertRowId: number
    readonly changes: number
  }

  export type SQLiteDatabase = {
    execAsync(source: string): Promise<void>
    runAsync(source: string, ...params: SQLiteBindValue[]): Promise<SQLiteRunResult>
    getAllAsync<T>(source: string, ...params: SQLiteBindValue[]): Promise<T[]>
    /** 真事务（非排他）：其他异步语句仍可能插进事务中间。 */
    withTransactionAsync(task: () => Promise<void>): Promise<void>
    /** 真事务（排他）：事务期间本连接上的其他语句排队。驱动优先用它。 */
    withExclusiveTransactionAsync(task: (txn: SQLiteDatabase) => Promise<void>): Promise<void>
    closeAsync(): Promise<void>
  }

  export function openDatabaseAsync(name: string): Promise<SQLiteDatabase>
}
