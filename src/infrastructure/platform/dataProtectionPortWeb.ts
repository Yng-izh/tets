/**
 * DataProtectionPort 的 Web 实现：把已有的 `services/chat/protection/**` + `services/chat/backup.ts`
 * 包成一个入口（F15 门面）。
 *
 * 两段：
 *   1. {@link snapshotBackendFromRestorePort} —— 纯映射，把 `RestorePort`（backup.ts 的对外形状）
 *      收敛成门面的 `SnapshotBackend`。类型只在编译期存在，不引入运行时依赖。
 *   2. {@link openWebDataProtection} —— 生产装配：动态 `import()` 打开真实恢复运行时（IDB 目录 +
 *      现场写入目标 + pre-restore 守卫），再把 `close()` 交回调用方。打开失败一律抛（与
 *      `openRestoreRuntime` 的「不降级成没有快照」口径一致）。
 *
 * 为什么归档要注入而不是在这里 import `exportHistory` / `importHistory`：那两个函数的参数是
 * 界面形状（File / 进度回调 / 口令），把它搬进端口等于把 UI 契约也搬进来。组合根接一层薄适配，
 * 端口只认 `{ fileName, bytes }` 与 `{ sessions }`。
 */
import {
  createDataProtectionCore,
  type DataProtectionCoreOptions,
} from './dataProtectionPortCore.js'
import type {
  ArchiveBackend,
  DataProtectionPort,
  RestorePreviewSummary,
  SnapshotBackend,
  SnapshotSummary,
} from './dataProtectionPort.js'
import type {
  RestoreOutcome,
  RestorePort,
  RestorePreviewRow,
  SnapshotRow,
} from '../../services/chat/backup.js'

const toSummary = (row: SnapshotRow): SnapshotSummary => ({
  snapshotId: row.snapshotId,
  generation: row.generation,
  createdAt: row.createdAt,
  operation: row.operation,
  protected: row.protected,
  sessions: row.sessions,
  files: row.files,
  objects: row.objects,
  missing: row.missing,
  bytes: row.bytes,
  valid: row.valid,
  invalidReasons: row.invalidReasons,
})

const toPreview = (row: RestorePreviewRow): RestorePreviewSummary => ({
  snapshotId: row.snapshotId,
  sessions: row.counts.sessions,
  files: row.counts.files,
  missing: row.counts.missing,
  diff: row.diff === null ? null : { sessions: row.diff.sessions, files: row.diff.files },
})

/** `RestoreOutcome` 已经是「失败带 phase/code/回滚点」的形状；这里只做字段搬运，不改语义 */
const toOutcome = (outcome: RestoreOutcome): Awaited<ReturnType<SnapshotBackend['restore']>> =>
  outcome.ok
    ? { ok: true, rollbackPointIds: outcome.rollbackPointIds, restored: outcome.restored }
    : {
        ok: false,
        phase: outcome.phase,
        code: outcome.code,
        detail: outcome.detail,
        rollbackPointIds: outcome.rollbackPointIds,
      }

/** 真实恢复端口 → 门面后端（纯映射，不新增任何保护逻辑） */
export const snapshotBackendFromRestorePort = (port: RestorePort): SnapshotBackend => ({
  list: async () => (await port.list()).map(toSummary),
  preview: async (snapshotId) => toPreview(await port.preview(snapshotId)),
  setProtected: (snapshotId, value) => port.setProtected(snapshotId, value),
  restore: async (snapshotId) => toOutcome(await port.restore(snapshotId)),
})

export type WebDataProtectionOptions = DataProtectionCoreOptions

/** 用现成后端装配门面（测试 / 已持 runtime 的调用方用这个） */
export const createWebDataProtectionPort = (
  options: WebDataProtectionOptions
): DataProtectionPort => createDataProtectionCore(options)

export type OpenWebDataProtectionOptions = {
  /** 归档后端由组合根注入；不给则归档能力为 blocked（快照与恢复不受影响） */
  archive?: ArchiveBackend | null
}

export type WebDataProtectionHandle = {
  readonly port: DataProtectionPort
  /** 关掉 IDB 连接（目录 / 现场 / 目标三个连接）。调用方必须调，否则连接会一直占着 */
  close(): void
}

/**
 * 生产装配：打开真实快照运行时，返回门面 + 关闭方法。
 *
 * 为什么用动态 import：`services/chat/backup.ts` 会把 `idb`、db.ts、聊天 store 一起拉进来。
 * 单测（纯 Node）只要 import 本文件就会连带加载它们 —— 动态 import 让「只有真的要用快照时才加载」。
 * 这条 import 的说明符是字面量（ARCH-DYNAMIC 门禁要求），不要改成变量拼接。
 */
export const openWebDataProtection = async (
  options: OpenWebDataProtectionOptions = {}
): Promise<WebDataProtectionHandle> => {
  const { openRestoreRuntime } = await import('../../services/chat/backup.js')
  const runtime = await openRestoreRuntime()
  return {
    port: createWebDataProtectionPort({
      snapshot: snapshotBackendFromRestorePort(runtime),
      archive: options.archive ?? null,
    }),
    close: () => runtime.close(),
  }
}
