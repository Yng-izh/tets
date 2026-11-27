/**
 * DataProtectionScreen 的 ViewModel（F15 最小入口）：纯函数 `(state, event) -> state` + selectors。
 *
 * F15 要求「备份策略、恢复点与备份状态、恢复计划、保留策略」（05-feature-contracts §4 表）。
 * 本包只做**最小入口**：最近保存/快照时间、待保护数据、失败状态、设备内保护局限、
 * 以及「立即备份 / 加密导出 / 恢复」三个入口 —— 真正的快照、加密与恢复实现在
 * infrastructure/backup（另一个工作包），这里只消费它们给出的结果。
 *
 * 三条必须记住的安全口径（都有对应负向对照用例）：
 *   S1 **失败关闭**：没有任何"通过校验的备份证据"时，保护等级必须是 unprotected（红色 danger），
 *      绝不因为「用户说备份过了」或「有个看起来像清单的对象」就变绿。
 *   S2 「声称已备份」与「已校验的备份」是两件事：`claim` 只用来提示"你可能误以为已保护"，
 *      它**不参与**等级计算；且空清单（entryCount 0）不算证据。
 *   S3 恢复是两段式且带截断确认：预览阶段不动任何数据；截断快照必须用户显式承认才允许继续。
 *
 * 与 UI 的边界：本文件不 import react-native、不读 Date（时间由事件携带 nowMs），因此
 * 可在 node:test 里逐条断言。
 */

export type ProtectionLevel = 'unprotected' | 'protected-stale' | 'protected'
/** 颜色语义：unprotected 必须是 danger —— "看起来是绿的但其实没备份"是这里最严重的失效 */
export type ProtectionTone = 'danger' | 'warning' | 'ok'

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

/** 备份新鲜度的两档窗口：超过 fresh 视为「建议再备份一次」，超过 stale 视为「已过期」 */
export const FRESH_WINDOW_MS = 6 * HOUR_MS
export const STALE_WINDOW_MS = 24 * HOUR_MS

/** 通过校验的快照证据。`verified: true` 是字面量类型：构造不出来"假装已校验"的对象 */
export interface ManifestEvidence {
  readonly verified: true
  readonly snapshotId: string
  readonly verifiedAtMs: number
  /** 清单条目数：0 条说明什么都没进去，不能算备份成功 */
  readonly entryCount: number
  readonly bytes: number
}

/** 用户"我导出过/我备份过"的声明：只做提示，不参与保护等级 */
export interface ProtectionClaim {
  readonly claimedAtMs: number
  readonly source: 'user-export-share' | 'manual' | 'unknown'
}

export interface PendingProtection {
  readonly sessions: number
  readonly attachments: number
  readonly bytes: number
}

export interface DataProtectionError {
  readonly code: string
  readonly retryable: boolean
  readonly message: string
}

export interface RecoveryPointPreview {
  readonly snapshotId: string
  readonly messageCount: number
  readonly bytesApprox: number
  readonly checkpointAtMs: number
  /** 超出保留策略被截断：恢复会丢内容 */
  readonly truncated: boolean
}

export type ActionState = 'idle' | 'running' | 'succeeded' | 'failed'
export type RestorePhase = 'idle' | 'previewing' | 'applying' | 'applied' | 'failed'

export interface DataProtectionState {
  readonly lastSavedAtMs: number | null
  readonly snapshotAtMs: number | null
  readonly manifest: ManifestEvidence | null
  readonly claim: ProtectionClaim | null
  readonly pending: PendingProtection
  readonly failure: DataProtectionError | null
  readonly backup: ActionState
  readonly exportArchive: ActionState
  readonly restore: {
    readonly phase: RestorePhase
    readonly preview: RecoveryPointPreview | null
    readonly truncatedAcknowledged: boolean
    readonly blockedReason: 'truncated-needs-ack' | null
  }
  readonly metrics: { readonly ignoredEvents: number }
}

export type DataProtectionEvent =
  | {
      readonly type: 'bootstrap'
      readonly lastSavedAtMs: number | null
      readonly snapshotAtMs: number | null
      readonly pending: PendingProtection
      /** 启动时只有**已校验**的证据才能进 manifest；未校验的一律 null */
      readonly manifest: ManifestEvidence | null
      readonly claim?: ProtectionClaim | null
    }
  | { readonly type: 'manifestVerified'; readonly evidence: ManifestEvidence }
  | { readonly type: 'recordClaim'; readonly claim: ProtectionClaim }
  | { readonly type: 'backupStarted' }
  | { readonly type: 'backupSucceeded'; readonly nowMs: number; readonly evidence: ManifestEvidence }
  | { readonly type: 'backupFailed'; readonly error: DataProtectionError }
  | { readonly type: 'exportStarted' }
  | { readonly type: 'exportSucceeded' }
  | { readonly type: 'exportFailed'; readonly error: DataProtectionError }
  | { readonly type: 'restorePreview'; readonly preview: RecoveryPointPreview }
  | { readonly type: 'restoreConfirm'; readonly acknowledgeTruncation: boolean }
  | { readonly type: 'restoreApplied'; readonly nowMs: number }
  | { readonly type: 'restoreFailed'; readonly error: DataProtectionError }
  | { readonly type: 'restoreCancel' }
  | { readonly type: 'dismissFailure' }

