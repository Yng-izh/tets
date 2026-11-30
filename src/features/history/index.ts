/**
 * Phase 4 归档切片门面：真源已迁到 `packages/core/src/history/index.ts`（`@jingluo/core/history`）。
 *
 * 保留本路径只为零改动：`src/services/chat/**`、`apps/mobile/**` 与既有用例继续按老名字解析。
 *
 * 本文件不再持有任何实现（改逻辑请改 packages/core/src/history/index.ts，别在这里加代码）。
 */
export * from '../../../packages/core/src/history/index.js'

// 保护点的**组合根**留在本目录（`packages/core` 不得 import 根 `src/`，守卫实现属数据保护切片）：
// 这里显式重导出，避免与上面 `export *` 出来的同名符号变成模糊导出。
export { createImportProtection, IMPORT_PROTECTION_OPERATION } from './protection.js'
