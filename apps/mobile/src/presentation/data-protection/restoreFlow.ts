/**
 * 恢复流程（子项 B4）：确认 → **先做安全备份** → 执行 → 结果页；并且恢复之后**不许**把刚用来恢复的
 * 那一代清掉（`protectIds` 豁免）。
 *
 * 这条流程的关键不是「点几下」，而是两个必须被机械保证的事实：
 *   R1 **先备份再覆盖**：`requiresSafetyBackupBeforeRestore`（W13-07）决定要不要做安全备份。
 *      空库 / 丢库时它**不挡死**恢复（没有东西可备份），但必须写明「跳过」的理由 —— 跳过不是失败。
 *   R2 **目标代不被清理**：保留策略用 `planRetention` 算 keep/remove，目标 id 进 `protectIds`。
 *      于是「用户刚恢复过的那一代」既不会被算进 3 份手动名额，也不可能出现在 remove 里 ——
 *      否则用户恢复完就发现「恢复点没了」，下一次出事没有任何东西可退。
 *
 * 结果页三态（成功 / 部分成功带明细 / 失败带原因）直接对应端口的返回形状，不在这里重新判断「算不算成功」：
 * 端口说 `ok:true` 但对象缺失，就必须显示「部分成功」而不是「成功」。
 *
 * 纯函数：不读 Date、不做 IO。
 */
import { planRetention, requiresSafetyBackupBeforeRestore } from '../../../../../src/features/data-protection/index.js'
import type { RetentionPlan } from '../../../../../src/features/data-protection/index.js'
import type { RecoveryPointInput } from './recoveryPointsView.js'

export const RESTORE_STEPS = ['confirm', 'safetyBackup', 'apply', 'verify'] as const
export type RestoreStep = (typeof RESTORE_STEPS)[number]

export interface RestoreStepView {
  readonly id: RestoreStep
  readonly labelKey: string
}

const STEP_KEYS: Readonly<Record<RestoreStep, string>> = Object.freeze({
  confirm: 'protection.restore.step.confirm',
  safetyBackup: 'protection.restore.step.safetyBackup',
  apply: 'protection.restore.step.apply',
  verify: 'protection.restore.step.verify',
})

export const RESTORE_STEP_VIEWS: readonly RestoreStepView[] = Object.freeze(
  RESTORE_STEPS.map((id) => ({ id, labelKey: STEP_KEYS[id] })),
)

export type SafetyBackupReason = 'capture-needed' | 'datastore-empty' | 'datastore-unreadable'

export interface SafetyBackupPlan {
  readonly required: boolean
  readonly reason: SafetyBackupReason
  readonly labelKey: string
}

const SAFETY_KEYS: Readonly<Record<SafetyBackupReason, string>> = Object.freeze({
  'capture-needed': 'protection.restore.safetyNotice',
  'datastore-empty': 'protection.restore.safetyBackup.skippedEmpty',
  'datastore-unreadable': 'protection.restore.safetyBackup.skippedUnreadable',
})

export interface RestorePlanOk {
  readonly ok: true
  readonly targetId: string
  readonly targetGeneration: number
  readonly steps: readonly RestoreStepView[]
  readonly safetyBackup: SafetyBackupPlan
  /** 本次恢复必须保留的 id（目标 + 之前已在保护集里的） */
  readonly protectIds: readonly string[]
  /** 恢复后的清理计划（由 `planRetention` 算出） */
  readonly retention: RetentionPlan
  /** R2 的机械结论：目标代必须同时在 keep 里、且不在 remove 里 */
  readonly targetRetained: boolean
}

export interface RestorePlanRejected {
  readonly ok: false
  readonly code: 'not-found' | 'not-usable'
  readonly detailKey: string
}

export type RestorePlanResult = RestorePlanOk | RestorePlanRejected

export interface RestorePlanInput {
  readonly points: readonly RecoveryPointInput[]
  readonly targetId: string
  readonly capturableObjects: number
  readonly datastoreReadable: boolean
  /** 上一次恢复留下的保护集（多次恢复后仍要保住更早那次的目标吗？保住 —— 见用例） */
  readonly previouslyProtected?: readonly string[] | null
  readonly keepManual?: number
  readonly keepSafety?: number
}

/**
 * 规划一次恢复。目标不存在 / 不可用（staging 或校验未过）时**拒绝**，而不是「尽量恢复」。
 */
