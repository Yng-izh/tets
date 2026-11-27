/**
 * P3-b：F15 启动状态区分（首次安装 / 发现旧数据 / 状态未知 / 迁移失败）。
 *
 * 规范来源：08 §5.2 第 1 步「检测已有数据及迁移版本」；10 §5.8「启动时发现主库损坏或迁移不完整：
 * 保护现状（禁止自动清库/创建空库冒充旧库）、进入恢复安全模式、检查 journal 和最近已验证代次」。
 *
 * **本文件是本 WP 最重要的安全闸门**：`mayInitializeEmptyDatabase` 只在「首次安装」为 true。
 * 状态未知与迁移失败一律 false —— 也就是说这两种状态下代码里根本不存在「清空再初始化」这条路，
 * 不是靠调用方自觉（任务书：后两类禁止清库初始化；08/10 卷硬要求）。
 *
 * 判定是纯函数：所有事实（状态文件、journal、存储元数据、旧库概况、已验证快照）都由调用方读好传进来。
 */
import { SAFE_MODE_REASONS } from '../../protection/restoreSafeMode.js'
import type { JournalRead } from './journal.js'
import { interruptedAttempt, lastAttempt } from './journal.js'
import type { StorageWitness } from './ports.js'
import type { StateRead } from './state.js'
import { MIGRATION_REASONS, reconcileJournalAndWitness } from './state.js'
import {
  SUPPORTED_SOURCE_VERSIONS,
  TARGET_SCHEMA_VERSION,
  type LaunchDecision,
  type RecoveryOption,
} from './types.js'

/** 本文件私有的 reason 码（与保护层的 SAFE_MODE_REASONS 互补，不重复它的字面量）。 */
export const LAUNCH_REASONS = {
  /** 状态文件读不懂（校验和对不上 / 结构不合法 / 不是 JSON）。 */
  stateFileCorrupt: 'state-file-corrupt',
  /** 旧库读不了：不能断言「没有旧数据」，因此不能当首次安装。 */
  sourceUnreadable: 'legacy-store-unreadable',
  /** 旧库版本不在支持范围内（08 §5.2：未知版本必须失败关闭，不许硬迁）。 */
  sourceVersionUnsupported: 'legacy-store-version-unsupported',
  /** 没有已提交的目标、旧库也没有数据，但 journal 里有历史尝试：说明曾经动过数据，不许当首次安装。 */
  emptySourceWithHistory: 'empty-legacy-store-with-migration-history',
} as const

/** 旧库概况（由 SourcePort 读出）。`recordCount` = 旧库业务记录总数（会话+消息+原件+素材…）。 */
export type SourceSnapshot = {
  readonly available: boolean
  readonly version?: number
  readonly recordCount: number
  readonly unavailableReason?: string
}

export type LaunchInput = {
  readonly state: StateRead
  readonly journal: JournalRead
  readonly witness: StorageWitness
  readonly source: SourceSnapshot
  /** 已验证可恢复的快照 id（新→旧）；只用于给出恢复路径，不参与状态判定。 */
  readonly verifiedSnapshots?: readonly string[]
}

/** F15 四分类 + 一项稳态。行序即判定优先级（见 classifyLaunch 的注释）。 */
export const STATE_MATRIX = [
  { state: 'fresh-install', action: 'initialize', mayInitializeEmptyDatabase: true, spec: '08 §5.2 第 1 步：无旧数据、无历史尝试' },
  { state: 'legacy-data-found', action: 'migrate', mayInitializeEmptyDatabase: false, spec: '08 §5.2 第 1 步：有旧数据、目标未提交' },
  { state: 'state-unknown', action: 'refuse', mayInitializeEmptyDatabase: false, spec: '10 §5.8：见证读不懂/读不了/互相矛盾 → 拒启动' },
  { state: 'migration-failed', action: 'resume', mayInitializeEmptyDatabase: false, spec: '08 §5.2 第 5 步：上次没走完 → 重试或恢复，不清库' },
  { state: 'migrated', action: 'open', mayInitializeEmptyDatabase: false, spec: '稳态（不属于 F15 四分类）：已提交且三方一致' },
] as const

const refused = (reasons: readonly string[], snapshots: readonly string[]): LaunchDecision => ({
  state: 'state-unknown',
  action: 'refuse',
  mayInitializeEmptyDatabase: false,
  mayClearExistingData: false,
  reasons,
  recovery: { readOnly: true, options: recoveryOptions(snapshots, ['restore-verified-snapshot', 'read-only-mode']) },
})

/**
 * 有已验证快照才给「从快照恢复」这条路；没有就不画饼（10 §5.9 DS05/DS10：无证据不得自称可恢复）。
 * 「导出并联系支持」不是能力声明而是兜底建议，永远给。
 */
const recoveryOptions = (
  snapshots: readonly string[],
  wanted: readonly RecoveryOption[],
): readonly RecoveryOption[] => {
  const available = new Set<RecoveryOption>([...wanted, 'export-and-contact-support'])
  if (snapshots.length === 0) {
    available.delete('restore-verified-snapshot')
  }
  return ['restore-verified-snapshot', 'retry-migration', 'read-only-mode', 'export-and-contact-support'].filter((option) =>
    available.has(option as RecoveryOption),
  ) as RecoveryOption[]
}

const allowed = (state: LaunchDecision['state'], action: LaunchDecision['action'], reasons: readonly string[]): LaunchDecision => ({
  state,
  action,
  mayInitializeEmptyDatabase: false,
  mayClearExistingData: false,
  reasons,
  recovery: { readOnly: false, options: [] },
})

