/**
 * `src/infrastructure/storage/sqlite` 的公开入口（W11-01 补）。
 *
 * 装配层从这里拿：端口形状（`driver.ts`）、schema（`schema.ts`）、仓储（`repository.ts`）、
 * 两个驱动实现（`memoryDriver.ts` / `expoSqliteDriver.ts`）。
 *
 * **注意打包边界**：`expoSqliteDriver.ts` 静态 import 了 `expo-sqlite`（原生包）。
 * 只有移动端（Expo）装配层可以经本文件引用它；Web（Capacitor）侧请直接 import 具体实现文件
 * （`./memoryDriver.js` 等），不要把原生包拖进 Web 包 —— 进了就是打包期解析失败。
 * 本条是接线约定，不是运行时检查：本文件目前没有任何调用方（真机接线属 W11 后续 / W8-16/17）。
 */
export * from './driver.js'
export * from './schema.js'
export * from './repository.js'
export * from './memoryDriver.js'
export * from './expoSqliteDriver.js'
