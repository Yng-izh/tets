/**
 * 过渡期门面（Phase 3 存储切片）：`memoryDriver.ts` 的真源已迁到
 * `packages/infrastructure/src/storage/sqlite/memoryDriver.ts`（`sql/` 引擎一并迁入）。
 *
 * 保留本路径只为零改动：现有 9 个用例按 `src/infrastructure/storage/sqlite/memoryDriver.ts` 加载内存 SQL 替身。
 * **生产代码不得 import 本文件** —— `MONO-NO-FAKE-IN-PROD` 把 memoryDriver 判为测试替身；包内公开入口
 * `@jingluo/infrastructure/storage/sqlite` 也刻意不导出它。Phase 5 收口时删除本文件。
 */
export * from '../../../../packages/infrastructure/src/storage/sqlite/memoryDriver.js'