export const createDataProtectionState = (overrides: Partial<DataProtectionState> = {}): DataProtectionState => ({
  lastSavedAtMs: null,
  snapshotAtMs: null,
  manifest: null,
  claim: null,
  pending: { sessions: 0, attachments: 0, bytes: 0 },
  failure: null,
  backup: 'idle',
  exportArchive: 'idle',
  restore: { phase: 'idle', preview: null, truncatedAcknowledged: false, blockedReason: null },
  metrics: { ignoredEvents: 0 },
  ...overrides,
})

const ignore = (state: DataProtectionState): DataProtectionState => ({
  ...state,
  metrics: { ignoredEvents: state.metrics.ignoredEvents + 1 },
})

/** 空清单 / 无证据 / 伪造对象（verified 非 true）都不算保护（S1 + S2） */
const hasUsableEvidence = (manifest: ManifestEvidence | null): manifest is ManifestEvidence =>
  manifest !== null && manifest.verified === true && manifest.entryCount > 0

export const reduceDataProtection = (
  state: DataProtectionState,
  event: DataProtectionEvent,
): DataProtectionState => {
  switch (event.type) {
    case 'bootstrap': {
      return {
        ...state,
        lastSavedAtMs: event.lastSavedAtMs,
        snapshotAtMs: event.snapshotAtMs,
        pending: event.pending,
        manifest: hasUsableEvidence(event.manifest) ? event.manifest : null,
        claim: event.claim ?? null,
      }
    }

    case 'manifestVerified': {
      return { ...state, manifest: hasUsableEvidence(event.evidence) ? event.evidence : null }
    }

    case 'recordClaim': {
      return { ...state, claim: event.claim }
    }

    case 'backupStarted': {
      if (state.backup === 'running') {
        return ignore(state)
      }
      return { ...state, backup: 'running', failure: null }
    }

    case 'backupSucceeded': {
      if (state.backup !== 'running') {
        return ignore(state)
      }
      // 没有可用证据就"备份成功"= 伪成功：宁可停在 failed，也不许把状态刷成绿色
      if (!hasUsableEvidence(event.evidence)) {
        return {
          ...state,
          backup: 'failed',
          failure: { code: 'DATA_PROTECTION_EVIDENCE_MISSING', retryable: true, message: 'snapshot manifest missing' },
        }
      }
      return {
        ...state,
        backup: 'succeeded',
        manifest: event.evidence,
        snapshotAtMs: event.nowMs,
        lastSavedAtMs: event.nowMs,
        pending: { sessions: 0, attachments: 0, bytes: 0 },
        failure: null,
      }
    }

    case 'backupFailed': {
      if (state.backup !== 'running') {
        return ignore(state)
      }
      return { ...state, backup: 'failed', failure: event.error }
    }

    case 'exportStarted': {
      return { ...state, exportArchive: 'running', failure: null }
    }

    case 'exportSucceeded': {
      if (state.exportArchive !== 'running') {
        return ignore(state)
      }
      return { ...state, exportArchive: 'succeeded' }
    }

    case 'exportFailed': {
      if (state.exportArchive !== 'running') {
        return ignore(state)
      }
      return { ...state, exportArchive: 'failed', failure: event.error }
    }

    case 'restorePreview': {
      return {
        ...state,
        restore: { phase: 'previewing', preview: event.preview, truncatedAcknowledged: false, blockedReason: null },
      }
    }

    case 'restoreConfirm': {
      const preview = state.restore.preview
      if (preview === null || state.restore.phase !== 'previewing') {
        return ignore(state)
      }
      if (preview.truncated && !event.acknowledgeTruncation) {
        return { ...state, restore: { ...state.restore, blockedReason: 'truncated-needs-ack' } }
      }
      return {
        ...state,
        restore: {
          phase: 'applying',
          preview,
          truncatedAcknowledged: event.acknowledgeTruncation,
          blockedReason: null,
        },
      }
    }

    case 'restoreApplied': {
      if (state.restore.phase !== 'applying') {
        return ignore(state)
      }
      return {
        ...state,
        restore: { phase: 'applied', preview: null, truncatedAcknowledged: false, blockedReason: null },
        snapshotAtMs: state.restore.preview?.checkpointAtMs ?? state.snapshotAtMs,
        lastSavedAtMs: event.nowMs,
        failure: null,
      }
    }

    case 'restoreFailed': {
      if (state.restore.phase !== 'applying') {
        return ignore(state)
      }
      // 恢复失败必须回到可重试的干净态，且**不改**任何数据时间戳（不留"好像恢复了一半"的痕迹）
      return {
        ...state,
        restore: { phase: 'failed', preview: null, truncatedAcknowledged: false, blockedReason: null },
        failure: event.error,
      }
    }

    case 'restoreCancel': {
      return { ...state, restore: { phase: 'idle', preview: null, truncatedAcknowledged: false, blockedReason: null } }
    }

    case 'dismissFailure': {
      return { ...state, failure: null, backup: state.backup === 'failed' ? 'idle' : state.backup, exportArchive: state.exportArchive === 'failed' ? 'idle' : state.exportArchive }
    }

    default:
      return ignore(state)
  }
}

