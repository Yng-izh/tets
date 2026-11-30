/**
 * 「立即备份 / 导入 / 恢复 / 迁移」之前的**空间三级提示**（子项 B2 + S08 真实空间预算）。
 *
 * 两层，各管一件事：
 *
 *   1. `planBackupSpace`（W13-07 口径，保留）：只吃「一个负载字节数」，判定走 `judgeWriteSpace`
 *      的四档（够 / 余量低 / 不足 / 无法确认）。它回答的是「写这么多字节放不放得下」。
 *   2. `planOperationSpace`（S08 新增，**页面主用**）：吃**真实体积来源**（主库 + 附件/素材），
 *      按操作类型（备份 / 恢复 / 导入 / 迁移）算出**分项明细 + 差额**，判定走 core 的
 *      `planSpaceBudget`。它回答的是「这次操作整个生命周期要多少盘、还差多少」。
 *
 * 两者都钉同一条口径：`block-unknown-large` / `unknown` **只能**说「无法确认空间是否足够」，
 * **绝不能**说「空间不足」—— 谎报「不足」会让用户去删别人的文件（而实际上可能只是读不到余量）。
 * S08 另外把这条从「文案不混」升级成「结构不混」：`blockedBy` 只有 `insufficient` / `unknown` / `null`
 * 三种取值，界面据此渲染两组互斥的文案与操作（前者引导清理，后者引导确认余量/重试探测）。
 *
 * 为什么不能只保留 `planBackupSpace`：审查指出页面传的是 `payloadBytes: 0` —— 零负载永远放行，
 * 等于没做预算。0 不是「小」，0 是「不知道」被写成了「没有」。
 */
import { judgeWriteSpace, planSpaceBudget } from '@jingluo/core/data-protection'
import type {
  DataVolume,
  SpaceBudget,
  SpaceBudgetLine,
  SpaceBudgetStatus,
  SpaceOperation,
  WriteSpaceVerdict,
} from '@jingluo/core/data-protection'

import { formatByteSize } from '../../../../../src/utils/formatBytes.js'

/** 用户看到的三级（实际四档，因为「无法确认」不是「不足」）。 */
export type SpaceTier = 'sufficient' | 'low-headroom' | 'insufficient' | 'unknown-large'

export interface SpaceText {
  readonly titleKey: string
  readonly bodyKey: string
}

/** 每个 tier 的唯一文案组。`insufficient` 与 `unknown-large` **不共用**任何一个 key。 */
export const SPACE_TEXT: Readonly<Record<SpaceTier, SpaceText>> = Object.freeze({
  sufficient: { titleKey: 'protection.space.allow.title', bodyKey: 'protection.space.allow.body' },
  'low-headroom': { titleKey: 'protection.space.warn.title', bodyKey: 'protection.space.warn.body' },
  insufficient: { titleKey: 'protection.space.insufficient.title', bodyKey: 'protection.space.insufficient.body' },
  'unknown-large': { titleKey: 'protection.space.unknown.title', bodyKey: 'protection.space.unknown.body' },
})

export interface BackupSpaceView extends SpaceText {
  readonly tier: SpaceTier
  /** 是否可以落盘（false 时按钮应当 disabled 并显示 title/body） */
  readonly allow: boolean
  readonly freeBytes: number | null
  readonly payloadBytes: number | null
  readonly requiredBytes: number | null
  /** 是否有确定的空间结论（unknown-large 是 false：结论是「不知道」） */
  readonly conclusive: boolean
}

/** 阻断原因：**互斥**的两条路径。null = 没被阻断。 */
export type SpaceBlockedBy = 'insufficient' | 'unknown' | null

/**
 * 按操作类型算出来的预算视图（S08）。**扩展** `BackupSpaceView` 而不是替换它：
 * 屏幕原有的三档文案与按钮禁用逻辑一行都不用改，新增的是可解释的明细与差额。
 */
