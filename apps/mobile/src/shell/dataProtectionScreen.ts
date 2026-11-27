/**
 * W11-08：数据保护屏（F15）的**可测视图模型与动作** —— 屏幕（`app/(main)/data-protection.tsx`）
 * 只负责渲染这份视图，逻辑全在这里，所以能在 Node 里逐条断言。
 *
 * 五个问题，一个都不能少（缺一个这屏就是摆设）：
 *   1. 备份健康三态：**已保存 / 已备份 / 用户已存外部副本** 是三件不同的事，各自 `yes/no/unknown`，
 *      分别来自 F15 `getProtectionStatus` 的三个独立证据端口 —— 绝不合成一个「安全 ✓」。；
 *   2. 快照历史列表：`listRecoveryPoints`（读不到就是 `ok:false`，不拿空数组冒充「从没备份过」）；
 *   3. 恢复前预览：`inspectRecoveryPoint` 给出的**将覆盖的会话数**与逐对象差异，一次说清；
 *   4. 加密 / 明文归档的导出与导入入口：**没接线的显式标「未接线」并禁用**（不摆一排假按钮）；
 *   5. 迁移失败 / 只读安全模式的救急页：`detect()` 说安全模式就整体降级为只读，且**不调恢复端口**。
 *
 * 三条失败关闭口径（每条都有负向对照用例）：
 *   · 恢复端口返回的拒绝码里，**墓碑/归属/密钥擦除**这几类必须被翻译成「被拒」，不许折成通用错误，
 *     更不许当成功（B12：被永久删除的会话不许被旧快照装回来）；
 *   · 只读安全模式下**连恢复端口都不调**（不是「调了再忽略结果」）；
 *   · 预览给出的人数与目录行的人数不一致时，**报出这处矛盾**，不挑一个数字显示。
 *
 * 本文件不 import react / react-native / expo，也不读 Date（`now` 注入）。
 */
import type {
  BackupOutcome,
  DiffCount,
  ProtectionStatus,
  RecoveryPointInspectResult,
  RecoveryPointListResult,
  RecoveryPointRow,
  RestoreOutcome,
  TruthState,
} from '../../../../src/features/data-protection/index.js'
import type { SafeModeResult } from '../../../../src/services/chat/protection/restoreSafeMode.js'

/** 屏上真正用到的五个用例 + 安全模式判定。形状与 `RootContainer.features.dataProtection` 一致。 */
export type ProtectionSurface = {
  status(): Promise<ProtectionStatus>
  points(): Promise<RecoveryPointListResult>
  inspectPoint(id: string): Promise<RecoveryPointInspectResult>
  restorePoint(id: string): Promise<RestoreOutcome>
  backup(): Promise<BackupOutcome>
  detect(): Promise<SafeModeResult>
}

export type StatusCardId = 'saved' | 'backedUp' | 'externalCopy'
export type StatusTone = 'ok' | 'warn' | 'danger' | 'unknown'

/** 一张三态卡：`state` 是**证据**给的取值，`tone` 只是它的展示口径。 */
export type StatusCard = {
  readonly id: StatusCardId
  readonly title: string
  readonly state: TruthState
  readonly tone: StatusTone
  readonly detail: string
}

export type PointRowView = {
  readonly id: string
  readonly generation: number
  readonly createdAt: number
  readonly operation: string
  readonly state: 'staging' | 'committed'
  readonly valid: boolean
  readonly sessions: number
  readonly files: number
  readonly bytes: number
  readonly problems: readonly string[]
}

export type ArchiveEntryId = 'export-encrypted' | 'export-plaintext' | 'import-encrypted' | 'import-plaintext'

export type ArchiveEntryView = {
  readonly id: ArchiveEntryId
  readonly label: string
  readonly direction: 'export' | 'import'
  /** `encrypted` 走加密包（.jlencarc），`plaintext` 走明文归档（.zip/.json）。 */
  readonly format: 'encrypted' | 'plaintext'
  readonly wired: boolean
  /** 不可用时的原因；`wired: true` 且非只读时为 null。 */
  readonly disabledReason: string | null
}

export type SafeModeBanner = {
  readonly active: boolean
  readonly reasons: readonly string[]
  readonly message: string
}

