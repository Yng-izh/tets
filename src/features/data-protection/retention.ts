/**
 * W13-07 / 子项 A：备份保留策略（纯函数：无 IO、无时钟、无随机，只做排序与配额）。
 *
 * 上游 2.0.2 的产品口径（#993 / #1005 / #1006）：
 *   · 手动 / 自动备份保留**最新 3 份**；
 *   · 恢复前安全备份另外保留 **K = 2** 份 —— 总上限 3 + 2 = 5；
 *   · 恢复后清理必须**豁免本次选中的那个备份**，否则用户从 A 恢复完，清理把 A 删掉，
 *     下一次恢复就没有 A 了（#1005 / #1006 报的就是这个）；
 *   · 时间戳损坏（NaN / 非数字）的备份**不得占据最新保护位**：`sort` 里 NaN 的比较恒为 false，
 *     直接排序会让它乱序落进「最新 3 份」里，把一份真的最新备份挤出去删掉。所以时间不可用的
 *     条目一律排在同桶所有可用条目之后，**不分配名额**（只有被 `protectIds` 命中才留）；
 *   · 空库 / 丢库时安全备份**不挡死恢复**（#993）：没有数据可备份就不该逼用户先备份 ——
 *     见 {@link requiresSafetyBackupBeforeRestore}。
 *
 * 为什么放在 features 层而不是 `services/chat/protection/restoreRetention.ts`：
 * 那一份管的是**快照代**（generation / dependsOn / quotaBytes / 受保护点），是内核里的
 * 存储配额算法；这里管的是**用户看得见的备份文件**（b-<ts>.zip 那一套）的「留几份」产品规则。
 * 两套输入形状完全不同，混在一起会让任何一边改口径都动到另一边的断言。本文件不 import 内核，
 * 内核也不认识这里 —— 边界见 `src/features/data-protection/README.md`。
 */

/** 手动 / 自动备份保留份数（上游 #993：最新 3 份）。 */
export const KEEP_MANUAL_DEFAULT = 3
/** 恢复前安全备份保留份数（上游 #993：K = 2）。 */
export const KEEP_SAFETY_DEFAULT = 2
/** 总上限：3 + 2 = 5。注意受保护项（恢复目标）不受这个数字约束，见下。 */
export const MAX_TOTAL_BACKUPS = KEEP_MANUAL_DEFAULT + KEEP_SAFETY_DEFAULT

/** 备份种类：`manual` = 手动 / 自动备份；`safety` = 恢复前安全备份。 */
export type BackupSetKind = 'manual' | 'safety'

export type RetentionEntry = {
  readonly id: string
  /** 缺省 / 非法值按 `manual` 处理：宁可早点淘汰，也不让一条脏 kind 撑出无限保留。 */
  readonly kind?: BackupSetKind | string | null
  /** 毫秒时间戳。**容许 NaN / null / undefined**（真实世界里确实会出现解析失败的备份名）。 */
  readonly createdAt?: number | null
  /** 只用于展示，本策略不按体积淘汰（体积归内核的 quotaBytes）。 */
  readonly bytes?: number
}

export type RetentionInput = {
  readonly entries: readonly RetentionEntry[]
  /** 手动 / 自动备份保留份数，缺省 3。 */
  readonly keepManual?: number
  /** 安全备份保留份数，缺省 2。 */
  readonly keepSafety?: number
  /** 必须保留的 id（本次恢复选中的那个备份）。命中即永不删除，且**不占用**上面两个名额。 */
  readonly protectIds?: readonly string[] | null
}

export type RetentionPlan = {
  /** 保留的 id：新→旧（时间不可用的排最后，按 id 升序）。 */
  keep: string[]
  /** 删除的 id：旧→新（时间不可用的排最前，它们优先被淘汰）。 */
  remove: string[]
  /** 每个出现过的 id 的判定依据（机器可读代码，见文件头的代码表）。 */
  reasons: Record<string, string[]>
}

