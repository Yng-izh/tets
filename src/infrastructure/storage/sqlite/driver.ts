/**
 * 过渡期门面（Phase 3 存储切片）：`driver.ts` 的真源已迁到
 * `packages/infrastructure/src/storage/sqlite/driver.ts`（`@jingluo/infrastructure/storage/sqlite`）。
 *
 * 保留本路径只为零改动（`repository.ts` / `memoryDriver.ts` / `expoSqliteDriver.ts` 与用例继续按老路径 import）；
 * 本文件不再持有任何实现。包内那一份是**唯一**定义 —— 门面只是 `export *`，`SqliteError` 的类对象仍是同一个。
 */
export * from '../../../../packages/infrastructure/src/storage/sqlite/driver.js'