export type PointsSection = {
  readonly ok: boolean
  readonly rows: readonly PointRowView[]
  readonly verified: number
  /** 读不到目录 / 未接线时的原因；`ok:true` 时为 null。 */
  readonly problem: string | null
}

export type DataProtectionView = {
  readonly status: readonly StatusCard[]
  readonly points: PointsSection
  readonly archive: readonly ArchiveEntryView[]
  readonly safeMode: SafeModeBanner
  /** 屏上要显示的问题清单（读不到、未接线、两处真源矛盾…）。空数组 = 没发现问题。 */
  readonly problems: readonly string[]
  readonly readOnly: boolean
  /** 显式未接线清单（屏幕拿它做「本机还没接上什么」的说明区）。 */
  readonly notWired: readonly string[]
  readonly asOf: number
}

export type ScreenDeps = {
  /** 装配好的 F15 用例；`null` = 没接线（整屏降级为「未接线」，按钮全禁用）。 */
  readonly surface: ProtectionSurface | null
  /** 只读安全模式（启动进 recovery，或本屏 detect() 判为安全模式）。 */
  readonly readOnly: boolean
  readonly now: () => number
  /** 归档端口的接线状态（今天都没有：加密包容器 / 明文归档端口属 P4）。 */
  readonly archives?: {
    readonly encryptedWired?: boolean
    readonly plaintextWired?: boolean
  }
}

const ERROR_SLICE = 160

const describeError = (error: unknown): string => String(error).slice(0, ERROR_SLICE)

// ───────────────────────────────────────────── 三态卡片

const SAVED_DETAIL: Readonly<Record<TruthState, string>> = {
  yes: '存储已确认落盘',
  no: '本次运行没有收到写入确认',
  unknown: '没有接入存储写入确认：无法断言「已保存」',
}

const toneOfStatus = (id: StatusCardId, state: TruthState): StatusTone => {
  if (state === 'unknown') {
    // unknown 不许画成绿色，也不许画成红色：它只是「不知道」，两种颜色都会误导。
    return 'unknown'
  }
  if (id === 'backedUp') {
    // 没有通过校验的恢复点是最危险的一种「看起来没事」。
    return state === 'yes' ? 'ok' : 'danger'
  }
  return state === 'yes' ? 'ok' : 'warn'
}

const cardsOf = (status: ProtectionStatus): readonly StatusCard[] => [
  {
    id: 'saved',
    title: '已保存',
    state: status.saved.state,
    tone: toneOfStatus('saved', status.saved.state),
    detail: status.saved.note || SAVED_DETAIL[status.saved.state],
  },
  {
    id: 'backedUp',
    title: '已备份（本机恢复点）',
    state: status.backedUp.state,
    tone: toneOfStatus('backedUp', status.backedUp.state),
    detail:
      status.backedUp.note ||
      `校验通过的恢复点 ${status.backedUp.verifiedPoints} / 共 ${status.backedUp.points}`,
  },
  {
    id: 'externalCopy',
    title: '已存设备外副本',
    state: status.externalCopy.state,
    tone: toneOfStatus('externalCopy', status.externalCopy.state),
    detail: status.externalCopy.note || '用户没有登记外部副本：本层不推断「已另存」',
  },
]

const unknownCards = (reason: string): readonly StatusCard[] =>
  (['saved', 'backedUp', 'externalCopy'] as const).map((id) => ({
    id,
    title: id === 'saved' ? '已保存' : id === 'backedUp' ? '已备份（本机恢复点）' : '已存设备外副本',
    state: 'unknown' as const,
    tone: 'unknown' as const,
    detail: reason,
  }))

// ───────────────────────────────────────────── 快照历史

const problemsOfPoint = (row: RecoveryPointRow): readonly string[] => {
  const problems: string[] = []
  if (row.state !== 'committed') {
    problems.push(`这一代还没提交（${row.state}）`)
  }
  if (!row.valid) {
    problems.push(`校验不通过：${row.invalidReasons.join('; ') || 'unverified'}`)
  }
  if (row.missing > 0) {
    problems.push(`缺 ${row.missing} 个对象`)
  }
  return problems
}

const toPointRow = (row: RecoveryPointRow): PointRowView => ({
  id: row.id,
  generation: row.generation,
  createdAt: row.createdAt,
  operation: row.operation,
  state: row.state,
  valid: row.valid,
  sessions: row.sessions,
  files: row.files,
  bytes: row.bytes,
  problems: problemsOfPoint(row),
})

