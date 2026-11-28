/**
 * 恢复点列表（子项 B3）：时间 / 操作名 / 会话数 / 对象数 / 是否有效，以及 `protectIds` 命中项
 * 的「受保护，不会被自动清理」标记。
 *
 * 三条口径：
 *   L1 读不到目录 ≠ 没有备份：`unreadable` 是独立状态，屏幕必须显示「读不到」而不是空列表
 *      （空列表会让用户以为「不需要备份」而去做破坏性操作）；
 *   L2 「有恢复点」与「这一代读得回来」是两件事：`valid` 只由逐对象校验决定，不算就是不算；
 *   L3 `protectIds` 命中的项**永远**带受保护标记（它是本次恢复的目标 / 刚用来恢复的那一代），
 *      与保留策略无关 —— 标记来自集合判断，不是来自「最新的那几个」。
 *
 * 纯函数：不读时间（时间戳由上游 `RecoveryPointRow.createdAt` 给），不做 IO。
 */
export interface RecoveryPointInput {
  readonly id: string
  readonly generation: number
  readonly createdAtMs: number
  /** 操作名（`manual-backup` / `pre-restore-safety` / …）；空串按「未记录」显示 */
  readonly operation: string
  readonly sessions: number
  /** 对象数 = files + missing（快照声明的对象总量） */
  readonly files: number
  readonly missing: number
  readonly valid: boolean
  readonly invalidReasons: readonly string[]
  /** staging = 写到一半的残留，不算可用恢复点 */
  readonly state: 'staging' | 'committed'
}

export type RecoveryPointListStatus = 'ok' | 'empty' | 'unreadable'

export interface RecoveryPointItemView {
  readonly id: string
  readonly generation: number
  /** 时间由屏幕用 Intl 格式化（VM 只给毫秒，不引本地化库） */
  readonly createdAtMs: number
  readonly operationText: string
  readonly sessions: number
  readonly objects: number
  readonly missing: number
  readonly sessionsKey: string
  readonly objectsKey: string
  readonly valid: boolean
  readonly validKey: string
  readonly invalidDetail: string | null
  /** 受保护（`protectIds` 命中）：不会被自动清理 */
  readonly protected: boolean
  readonly protectKey: string
  readonly committed: boolean
  readonly selected: boolean
  readonly selectLabelKey: string
  /** 不可恢复的原因 key（staging / 校验未过）；可恢复为 null */
  readonly restoreBlockedKey: string | null
}

export interface RecoveryPointListView {
  readonly status: RecoveryPointListStatus
  readonly titleKey: string
  readonly emptyKey: string | null
  readonly unreadableKey: string | null
  readonly items: readonly RecoveryPointItemView[]
  /** 本次用于恢复 / 刚恢复过的目标集合（原样回传，便于屏幕与用例核对） */
  readonly protectedIds: readonly string[]
  readonly usableCount: number
}

export interface RecoveryPointListInput {
  readonly points: readonly RecoveryPointInput[]
  /** 必须保留的 id（本次恢复目标 / 刚用来恢复的那一代） */
  readonly protectIds?: readonly string[] | null
  readonly selectedId?: string | null
  /** 目录读失败时为 true（此时 points 一律被忽略：不显示半份列表） */
  readonly unreadable?: boolean
}

const UNRECORDED_OPERATION = '（未记录操作名）'

const describeInvalid = (reasons: readonly string[]): string =>
  reasons.length === 0 ? 'unverified' : reasons.join(' | ')

export const buildRecoveryPointList = (input: RecoveryPointListInput): RecoveryPointListView => {
  const protectedIds: string[] = (input.protectIds ?? []).filter(
    (id): id is string => typeof id === 'string' && id !== '',
  )
  const protectSet = new Set(protectedIds)

  if (input.unreadable === true) {
    return {
      status: 'unreadable',
      titleKey: 'protection.points.title',
      emptyKey: null,
      unreadableKey: 'protection.points.unreadable',
      items: [],
      protectedIds,
      usableCount: 0,
    }
  }

  if (input.points.length === 0) {
    return {
      status: 'empty',
      titleKey: 'protection.points.title',
      emptyKey: 'protection.points.empty',
      unreadableKey: null,
      items: [],
      protectedIds,
      usableCount: 0,
    }
  }

  // 新→旧：用户最先看到的是最近的一代；同代按 id 稳定排序（不依赖 Array#sort 的稳定性）
  const ordered = [...input.points].sort((a, b) => (b.createdAtMs - a.createdAtMs) || a.id.localeCompare(b.id))

  const items: RecoveryPointItemView[] = ordered.map((point) => {
    const committed = point.state === 'committed'
    const objects = point.files + point.missing
    return {
      id: point.id,
      generation: point.generation,
      createdAtMs: point.createdAtMs,
      operationText: point.operation === '' ? UNRECORDED_OPERATION : point.operation,
      sessions: point.sessions,
      objects,
      missing: point.missing,
      sessionsKey: 'protection.points.row.sessions',
      objectsKey: 'protection.points.row.objects',
      valid: point.valid === true,
      validKey: point.valid === true ? 'protection.points.valid' : 'protection.points.invalid',
      invalidDetail: point.valid === true ? null : describeInvalid(point.invalidReasons),
      protected: protectSet.has(point.id),
      protectKey: protectSet.has(point.id) ? 'protection.points.protected' : 'protection.points.notProtected',
      committed,
      selected: input.selectedId === point.id,
      selectLabelKey: input.selectedId === point.id ? 'protection.points.selected' : 'protection.points.select',
      // staging / 校验未过的代不许点恢复：点了只会把现场换成一个读不回来的状态
      restoreBlockedKey: committed && point.valid === true ? null : 'protection.points.invalid',
    }
  })

  return {
    status: 'ok',
    titleKey: 'protection.points.title',
    emptyKey: null,
    unreadableKey: null,
    items,
    protectedIds,
    usableCount: items.filter((item) => item.restoreBlockedKey === null).length,
  }
}