// ───────────────────────────── selectors ─────────────────────────────

/**
 * 保护等级（S1）。**这是本屏最关键的一行判定**：只有"通过校验的证据 + 最近一次尝试没失败 +
 * 未过期"才算 protected。任何一项不满足就降级，宁可让用户重复备份一次，也不许给假绿。
 */
export const evaluateProtection = (state: DataProtectionState, nowMs: number): ProtectionLevel => {
  if (!hasUsableEvidence(state.manifest)) {
    return 'unprotected'
  }
  if (state.failure !== null) {
    return 'protected-stale'
  }
  if (nowMs - state.manifest.verifiedAtMs > STALE_WINDOW_MS) {
    return 'protected-stale'
  }
  return 'protected'
}

export const toneOfLevel = (level: ProtectionLevel): ProtectionTone => {
  switch (level) {
    case 'protected':
      return 'ok'
    case 'protected-stale':
      return 'warning'
    case 'unprotected':
    default:
      return 'danger'
  }
}

export interface AgeDescription {
  /** i18n key 后缀：never / just-now / minutes / hours / days */
  readonly bucket: 'never' | 'just-now' | 'minutes' | 'hours' | 'days'
  readonly count: number
}

/** 相对时间描述（不格式化成本地时间：格式化需要 Intl/时区，属视图层的活） */
export const describeAge = (atMs: number | null, nowMs: number): AgeDescription => {
  if (atMs === null) {
    return { bucket: 'never', count: 0 }
  }
  const delta = Math.max(0, nowMs - atMs)
  if (delta < MINUTE_MS) {
    return { bucket: 'just-now', count: 0 }
  }
  // 分档边界与展示单位必须一致：6 小时前要说"6 小时前"，不能说"360 分钟前"
  if (delta < HOUR_MS) {
    return { bucket: 'minutes', count: Math.floor(delta / MINUTE_MS) }
  }
  if (delta < STALE_WINDOW_MS) {
    return { bucket: 'hours', count: Math.floor(delta / HOUR_MS) }
  }
  return { bucket: 'days', count: Math.floor(delta / STALE_WINDOW_MS) }
}

export type EvidenceKind = 'none' | 'claimed-unverified' | 'verified'

export interface StatusRowView {
  readonly id: 'lastSaved' | 'snapshot' | 'pending' | 'limitation' | 'failure'
  readonly labelKey: string
  readonly valueKey: string
  readonly count: number
  readonly tone: ProtectionTone
}

export interface DataProtectionActionView {
  readonly enabled: boolean
  readonly busy: boolean
  readonly labelKey: string
  /** 不可用时的原因 key（不许"点了没反应"） */
  readonly disabledReasonKey: string | null
}

export interface DataProtectionScreenView {
  readonly level: ProtectionLevel
  readonly tone: ProtectionTone
  readonly badgeKey: string
  readonly evidence: EvidenceKind
  /** 有"声称备份过"但没有校验证据 → 必须显示一条警示（S2） */
  readonly showClaimWarning: boolean
  /** 证据偏旧（> FRESH_WINDOW_MS）：提示"建议再备份一次"，与等级分开表达 */
  readonly suggestBackup: boolean
  readonly rows: readonly StatusRowView[]
  readonly failure: DataProtectionError | null
  readonly limitationKey: string
  readonly actions: {
    readonly backup: DataProtectionActionView
    readonly exportEncrypted: DataProtectionActionView
    readonly restore: DataProtectionActionView
  }
}