// ───────────────────────────────────────────── 归档入口

const ARCHIVE_LABELS: Readonly<Record<ArchiveEntryId, { label: string; direction: 'export' | 'import'; format: 'encrypted' | 'plaintext' }>> = {
  'export-encrypted': { label: '导出加密归档', direction: 'export', format: 'encrypted' },
  'export-plaintext': { label: '导出明文归档', direction: 'export', format: 'plaintext' },
  'import-encrypted': { label: '导入加密归档', direction: 'import', format: 'encrypted' },
  'import-plaintext': { label: '导入明文归档', direction: 'import', format: 'plaintext' },
}

const ARCHIVE_UNWIRED_REASON = {
  encrypted: '未接线：加密归档容器（.jlencarc 打包 + 密钥端口）尚未装配到移动端',
  plaintext: '未接线：明文归档的导出/导入端口（F09 history 的读口与导入事务）尚未装配到移动端',
} as const

const archiveOf = (deps: ScreenDeps): readonly ArchiveEntryView[] => {
  const encryptedWired = deps.archives?.encryptedWired === true
  const plaintextWired = deps.archives?.plaintextWired === true
  const entries: ArchiveEntryView[] = []
  for (const id of Object.keys(ARCHIVE_LABELS) as ArchiveEntryId[]) {
    const meta = ARCHIVE_LABELS[id]
    const wired = meta.format === 'encrypted' ? encryptedWired : plaintextWired
    const reason = wired
      ? meta.direction === 'import' && deps.readOnly
        ? '只读安全模式：禁止导入（导入会覆盖现场）'
        : null
      : ARCHIVE_UNWIRED_REASON[meta.format]
    entries.push({
      id,
      label: meta.label,
      direction: meta.direction,
      format: meta.format,
      // 「接线了但只读模式下禁用」与「压根没接线」是两件事，用两个字段分别表达。
      wired,
      disabledReason: reason,
    })
  }
  return entries
}

// ───────────────────────────────────────────── 视图

const unavailableView = (deps: ScreenDeps, reason: string): DataProtectionView => ({
  status: unknownCards(reason),
  points: { ok: false, rows: [], verified: 0, problem: reason },
  archive: archiveOf(deps),
  safeMode: {
    active: true,
    reasons: [reason],
    message: '数据保护用例没有装配：本屏只读，所有写动作禁用',
  },
  problems: [reason],
  readOnly: true,
  notWired: [reason],
  asOf: deps.now(),
})

/**
 * 造整屏视图。**不抛错**：任何一个用例读失败都折成 `problems` 里的一条事实，
 * 屏幕照实展示（不是白屏，也不是「一切正常」）。
 */
export const buildDataProtectionView = async (deps: ScreenDeps): Promise<DataProtectionView> => {
  if (deps.surface === null) {
    return unavailableView(deps, '未接线：F15 的五个用例没有装配（缺数据保护端口）')
  }
  const surface = deps.surface
  const problems: string[] = []

  const statusResult = await surface.status().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  const pointsResult = await surface.points().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  const safeModeResult = await surface.detect().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )

  const status = statusResult.ok ? cardsOf(statusResult.value) : unknownCards('读取保护状态失败')
  if (!statusResult.ok) {
    problems.push(`读取保护状态失败：${describeError(statusResult.error)}`)
  }

  let points: PointsSection
  if (!pointsResult.ok) {
    points = { ok: false, rows: [], verified: 0, problem: `读取恢复点目录失败：${describeError(pointsResult.error)}` }
    problems.push(points.problem as string)
  } else if (!pointsResult.value.ok) {
    const readProblem = `恢复点目录读不到（${pointsResult.value.reason}）：${pointsResult.value.detail}`
    points = { ok: false, rows: [], verified: 0, problem: readProblem }
    problems.push(readProblem)
  } else {
    const rows = pointsResult.value.points.map(toPointRow)
    points = { ok: true, rows, verified: pointsResult.value.verified, problem: null }
    for (const row of rows) {
      if (row.problems.length > 0) {
        problems.push(`恢复点 ${row.id}：${row.problems.join('；')}`)
      }
    }
  }

  // 安全模式：读不到就当安全模式（失败关闭）。宁可让用户多点一次「确认」，也不许在证据缺失时放行写操作。
  const safeMode: SafeModeBanner = safeModeResult.ok
    ? {
        active: safeModeResult.value.safeMode,
        reasons: [...safeModeResult.value.reasons],
        message: safeModeResult.value.safeMode
          ? '只读安全模式：本次启动的状态不可信，禁止写入，只允许查看与导出'
          : '状态一致，可正常读写',
      }
    : {
        active: true,
        reasons: [`safe-mode-detect-failed:${describeError(safeModeResult.error)}`],
        message: '安全模式判定失败：按只读处理（不猜「一切正常」）',
      }
  if (!safeModeResult.ok) {
    problems.push('安全模式判定失败：按只读处理')
  }

  const readOnly = deps.readOnly || safeMode.active
  const notWired = archiveOf(deps)
    .filter((entry) => !entry.wired)
    .map((entry) => entry.label)

  return {
    status,
    points,
    archive: archiveOf({ ...deps, readOnly }),
    safeMode,
    problems,
    readOnly,
    notWired,
    asOf: deps.now(),
  }
}

