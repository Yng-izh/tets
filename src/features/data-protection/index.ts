/**
 * F15 数据保护模块的唯一入口：五个标准用例。
 *   backupNow / listRecoveryPoints / inspectRecoveryPoint / restoreRecoveryPoint / getProtectionStatus
 *
 * 装配示例（界面侧，端口实现都在 services 里，本层不认识 IndexedDB）：
 *   const runtime = await openRestoreRuntime()          // services/chat/backup.ts
 *   const catalog = { list: runtime.list, preview: runtime.preview }
 *   await backupNow({ guard: createPreRestoreSnapshotGuard(), catalog })
 *   await restoreRecoveryPoint(id, { port: runtime, catalog })
 *   await getProtectionStatus({ catalog, now: Date.now, saved: saveEvidencePort })
 */
export * from './types.js'
export * from './backup.js'
export * from './points.js'
export * from './status.js'
