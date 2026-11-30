/**
 * `@jingluo/infrastructure/storage/sqlite` 的公开入口（Phase 3 存储切片）。
 *
 * 已落在本包的真源：
 *   · `driver.ts`                     —— `SqliteDriverPort` 端口形状 + `SqliteError` / `isSqliteError`（零平台代码）
 *   · `memoryDriver.ts`               —— 内存 SQL 替身（**本入口不导出**：`MONO-NO-FAKE-IN-PROD` 把
 *                                        memoryDriver 判为测试替身，包内公开入口不许把它带给生产代码；
 *                                        用例继续走旧门面 `src/infrastructure/storage/sqlite/memoryDriver.ts`）
 *   · `sql/{lexer,parser,ast,engine}.ts` —— 内存替身内部的 SQL 子集（内部实现，不经本文件导出）
 *
 * **还留在根 `src/infrastructure/storage/sqlite/` 的三块**（迁移被既有断言/口径钉住，详见
 * `docs/architecture/FILE-STORAGE-DECOUPLE-PLAN.md` Phase 3 与本次 P3-S 报告的「未切断」一节）：
 *   · `schema.ts`          —— 用例 `w14-08-branch-column` 直接读它的源码断言「PRAGMA foreign_keys 必须是
 *                             建库语句数组的第一条」，门面化会当场变红；搬走前必须先改那条用例。
 *   · `repository.ts`      —— 依赖 `src/services/chat/storage/integrity.ts` 的 `StorageIntegrityError`
 *                              类对象（用例 `contract-c10-tri-storage-parity` 用 `instanceof` 钉「三方同一个类」），
 *                              `@jingluo/contracts/storage` 目前没有等价物；硬塞一份同名类 = 三方不一致。
 *   · `expoSqliteDriver.ts` —— 依赖 `src/infrastructure/storage/bridgeMigration/types.ts` 的
 *                              `BRIDGE_TARGET_SCHEMA_VERSION`（该目录不属本切片）；`expo-sqlite.d.ts` 垫片同理
 *                              被 `w11-01` 的「垫片仍在根 src」断言钉住。
 */
export * from './driver.js'

/**
 * 单调 revision（P0-05 复审）：**所有核心写入共用的写入序号**，用于「备份采集期间有没有变」的判据。
 * 放在这里而不是新开一个 `./storage/revision` 子路径：它本来就是驱动端口上的一层包装
 * （`createRevisionStore({ driver }).driver`），跟着驱动入口走，调用方不必多记一个子路径。
 */
export * from '../revision.js'