// ───────────────────────────────────────────── 恢复前预览

export type DiffView = { readonly sessions: DiffCount; readonly files: DiffCount }

export type RestorePreviewView =
  | { readonly ok: false; readonly pointId: string; readonly reason: string; readonly detail: string }
  | {
      readonly ok: true
      readonly pointId: string
      /** 这一代里有几个会话会被写回现场（= `preview.counts.sessions`）。 */
      readonly willOverwriteSessions: number
      readonly files: number
      readonly messages: number
      readonly missing: number
      /** 与现场的逐对象差异；`null` = 端口没给现场只读视图（差异未知，不按 0 展示）。 */
      readonly diff: DiffView | null
      /** 目录行说的人数与预览说的人数不一致时的矛盾（不挑一个数字显示）。 */
      readonly countMismatch: { readonly rowSessions: number; readonly previewSessions: number } | null
      readonly warnings: readonly string[]
    }

/**
 * 恢复前预览：**只看不写**。展示「将覆盖多少会话 + 与现场的差异」。
 */
export const previewRestore = async (pointId: string, deps: ScreenDeps): Promise<RestorePreviewView> => {
  if (deps.surface === null) {
    return { ok: false, pointId, reason: 'not-wired', detail: '数据保护用例未接线，无法预览' }
  }
  let inspected: RecoveryPointInspectResult
  try {
    inspected = await deps.surface.inspectPoint(pointId)
  } catch (error) {
    return { ok: false, pointId, reason: 'unreadable', detail: describeError(error) }
  }
  if (!inspected.ok) {
    return { ok: false, pointId, reason: inspected.reason, detail: inspected.detail }
  }
  const preview = inspected.preview
  const rowSessions = inspected.point.sessions
  const previewSessions = preview.counts.sessions
  const warnings: string[] = []
  if (preview.diff === null) {
    warnings.push('没有现场只读视图：与当前数据的差异未知（不按「无差异」处理）')
  }
  if (inspected.point.state !== 'committed') {
    warnings.push('这一代还没提交，恢复会被拒')
  }
  if (!inspected.point.valid) {
    warnings.push('这一代逐对象校验未通过，恢复会被拒')
  }
  return {
    ok: true,
    pointId,
    willOverwriteSessions: previewSessions,
    files: preview.counts.files,
    messages: preview.counts.messages,
    missing: preview.counts.missing,
    diff: preview.diff === null ? null : { sessions: preview.diff.sessions, files: preview.diff.files },
    countMismatch: rowSessions === previewSessions ? null : { rowSessions, previewSessions },
    warnings,
  }
}

// ───────────────────────────────────────────── 恢复

/**
 * 恢复被拒的原因码：全部来自删除合同 / 归属隔离（`deletionContract.DeletionContractCode`）与
 * 墓碑后端。**这几类必须被显式翻译**：把「被墓碑拒绝」说成「恢复失败，请重试」会让用户
 * 反复点一个永远不会成功的按钮，也会掩盖「这份快照里有你已永久删除的东西」这个事实。
 */
export const TOMBSTONE_REFUSAL_CODES: readonly string[] = [
  'restore-point-erased',
  'restore-point-empty',
  'scope-erased',
  'tombstone-shape',
  'tombstone-version',
  'tombstones-unavailable',
]