export const planRestore = (input: RestorePlanInput): RestorePlanResult => {
  const target = input.points.find((point) => point.id === input.targetId)
  if (!target) {
    return { ok: false, code: 'not-found', detailKey: 'protection.points.empty' }
  }
  if (target.state !== 'committed' || target.valid !== true) {
    return { ok: false, code: 'not-usable', detailKey: 'protection.points.invalid' }
  }

  const gate = requiresSafetyBackupBeforeRestore({
    capturableObjects: input.capturableObjects,
    datastoreReadable: input.datastoreReadable,
  })

  const protectIds = [
    ...(input.previouslyProtected ?? []).filter((id) => typeof id === 'string' && id !== ''),
    target.id,
  ]
  const uniqueProtectIds = [...new Set(protectIds)]

  const retention = planRetention({
    entries: input.points.map((point) => ({ id: point.id, kind: 'manual', createdAt: point.createdAtMs })),
    keepManual: input.keepManual,
    keepSafety: input.keepSafety,
    protectIds: uniqueProtectIds,
  })

  return {
    ok: true,
    targetId: target.id,
    targetGeneration: target.generation,
    steps: RESTORE_STEP_VIEWS,
    safetyBackup: { required: gate.required, reason: gate.reason, labelKey: SAFETY_KEYS[gate.reason] },
    protectIds: uniqueProtectIds,
    retention,
    targetRetained: retention.keep.includes(target.id) && !retention.remove.includes(target.id),
  }
}

export type RestoreResultStatus = 'success' | 'partial' | 'failed'

export interface RestoreResultView {
  readonly status: RestoreResultStatus
  readonly titleKey: string
  /** 一句主文案 */
  readonly detailKey: string
  /** 明细：部分成功放缺失对象数，失败放 `phase/code: detail`（诊断信息，原样给） */
  readonly detailText: string | null
  readonly detailLabelKey: string | null
  readonly sessions: number | null
  readonly files: number | null
  readonly missing: number | null
  readonly rollbackPointIds: readonly string[]
  /** 恢复后目标代仍保留（R2）：屏幕必须把这句话显示出来 */
  readonly targetKeptKey: string
  readonly targetKept: boolean
}

export type RestoreOutcomeInput =
  | {
      readonly ok: true
      readonly restored: { readonly sessions: number; readonly files: number; readonly missingFiles: number }
      readonly rollbackPointIds: readonly string[]
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly phase?: string
      readonly code?: string
      readonly detail: string
      readonly rollbackPointIds?: readonly string[]
    }

/**
 * 结果页。`ok:true` 但 `missingFiles > 0` 一律是「部分成功」—— 把缺失对象说成成功，
 * 就是让用户以为数据回来了。
 */
export const buildRestoreResult = (
  outcome: RestoreOutcomeInput,
  options: { readonly targetRetained: boolean },
): RestoreResultView => {
  const targetKeptKey = 'protection.restore.targetProtected'
  if (outcome.ok) {
    const missing = Math.max(0, outcome.restored.missingFiles)
    if (missing === 0) {
      return {
        status: 'success',
        titleKey: 'protection.restore.result.success',
        detailKey: 'protection.restore.result.success',
        detailText: null,
        detailLabelKey: null,
        sessions: outcome.restored.sessions,
        files: outcome.restored.files,
        missing: 0,
        rollbackPointIds: outcome.rollbackPointIds,
        targetKeptKey,
        targetKept: options.targetRetained,
      }
    }
    return {
      status: 'partial',
      titleKey: 'protection.restore.result.partial',
      detailKey: 'protection.restore.result.partial',
      detailText: String(missing),
      detailLabelKey: 'protection.restore.result.partialDetail',
      sessions: outcome.restored.sessions,
      files: outcome.restored.files,
      missing,
      rollbackPointIds: outcome.rollbackPointIds,
      targetKeptKey,
      targetKept: options.targetRetained,
    }
  }
  const phase = outcome.phase ?? 'unknown-phase'
  const code = outcome.code ?? outcome.reason
  return {
    status: 'failed',
    titleKey: 'protection.restore.result.failed',
    detailKey: 'protection.restore.result.failed',
    detailText: `${phase}/${code}: ${outcome.detail}`,
    detailLabelKey: null,
    sessions: null,
    files: null,
    missing: null,
    rollbackPointIds: outcome.rollbackPointIds ?? [],
    targetKeptKey,
    targetKept: options.targetRetained,
  }
}