/**
 * reasons 里会出现的代码：
 *
 * | 代码 | 含义 |
 * |---|---|
 * | `newest-manual` | 落在「最新 3 份手动 / 自动备份」名额里 |
 * | `newest-safety` | 落在「最新 2 份恢复前安全备份」名额里 |
 * | `protected` | `protectIds` 命中：本次恢复目标，清理不得删除（不占名额） |
 * | `over-manual-quota` | 手动桶名额已满，且不在保护集里 → 删 |
 * | `over-safety-quota` | 安全桶名额已满，且不在保护集里 → 删 |
 * | `timestamp-unusable` | 时间戳损坏（NaN / 缺失 / 非数字）：不占最新保护位，且不在保护集里 → 删 |
 */

/** 时间戳可用 = 有限数字（NaN / Infinity / 非数字一律不可用）。 */
export const isUsableTimestamp = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const kindOf = (entry: RetentionEntry): BackupSetKind => (entry.kind === 'safety' ? 'safety' : 'manual')

const clampKeep = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback
  }
  const floor = Math.floor(value)
  return floor > 0 ? floor : 0
}

/** 时间可用的条目按 createdAt 降序 + id 升序（稳定）；不可用的整段排在后面。 */
const compareKeepOrder = (a: RetentionEntry, b: RetentionEntry): number => {
  const aOk = isUsableTimestamp(a.createdAt)
  const bOk = isUsableTimestamp(b.createdAt)
  if (aOk && bOk) {
    const diff = (b.createdAt as number) - (a.createdAt as number)
    return diff !== 0 ? diff : a.id.localeCompare(b.id)
  }
  // 可用的永远排在不可用的前面：这就是「NaN 不占最新位」的机械实现。
  if (aOk !== bOk) {
    return aOk ? -1 : 1
  }
  return a.id.localeCompare(b.id)
}

/** 淘汰顺序 = keep 顺序的反面：时间不可用的先删，然后最旧的先删。 */
const compareRemoveOrder = (a: RetentionEntry, b: RetentionEntry): number => -compareKeepOrder(a, b)

/** 同 id 重复出现只认第一条（避免调用方拼错列表时把一份备份算两次）。 */
const dedupeById = (entries: readonly RetentionEntry[]): RetentionEntry[] => {
  const seen = new Set<string>()
  const out: RetentionEntry[] = []
  for (const entry of entries ?? []) {
    if (!entry || typeof entry.id !== 'string' || entry.id === '' || seen.has(entry.id)) {
      continue
    }
    seen.add(entry.id)
    out.push(entry)
  }
  return out
}

/**
 * 保留策略：给定备份清单，算出「留哪些 / 删哪些 / 为什么」。
 *
 * 三条不可退让的性质（用例逐条钉住）：
 * 1. **受保护项永不被删**，即使它比所有名额都旧、即使时间戳是 NaN；
 * 2. **NaN 时间戳不占最新位**：3 份正常 + 1 份 NaN、名额 3 → 删的是那份 NaN；
 * 3. **纯函数**：同一输入必得同一输出（排序是全序，不依赖 `Array#sort` 的稳定性）。
 */
