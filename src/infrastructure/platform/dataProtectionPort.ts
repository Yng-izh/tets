/**
 * DataProtectionPort —— 一致快照 / 备份 / 恢复的统一门面（11 §6「ConsistentSnapshot / Backup / Recovery」，
 * 09 §5.3 / §5.5 的 F15 语义）。
 *
 * 为什么要有这层门面：protection/ 与 backup.ts 已经把「快照怎么对账、恢复怎么 staging → 原子提交、
 * 受保护点怎么按配额淘汰」做完了（DP-1 / P3-f / W6-B / W7-1）。缺的是**一个入口**：界面与原生侧
 * 各自去拼 `openRestoreRuntime()` 的四个方法，就会各自漏掉「恢复前必须先预览」这一步。
 *
 * 本门面只做三件事，全部是**把已有保证收紧**，不重写保护逻辑：
 *   1. **恢复必须先预览拿票据**：`previewRestore()` 发一张一次性 `confirmToken`，`restore()` 必须带上。
 *      旧流程里「直接点恢复」是可以用代码绕过预览的；票据把这一步变成机械约束。
 *   2. **失败一律抛**：底层的 `RestoreOutcome` 用 `{ ok: false }` 表达失败，界面只要有一处把返回值
 *      当成功往下走就出事。门面把 `ok: false` 转成 {@link DataProtectionError}（带 phase / code /
 *      回滚点），调用方只能 catch。
 *   3. **覆盖型导入必须显式确认**：`acknowledgeOverwrite` 不是 true 就直接拒绝。
 *
 * 底层快照的**一致性/加密/配额**全部留在 `services/chat/protection/**` 与 `services/chat/backup.ts`，
 * 本文件不复制任何一条（复制一份就等于下次只修一边）。
 */
import type { Capability } from './capability.js'

export const DATA_PROTECTION_PORT = 'dataProtectionPort'

/** 快照列表行（字段与 protection 的 SnapshotInfo 对齐，但只暴露界面需要的那些） */
export type SnapshotSummary = {
  readonly snapshotId: string
  readonly generation: number
  readonly createdAt: number
  /** 快照对应的破坏性操作名；未标注时为 `guard-snapshot`（不伪造具体操作） */
  readonly operation: string
  readonly protected: boolean
  readonly sessions: number
  readonly files: number
  readonly objects: number
  readonly missing: number
  readonly bytes: number
  /** protection 层自己的对账结论（false = 这一代读不出来，恢复前必须被拦住） */
  readonly valid: boolean
  readonly invalidReasons: readonly string[]
}

/** 与现场逐对象比对的差异计数（照抄 protection 的 DiffCount 语义） */
export type DiffCount = {
  readonly added: number
  /** 现场有、快照没有：恢复之后这些会消失 */
  readonly removed: number
  readonly changed: number
  readonly same: number
}

/**
 * 恢复预览：会动多少、与现场差多少。
 *
 * `diff` 为 `null` 表示**没提供现场端口**（不猜，照抄 protection 的口径）：这时只能说「快照里有
 * 多少」，不能说「恢复后会差多少」。门面不把 null 抹平成 0 —— 那会让界面把「不知道」显示成「无差异」。
 */
export type RestorePreviewSummary = {
  readonly snapshotId: string
  readonly sessions: number
  readonly files: number
  readonly missing: number
  readonly diff: { readonly sessions: DiffCount; readonly files: DiffCount } | null
}

/** 预览之后拿到的一次性票据（`restore` 必须带上） */
export type RestoreConfirmation = RestorePreviewSummary & {
  readonly confirmToken: string
}

export type RestoreResult = {
  readonly restored: true
  readonly sessions: number
  readonly files: number
  /** 恢复过程自己落下的回滚点（失败也能用它们回退） */
  readonly rollbackPointIds: readonly string[]
}

export type DataProtectionCapability = {
  readonly snapshot: Capability
  readonly restore: Capability
  readonly archive: Capability
}

export type DataProtectionErrorKind =
  /** 能力缺失（没有快照后端 / 没有归档后端） */
  | 'blocked'
  /** 没预览就直接恢复，或票据对不上 / 已用过 */
  | 'confirm-required'
  /** 底层恢复失败（phase / code 原样带出） */
  | 'restore-failed'
  /** 覆盖型导入没有被显式确认 */
  | 'overwrite-not-acknowledged'
  /** 归档导出 / 导入失败 */
  | 'archive-failed'

export class DataProtectionError extends Error {
  readonly kind: DataProtectionErrorKind
  /** 恢复失败时停在哪一步（preview / guard / stage / verify-staged / commit / post-commit） */
  readonly phase?: string
  readonly code?: string
  readonly rollbackPointIds: readonly string[]

  constructor(
    kind: DataProtectionErrorKind,
    message: string,
    details: { phase?: string; code?: string; rollbackPointIds?: readonly string[]; cause?: unknown } = {}
  ) {
    super(message)
    if (details.cause !== undefined) {
      (this as { cause?: unknown }).cause = details.cause
    }
    this.name = 'DataProtectionError'
    this.kind = kind
    this.phase = details.phase
    this.code = details.code
    this.rollbackPointIds = details.rollbackPointIds ?? []
  }
}

/**
 * 快照后端：形状与 `services/chat/backup.ts` 的 `RestorePort` 一致（那边多一个 `close()`，
 * 由组合根持有生命周期，门面不管）。刻意只收这四个方法 —— 门面不需要知道 catalog / target。
 */
export type SnapshotBackend = {
  list(): Promise<readonly SnapshotSummary[]>
  preview(snapshotId: string): Promise<RestorePreviewSummary>
  setProtected(snapshotId: string, value: boolean): Promise<void>
  restore(snapshotId: string): Promise<
    | { ok: true; rollbackPointIds: readonly string[]; restored: { sessions: number; files: number; missingFiles: number } }
    | { ok: false; phase: string; code: string; detail: string; rollbackPointIds: readonly string[] }
  >
}

/** 归档后端：形状与 `exportHistory` / `importHistory` 的对外结果对齐（加密与配额在那边） */
export type ArchiveBackend = {
  exportArchive(): Promise<{ fileName: string; bytes: number }>
  importArchive(file: { name: string; size: number }): Promise<{ sessions: number }>
}

export interface DataProtectionPort {
  capability(): DataProtectionCapability
  listSnapshots(): Promise<readonly SnapshotSummary[]>
  /** 发一张一次性票据；没有预览就没有恢复 */
  previewRestore(snapshotId: string): Promise<RestoreConfirmation>
  /** 必须带预览发的票据；失败抛 DataProtectionError（不返回 ok:false） */
  restore(input: { snapshotId: string; confirmToken: string }): Promise<RestoreResult>
  setProtected(snapshotId: string, value: boolean): Promise<void>
  exportArchive(): Promise<{ fileName: string; bytes: number }>
  /** 覆盖型导入：必须显式承认会覆盖现有历史 */
  importArchive(input: {
    file: { name: string; size: number }
    acknowledgeOverwrite: true
  }): Promise<{ sessions: number }>
}

/** 票据生成：不需要密码学强度（只防「代码路径绕过预览」，不防对手），但要不可猜、不可重用 */
export const createConfirmToken = (snapshotId: string, issueSeq: number): string =>
  `confirm:${issueSeq}:${snapshotId}`

/** 端口对象上允许出现的方法名 */
export const DATA_PROTECTION_PORT_METHODS: readonly string[] = [
  'capability',
  'listSnapshots',
  'previewRestore',
  'restore',
  'setProtected',
  'exportArchive',
  'importArchive',
]
