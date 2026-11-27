/**
 * P3-b 迁移 journal 的出口。
 *
 * 本目录**不接线**到启动流程与 `store.ts`：接线需要改 `src/main.tsx` / `store.ts` / `db.ts`，
 * 那是 P3-i（适配器接线）的写集。本文件只导出合同、纯逻辑与 IDB 端口实现，
 * 供接线 WP 与用例使用（详见 evidence/w4-b-report.md 的「未覆盖项」）。
 */
export * from './types.js'
export * from './ports.js'
export * from './journal.js'
export * from './state.js'
export * from './launch.js'
export * from './migrator.js'
export * from './idbPorts.js'