export const planRetention = (input: RetentionInput): RetentionPlan => {
  const keepManual = clampKeep(input?.keepManual, KEEP_MANUAL_DEFAULT)
  const keepSafety = clampKeep(input?.keepSafety, KEEP_SAFETY_DEFAULT)
  const protectedIds = new Set<string>(
    (input?.protectIds ?? []).filter((id): id is string => typeof id === 'string' && id !== '')
  )
  const entries = dedupeById(input?.entries ?? [])

  const reasons: Record<string, string[]> = {}
  const mark = (id: string, code: string): void => {
    const list = reasons[id]
    if (list) {
      if (!list.includes(code)) {
        list.push(code)
      }
      return
    }
    reasons[id] = [code]
  }

  const buckets: Record<BackupSetKind, { dated: RetentionEntry[]; undated: RetentionEntry[] }> = {
    manual: { dated: [], undated: [] },
    safety: { dated: [], undated: [] },
  }
  for (const entry of entries) {
    const bucket = buckets[kindOf(entry)]
    if (isUsableTimestamp(entry.createdAt)) {
      bucket.dated.push(entry)
    } else {
      bucket.undated.push(entry)
    }
  }

  const keepSet = new Set<string>()
  for (const kind of ['manual', 'safety'] as const) {
    const quota = kind === 'manual' ? keepManual : keepSafety
    const bucket = buckets[kind]
    bucket.dated.sort((a, b) => (b.createdAt as number) - (a.createdAt as number) || a.id.localeCompare(b.id))
    bucket.undated.sort((a, b) => a.id.localeCompare(b.id))
    // 只从「时间可用」的条目里分配名额；undated 一个名额都不给（NaN 不占最新位）。
    for (const entry of bucket.dated.slice(0, quota)) {
      keepSet.add(entry.id)
      mark(entry.id, kind === 'manual' ? 'newest-manual' : 'newest-safety')
    }
  }

  // 豁免在名额分配之后叠加：它既不被删，也不把别的正常备份挤出去。
  for (const entry of entries) {
    if (protectedIds.has(entry.id)) {
      keepSet.add(entry.id)
      mark(entry.id, 'protected')
    }
  }

  for (const entry of entries) {
    if (keepSet.has(entry.id)) {
      continue
    }
    if (!isUsableTimestamp(entry.createdAt)) {
      mark(entry.id, 'timestamp-unusable')
    } else {
      mark(entry.id, kindOf(entry) === 'manual' ? 'over-manual-quota' : 'over-safety-quota')
    }
  }

  return {
    keep: entries.filter((entry) => keepSet.has(entry.id)).sort(compareKeepOrder).map((entry) => entry.id),
    remove: entries.filter((entry) => !keepSet.has(entry.id)).sort(compareRemoveOrder).map((entry) => entry.id),
    reasons,
  }
}

// ───────────────────────────────────── 空库 / 丢库：安全备份不挡死恢复（#993）

export type SafetyBackupGateInput = {
  /** 现场可被快照的对象数（会话 + 消息 + 原件）。0 = 空库。 */
  readonly capturableObjects: number
  /** 库是否读得出来；`false` = 丢库 / 未初始化 / 打不开。 */
  readonly datastoreReadable: boolean
}

export type SafetyBackupGate = {
  readonly required: boolean
  readonly reason: 'capture-needed' | 'datastore-empty' | 'datastore-unreadable'
  /** 给用户 / 日志看的一句话。 */
  readonly detail: string
}

/**
 * 「恢复前必须先做安全备份」这道闸该不该拦。
 *
 * 上游 #993：空库、丢库时安全备份**不挡死恢复** —— 一个没有任何数据的库没有东西可备份，
 * 逼用户先备份只会让他卡在「必须先备份」和「备份不出东西」之间，恢复永远做不了。
 * 所以这里只有**有东西可备份**时才 `required`；其余两种是「跳过并说明原因」，
 * 不是「失败」。跳过本身也要留证据（`reason` + `detail`），不能静默。
 */
export const requiresSafetyBackupBeforeRestore = (input: SafetyBackupGateInput): SafetyBackupGate => {
  const capturable = typeof input?.capturableObjects === 'number' ? input.capturableObjects : 0
  if (input?.datastoreReadable !== true) {
    return {
      required: false,
      reason: 'datastore-unreadable',
      detail: '本机库打不开（丢失或未初始化），没有数据可备份：直接放行恢复，不因「先备份」卡住用户',
    }
  }
  if (!(capturable > 0)) {
    return {
      required: false,
      reason: 'datastore-empty',
      detail: '本机库是空的，没有数据可备份：直接放行恢复，不因「先备份」卡住用户',
    }
  }
  return {
    required: true,
    reason: 'capture-needed',
    detail: `本机有 ${Math.floor(capturable)} 个对象可备份：恢复前先做一份安全备份（保留 ${KEEP_SAFETY_DEFAULT} 份）`,
  }
}
