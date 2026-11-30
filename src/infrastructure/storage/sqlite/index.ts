/**
 * `src/infrastructure/storage/sqlite` 的公开入口（W11-01 补，Phase 3 改为门面）。
 *
 * 装配层从这里拿：端口形状（`driver.ts`）、schema（`schema.ts`）、仓储（`repository.ts`）、
 * 两个驱动实现（`memoryDriver.ts` / `expoSqliteDriver.ts`）。
 *
 * **注意打包边界**：`expoSqliteDriver.ts` 静态 import 了 `expo-sqlite`（原生包）。
 * 只有移动端（Expo）装配层可以经本文件引用它；Web（Capacitor）侧请直接 import 具体实现文件
 * （`./memoryDriver.js` 等），不要把原生包拖进 Web 包 —— 进了就是打包期解析失败。
 * 本条是接线约定，不是运行时检查：本文件目前没有任何调用方（真机接线属 W11 后续 / W8-16/17）。
 *
 * **Phase 3 存储切片之后**：`driver`（真源在 `packages/infrastructure/src/storage/sqlite/driver.ts`）
 * 与 `memoryDriver` 走包内真源；`schema` / `repository` / `expoSqliteDriver` 仍留在本目录，
 * 因为各自的迁移被既有断言钉住（原因逐条写在包内 `storage/sqlite/index.ts` 的文件头）。
 */
export * from '../../../../packages/infrastructure/src/storage/sqlite/index.js'
export * from './schema.js'
export * from './repository.js'
export * from './memoryDriver.js'
export * from './expoSqliteDriver.js'
