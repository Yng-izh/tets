/**
 * P3-f：备份恢复——类型与端口（纯类型，零运行时依赖）。
 * 依据：09 §5.3/§5.5（恢复流程：选代→验证→留当前保护点→staging→逐对象校验→原子切换）、10 DS02/DS04/DS05、B07/B08/B11。
 * 本批不接线启动流程与 UI（P3-i）；端口实现见 restoreIdb.ts。
 */
import type { SnapshotManifest } from './types.js'

export type RestorePhase = 'preview' | 'guard' | 'stage' | 'verify-staged' | 'commit' | 'post-commit'

/** 恢复失败的统一错误：phase 说明停在哪一步；除 post-commit 外，现场数据保证未被改动。 */
export class RestoreError extends Error {
  readonly phase: RestorePhase
  readonly code: string
  /** 已落盘的回滚点（pre-restore 快照）id；失败后仍保留。 */
  rollbackPointIds: readonly string[] = []

  constructor(phase: RestorePhase, code: string, detail: string, options?: { cause?: unknown }) {
    super(`restore failed at ${phase} (${code}): ${detail}`)
    // 不把 options 传给 super：Error 的 cause 选项是 Chrome 93+，项目最低 WebView 是 83，这里手动赋值。
    if (options && options.cause !== undefined) {(this as { cause?: unknown }).cause = options.cause}
    this.name = 'RestoreError'
    this.phase = phase
    this.code = code
  }
}

/** 快照库里一代的原始记录视图。operation / protected 是 P3-f 新增的可选字段（旧记录没有）。 */
export type GenerationInfo = {
  backupId: string
  generation: number
  state: 'staging' | 'committed'
  createdAt: number
  operation?: string
  protected?: boolean
  manifest?: SnapshotManifest
}

/** 快照目录：只读枚举 + 对象读回 + 标记（保护/操作名）。标记不改变数据对象。 */
export interface SnapshotCatalog {
  listGenerations(): Promise<GenerationInfo[]>
  readManifest(backupId: string): Promise<SnapshotManifest | undefined>
  readObject(backupId: string, objectId: string): Promise<Uint8Array | undefined>
  setProtected(backupId: string, value: boolean): Promise<void>
  setOperation(backupId: string, operation: string): Promise<void>
}

/** 现场写入目标：只能先写 staging，再一次性原子替换正式数据（不暴露任何逐条写正式库的方法）。 */
export interface RestoreTarget {
  clearStaging(): Promise<void>
  stageSession(id: string, session: unknown): Promise<void>
  stageFile(id: string, bytes: Uint8Array, mimeType: string): Promise<void>
  listStagedSessionIds(): Promise<string[]>
  listStagedFileIds(): Promise<string[]>
  readStagedSession(id: string): Promise<unknown>
  readStagedFile(id: string): Promise<Uint8Array | undefined>
  /** 同一事务：清空并替换 sessions / summaries / files，清空 staging；失败整体回滚。 */
  commitStaged(): Promise<{ sessions: number; files: number }>
  discardStaging(): Promise<void>
}

export type SnapshotInfo = {
  snapshotId: string
  generation: number
  createdAt: number
  /** capture 本身不落盘操作名；未标注为 'unknown'，不伪造。 */
  operation: string
  state: 'staging' | 'committed'
  protected: boolean
  sessions: number
  files: number
  objects: number
  missing: number
  bytes: number
  valid: boolean
  invalidReasons: readonly string[]
}