export const SCOPE_REFUSAL_CODES: readonly string[] = [
  'scope-mismatch',
  'scope-unknown',
  'key-ring-unreadable',
  'key-erased',
  'generation-missing',
]

export type RestoreRefusalReason = 'tombstone' | 'scope' | 'inconsistent' | 'port'

export type RestoreAttempt =
  | {
      readonly status: 'blocked'
      readonly reason: 'not-wired' | 'read-only'
      readonly message: string
    }
  | {
      readonly status: 'restored'
      readonly recoveryPointId: string
      readonly sessions: number
      readonly files: number
      readonly missingFiles: number
      readonly rollbackPointIds: readonly string[]
    }
  | {
      readonly status: 'refused'
      readonly reason: RestoreRefusalReason
      readonly code: string
      readonly message: string
      readonly rollbackPointIds: readonly string[]
    }

const refusalReasonOf = (code: string): RestoreRefusalReason => {
  if (TOMBSTONE_REFUSAL_CODES.includes(code)) {
    return 'tombstone'
  }
  if (SCOPE_REFUSAL_CODES.includes(code)) {
    return 'scope'
  }
  return 'port'
}

const refusalMessage = (reason: RestoreRefusalReason, code: string, detail: string): string => {
  if (reason === 'tombstone') {
    // DS06/B12：这一代的某些对象已被永久删除，恢复会把它复活 —— 因此拒绝，且这是**正确行为**。
    return `恢复被墓碑判定拒绝（${code}）：这一代里含你已永久删除的内容，不允许装回来。${detail}`
  }
  if (reason === 'scope') {
    return `恢复被归属/密钥判定拒绝（${code}）：这份快照不属于当前账号，或它的密钥已被擦除。${detail}`
  }
  return `恢复失败（${code}）：${detail}`
}

/**
 * 执行恢复。三条顺序不可换：未接线 → 只读 → 调端口。
 * `readOnly` 时**一次都不调** `restorePoint`（负向对照：注入一个会记账的端口，确认调用次数为 0）。
 */
export const applyRestore = async (pointId: string, deps: ScreenDeps): Promise<RestoreAttempt> => {
  if (deps.surface === null) {
    return { status: 'blocked', reason: 'not-wired', message: '数据保护用例未接线，恢复入口不可用' }
  }
  if (deps.readOnly) {
    return { status: 'blocked', reason: 'read-only', message: '只读安全模式：禁止恢复（恢复会覆盖现场）' }
  }
  let outcome: RestoreOutcome
  try {
    outcome = await deps.surface.restorePoint(pointId)
  } catch (error) {
    return {
      status: 'refused',
      reason: 'port',
      code: 'restore-threw',
      message: `恢复入口抛错：${describeError(error)}`,
      rollbackPointIds: [],
    }
  }
  if (outcome.ok) {
    return {
      status: 'restored',
      recoveryPointId: outcome.recoveryPointId,
      sessions: outcome.restored.sessions,
      files: outcome.restored.files,
      missingFiles: outcome.restored.missingFiles,
      rollbackPointIds: [...outcome.rollbackPointIds],
    }
  }
  const reason = outcome.reason === 'inconsistent-result' ? 'inconsistent' : refusalReasonOf(outcome.code)
  return {
    status: 'refused',
    reason,
    code: outcome.code,
    message: refusalMessage(reason, outcome.code, outcome.detail),
    rollbackPointIds: [...outcome.rollbackPointIds],
  }
}

/** 「立即备份」入口：同样先看接线与只读。 */
export type BackupAttempt =
  | { readonly status: 'blocked'; readonly reason: 'not-wired' | 'read-only'; readonly message: string }
  | { readonly status: 'done'; readonly outcome: BackupOutcome }

export const runBackup = async (deps: ScreenDeps): Promise<BackupAttempt> => {
  if (deps.surface === null) {
    return { status: 'blocked', reason: 'not-wired', message: '数据保护用例未接线，无法备份' }
  }
  if (deps.readOnly) {
    return { status: 'blocked', reason: 'read-only', message: '只读安全模式：禁止写操作（备份会写快照库）' }
  }
  return { status: 'done', outcome: await deps.surface.backup() }
}