const evidenceOf = (state: DataProtectionState): EvidenceKind => {
  if (hasUsableEvidence(state.manifest)) {
    return 'verified'
  }
  return state.claim !== null ? 'claimed-unverified' : 'none'
}

const pendingValueKey = (pending: PendingProtection): string => {
  if (pending.sessions === 0 && pending.attachments === 0) {
    return 'dataProtection.pending.none'
  }
  return 'dataProtection.pending.some'
}

export const selectDataProtectionScreen = (
  state: DataProtectionState,
  nowMs: number,
): DataProtectionScreenView => {
  const level = evaluateProtection(state, nowMs)
  const tone = toneOfLevel(level)
  const evidence = evidenceOf(state)
  const lastSaved = describeAge(state.lastSavedAtMs, nowMs)
  const snapshot = describeAge(state.snapshotAtMs, nowMs)
  const rows: StatusRowView[] = [
    {
      id: 'lastSaved',
      labelKey: 'dataProtection.row.lastSaved',
      valueKey: `dataProtection.age.${lastSaved.bucket}`,
      count: lastSaved.count,
      tone: 'ok',
    },
    {
      id: 'snapshot',
      labelKey: 'dataProtection.row.snapshot',
      valueKey: `dataProtection.age.${snapshot.bucket}`,
      count: snapshot.count,
      tone: level === 'unprotected' ? 'danger' : tone,
    },
    {
      id: 'pending',
      labelKey: 'dataProtection.row.pending',
      valueKey: pendingValueKey(state.pending),
      count: state.pending.sessions + state.pending.attachments,
      tone: state.pending.sessions + state.pending.attachments > 0 ? 'warning' : 'ok',
    },
    {
      id: 'limitation',
      labelKey: 'dataProtection.row.limitation',
      valueKey: 'dataProtection.limitation.deviceOnly',
      count: 0,
      tone: 'warning',
    },
  ]
  if (state.failure !== null) {
    rows.push({
      id: 'failure',
      labelKey: `dataProtection.row.${state.failure.retryable ? 'failureRetryable' : 'failureFatal'}`,
      valueKey: state.failure.code,
      count: 0,
      tone: 'danger',
    })
  }
  const backupBusy = state.backup === 'running'
  const restoreReason =
    state.restore.phase === 'applying'
      ? 'dataProtection.reason.restoring'
      : hasUsableEvidence(state.manifest)
        ? null
        : 'dataProtection.reason.noRecoveryPoint'
  return {
    level,
    tone,
    badgeKey: `dataProtection.level.${level}`,
    evidence,
    showClaimWarning: evidence === 'claimed-unverified',
    suggestBackup: !hasUsableEvidence(state.manifest) || nowMs - state.manifest.verifiedAtMs > FRESH_WINDOW_MS,
    rows,
    failure: state.failure,
    limitationKey: 'dataProtection.limitation.deviceOnly',
    actions: {
      backup: {
        enabled: !backupBusy,
        busy: backupBusy,
        labelKey: backupBusy ? 'dataProtection.action.backupBusy' : 'dataProtection.action.backupNow',
        disabledReasonKey: backupBusy ? 'dataProtection.reason.backupRunning' : null,
      },
      // 加密导出与备份状态无关：没备份过也该能导出一份走（这正是"设备内不算异地"的补救路径）
      exportEncrypted: {
        enabled: state.exportArchive !== 'running',
        busy: state.exportArchive === 'running',
        labelKey:
          state.exportArchive === 'running'
            ? 'dataProtection.action.exportBusy'
            : 'dataProtection.action.exportEncrypted',
        disabledReasonKey: state.exportArchive === 'running' ? 'dataProtection.reason.exportRunning' : null,
      },
      restore: {
        enabled: restoreReason === null,
        busy: state.restore.phase === 'applying',
        labelKey: 'dataProtection.action.restore',
        disabledReasonKey: restoreReason,
      },
    },
  }
}

export interface RestoreDialogView {
  readonly visible: boolean
  readonly needsTruncationAck: boolean
  readonly blockedReason: 'truncated-needs-ack' | null
  readonly summaryKey: string
}

export const selectRestoreDialog = (state: DataProtectionState): RestoreDialogView => ({
  visible: state.restore.phase === 'previewing' || state.restore.phase === 'applying',
  needsTruncationAck: state.restore.preview?.truncated === true && !state.restore.truncatedAcknowledged,
  blockedReason: state.restore.blockedReason,
  summaryKey: state.restore.preview?.truncated === true ? 'dataProtection.restore.truncated' : 'dataProtection.restore.full',
})