/**
 * F15 判定。优先级刻意把「读不懂/读不了/自相矛盾」放在最前 —— 那些情况下任何后续结论都不可信。
 *
 * 1. 状态文件损坏 → `state-unknown`（拒启动）。**比参考实现更严**：远端在「状态文件损坏 + 元数据未提交」
 *    时当 idle 放行，本分支无法证实损坏原因（该缺陷未复现），因此一律拒启动、保留损坏文件。
 * 2. journal 损坏 → `state-unknown`（拒启动）。
 * 3. 存储元数据读不了 → `state-unknown`（拒启动）：读不了 ≠ 没提交。
 * 4. 旧库读不了 → `state-unknown`（拒启动）：不能断言「首次安装」。
 * 5. 三方（journal / 状态文件 / 元数据）不一致 → `state-unknown`（拒启动）；
 *    唯一例外是「上次尝试没写完结局」这种可直接重跑的不一致 → 落到第 7 条 `migration-failed`。
 * 6. 旧库版本不在 v12–v14 → `state-unknown`（拒启动）。08 §5.2「未知版本」必须失败关闭。
 * 7. 已提交且一致 → `migrated`（正常启动）。
 * 8. 上次尝试未完成 / 已失败 → `migration-failed`（重试或恢复，不清库）。
 * 9. 旧库有数据、目标未提交 → `legacy-data-found`（迁移）。
 * 10. 旧库空且没有任何历史尝试 → `fresh-install`（唯一允许初始化空库的分支）。
 * 11. 旧库空但有历史尝试 → `state-unknown`（拒启动）：曾经动过数据，不能当新装。
 */
export const classifyLaunch = (input: LaunchInput): LaunchDecision => {
  const { state, journal, witness, source } = input
  const snapshots = input.verifiedSnapshots ?? []
  const metaCommitted = typeof witness.committedAt === 'string' && witness.committedAt.length > 0

  // 1. 状态文件损坏
  if (state.kind === 'corrupt') {
    return refused(
      metaCommitted ? [SAFE_MODE_REASONS.stateCorruptMetaCommitted] : [LAUNCH_REASONS.stateFileCorrupt],
      snapshots,
    )
  }
  // 2. journal 损坏
  if (journal.kind === 'corrupt') {
    return refused([MIGRATION_REASONS.journalCorrupt], snapshots)
  }
  // 3. 存储元数据读不了
  if (witness.unavailable === true) {
    return refused([MIGRATION_REASONS.storageUnreadable], snapshots)
  }
  // 4. 旧库读不了
  if (!source.available) {
    return refused([LAUNCH_REASONS.sourceUnreadable], snapshots)
  }
  // 5. 三方一致性
  const consistency = reconcileJournalAndWitness({ journal, state, witness })
  const last = journal.kind === 'ok' ? lastAttempt(journal.journal) : undefined
  const unfinished = journal.kind === 'ok' ? interruptedAttempt(journal.journal) : undefined
  const failedLast = last !== undefined && last.outcome === 'failed'
  if (!consistency.consistent && !(consistency.resumable && (unfinished !== undefined || failedLast))) {
    return refused(consistency.reasons, snapshots)
  }
  // 6. 旧库版本
  if (source.version !== undefined && !SUPPORTED_SOURCE_VERSIONS.includes(source.version)) {
    return refused([LAUNCH_REASONS.sourceVersionUnsupported], snapshots)
  }
  // 7. 已提交且一致
  if (metaCommitted || witness.hasData === true) {
    const committedByBook = last !== undefined && last.outcome === 'succeeded' && last.phase === 'committed'
    if (committedByBook || journal.kind === 'absent') {
      return allowed('migrated', 'open', [])
    }
  }
  // 8. 上次没写完 / 上次失败 → 可重跑，但凡不可清库
  if (unfinished !== undefined) {
    return { ...allowed('migration-failed', 'resume', [MIGRATION_REASONS.journalUnfinished]), recovery: { readOnly: false, options: recoveryOptions(snapshots, ['retry-migration', 'restore-verified-snapshot']) } }
  }
  if (failedLast && last !== undefined) {
    const code = last.failure?.code ?? 'unknown'
    return {
      ...allowed('migration-failed', 'resume', [`migration-failed:${code}`]),
      recovery: { readOnly: false, options: recoveryOptions(snapshots, ['retry-migration', 'restore-verified-snapshot']) },
    }
  }
  // 9. 旧库有数据、目标未提交 → 迁移
  if (source.recordCount > 0) {
    return allowed('legacy-data-found', 'migrate', [])
  }
  // 10/11. 旧库空
  if (journal.kind === 'absent' && state.kind === 'absent') {
    return {
      ...allowed('fresh-install', 'initialize', []),
      mayInitializeEmptyDatabase: true,
    }
  }
  return refused([LAUNCH_REASONS.emptySourceWithHistory], snapshots)
}

/** 供诊断/报告用：把判定压成一行（不含用户内容，只含状态与原因码，符合 10 §5.9 DS10 的脱敏要求）。 */
export const describeLaunchDecision = (decision: LaunchDecision): string =>
  `${decision.state}/${decision.action} init=${decision.mayInitializeEmptyDatabase} clear=${decision.mayClearExistingData} reasons=${decision.reasons.join(',') || '-'}`

/** 目标 schema 版本（journal 的 toVersion 用它，避免各处写 15）。 */
export const MIGRATION_TARGET_VERSION = TARGET_SCHEMA_VERSION
