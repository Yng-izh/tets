/**
 * 「立即备份 / 导入」之前的**空间三级提示**（子项 B2）。判定本体直接用 W13-07 的
 * `judgeWriteSpace`（既有实现，本包不重写），这一层只做两件事：
 *
 *   1. 把四种 verdict 翻成**用户能行动的文案 key**（够 / 余量低 / 空间不足 / 无法确认）；
 *   2. 钉住一条口径：`block-unknown-large` **只能**说「无法确认空间是否足够」，
 *      **绝不能**说「空间不足」—— 谎报「不足」会让用户去删别人的文件（而实际上可能只是读不到余量）。
 *
 * 所以判定不是「按 kind 查表」那么随意：`SPACE_TEXT` 表把每个 tier 绑到**唯一**一组 key，
 * 且用例逐条核对「unknown 组里不含 insufficient 的 key」。空间不足与无法确认是两条互补的路径，
 * 任何交叉都会在用例里红。
 */
import { judgeWriteSpace } from '../../../../../src/features/data-protection/index.js'
import type { WriteSpaceVerdict } from '../../../../../src/features/data-protection/index.js'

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

const tierOf = (verdict: WriteSpaceVerdict): SpaceTier => {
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
 * 备份/导入前的空间预判。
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
  const tier = tierOf(verdict)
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