export interface OperationSpaceView extends BackupSpaceView {
  readonly operation: SpaceOperation
  readonly status: SpaceBudgetStatus
  /** `insufficient` = 有数字的「不足」；`unknown` = 没数字的「无法确认」。二者不合并。 */
  readonly blockedBy: SpaceBlockedBy
  /** 差额 = free − required（负数 = 还差多少）；未知则 null。 */
  readonly deltaBytes: number | null
  /** 缺哪几项（`main-store` / `assets` / `free-bytes`）：界面要说清「不知道的是什么」。 */
  readonly unknownParts: readonly string[]
  /** 分项明细（主库 / 附件 / 保护点 / 暂存 / 撤销 / 加密 / 余量），含每项份数。 */
  readonly lines: readonly SpaceBudgetLine[]
  /** 操作合计份数（备份 3 / 导入 4 / 恢复 5 / 迁移 7）。 */
  readonly operationMultiplier: number
  /** 可直接渲染的正文（带真实数字与缺项）；null = 用 `bodyKey` 的 i18n 文案。 */
  readonly detailText: string | null
  readonly budget: SpaceBudget
}

const tierOfVerdict = (verdict: WriteSpaceVerdict): SpaceTier => {
  switch (verdict.kind) {
    case 'allow-with-warning':
      return 'low-headroom'
    case 'block-insufficient':
      return 'insufficient'
    case 'block-unknown-large':
      return 'unknown-large'
    case 'allow':
    default:
      return 'sufficient'
  }
}

/**
 * 备份/导入前的空间预判（W13-07 口径：只吃一个负载字节数）。
 *
 * `allow` 的两条分支共用「空间足够」的标题，但正文分开：
 *   · 空间已知 → `protection.space.allow.body`（带具体字节数）
 *   · 空间未知但负载小（≤8 MiB 的放行阈值）→ `protection.space.unknown.smallAllow`
 *     （说明「系统没给余量，但这次很小，照常写」——不假装知道余量）
 */
export const planBackupSpace = (input: {
  readonly freeBytes?: number | null
  readonly payloadBytes?: number | null
  readonly headroomRatio?: number | null
}): BackupSpaceView => {
  const verdict = judgeWriteSpace({
    freeBytes: input.freeBytes ?? null,
    payloadBytes: input.payloadBytes ?? null,
    headroomRatio: input.headroomRatio ?? null,
  })
  const tier = tierOfVerdict(verdict)
  const text = SPACE_TEXT[tier]
  const smallAllow = tier === 'sufficient' && verdict.freeBytes === null
  return {
    tier,
    titleKey: text.titleKey,
    bodyKey: smallAllow ? 'protection.space.unknown.smallAllow' : text.bodyKey,
    allow: verdict.kind === 'allow' || verdict.kind === 'allow-with-warning',
    freeBytes: verdict.freeBytes,
    payloadBytes: verdict.payloadBytes,
    requiredBytes: verdict.requiredBytes,
    conclusive: tier !== 'unknown-large',
  }
}

/** 未知项 → 人话（界面要说清「不知道的是什么」，不能只写「未知」）。 */
const UNKNOWN_PART_LABEL: Readonly<Record<string, string>> = Object.freeze({
  'main-store': '主库（会话/消息）实际字节',
  assets: '附件与素材实际字节',
  'free-bytes': '设备剩余空间',
})

const formatOrDash = (bytes: number | null): string =>
  bytes === null || !Number.isFinite(bytes) || bytes < 0 ? '—' : formatByteSize(bytes)

const describeUnknown = (unknownParts: readonly string[]): string =>
  unknownParts.length === 0
    ? '未知'
    : unknownParts.map((part) => UNKNOWN_PART_LABEL[part] ?? part).join('、')

/**
 * 按**真实体积**算一次操作的空间预算视图（S08）。
 *
 * 三条结论与三条话术一一对应，不允许交叉：
 *   · `sufficient`     → 「空间足够」（带 payload / free）
 *   · `low-headroom`   → 「空间够用但余量偏低」（放行 + 警告，带建议 required）
 *   · `insufficient`   → 「空间不足」+ **还差多少**（有数字，引导清理）
 *   · `unknown`        → 「无法确认空间是否足够」+ **缺哪几项**（没数字，引导确认/重试；`allow:false`）
 */
export const planOperationSpace = (input: {
  readonly operation?: SpaceOperation | null
  readonly volume?: DataVolume | null
  readonly freeBytes?: number | null
  readonly dedupeRatio?: number | null
  readonly encrypted?: boolean | null
  readonly headroomRatio?: number | null
}): OperationSpaceView => {
  const budget = planSpaceBudget({
    operation: input.operation ?? 'backup',
    volume: input.volume ?? null,
    freeBytes: input.freeBytes ?? null,
    dedupeRatio: input.dedupeRatio ?? null,
    encrypted: input.encrypted ?? null,
    headroomRatio: input.headroomRatio ?? null,
  })
  const tier: SpaceTier = budget.status === 'unknown' ? 'unknown-large' : budget.status
  const text = SPACE_TEXT[tier]
  const blockedBy: SpaceBlockedBy =
    budget.status === 'insufficient' ? 'insufficient' : budget.status === 'unknown' ? 'unknown' : null

  let detailText: string | null = null
  if (budget.status === 'insufficient') {
    const shortfall = budget.deltaBytes === null ? null : Math.abs(budget.deltaBytes)
    detailText =
      `空间不足：本次${OPERATION_LABEL[budget.operation]}需要 ${formatOrDash(budget.requiredBytes)}` +
      `（主库 ${formatOrDash(budget.mainStoreBytes)} + 附件 ${formatOrDash(budget.assetBytes)} 等 ${String(
        budget.lines.length,
      )} 项），设备只剩 ${formatOrDash(budget.freeBytes)}` +
      `${shortfall === null ? '' : `，还差 ${formatOrDash(shortfall)}`}。请先清理空间再试。`
  } else if (budget.status === 'unknown') {
    detailText =
      `无法确认空间是否足够：读不到${describeUnknown(budget.unknownParts)}，` +
      `无法按真实数据体积算出需要多少空间。${OPERATION_LABEL[budget.operation]}属于高风险操作，已拒绝执行` +
      '（不会把「不知道」当成「够」）。'
  } else if (budget.status === 'low-headroom') {
    detailText =
      `本次${OPERATION_LABEL[budget.operation]}要写 ${formatOrDash(budget.payloadBytes)}，` +
      `可用 ${formatOrDash(budget.freeBytes)}，低于安全余量（建议 ${formatOrDash(budget.requiredBytes)}）。`
  }

  return {
    operation: budget.operation,
    status: budget.status,
    tier,
    titleKey: text.titleKey,
    bodyKey: text.bodyKey,
    allow: budget.allow,
    freeBytes: budget.freeBytes,
    payloadBytes: budget.payloadBytes,
    requiredBytes: budget.requiredBytes,
    conclusive: budget.conclusive,
    blockedBy,
    deltaBytes: budget.deltaBytes,
    unknownParts: budget.unknownParts,
    lines: budget.lines,
    operationMultiplier: budget.operationMultiplier,
    detailText,
    budget,
  }
}

/** 操作 → 人话（只用于拼 detailText，不参与 i18n key）。 */
const OPERATION_LABEL: Readonly<Record<SpaceOperation, string>> = Object.freeze({
  backup: '备份',
  restore: '恢复',
  import: '导入',
  migration: '迁移',
})

/** 运行期判定：这份视图是不是「按操作算的预算」（屏幕据此决定要不要渲染明细）。 */
export const isOperationSpaceView = (space: BackupSpaceView): space is OperationSpaceView =>
  Array.isArray((space as OperationSpaceView).lines)

/** 「空间不足」组的全部 key（用例用它证明 unknown 组没混进来）。 */
export const INSUFFICIENT_KEYS: readonly string[] = Object.freeze([
  SPACE_TEXT.insufficient.titleKey,
  SPACE_TEXT.insufficient.bodyKey,
])

/** 「无法确认」组的全部 key。 */
export const UNKNOWN_SPACE_KEYS: readonly string[] = Object.freeze([
  SPACE_TEXT['unknown-large'].titleKey,
  SPACE_TEXT['unknown-large'].bodyKey,
])
