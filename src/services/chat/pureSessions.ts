import { monthKey } from '../../utils/format.js'
import type { SessionSummary } from './types.js'

const DAY = 86_400_000

/** 分组标签的文案 key；调用方的 translate 只需接受这四个 key（TranslationKey 的子集）。 */
export type SessionGroupLabelKey =
  | 'sessionHistoryTimelineLabelToday'
  | 'sessionHistoryTimelineLabelYesterday'
  | 'sessionHistoryTimelineLabel7days'
  | 'sessionHistoryTimelineLabel30days'

const startOfDay = (time: number) => new Date(time).setHours(0, 0, 0, 0)

/**
 * 纯函数：分组会话（今天 / 昨天 / 7 天内 / 30 天内 / 按月）
 * 无 i18n / store 依赖；translate 与 now 由调用者注入。
 */
export const groupSessionsPure = (
  sessions: SessionSummary[],
  now: number,
  translate: (key: SessionGroupLabelKey) => string
) => {
  const groups: { key: string; label: string; sessions: SessionSummary[] }[] = []
  for (const session of sessions) {
    const diff = Math.floor((now - startOfDay(session.updatedAt)) / DAY)
    const key: SessionGroupLabelKey | null =
      diff <= 0
        ? 'sessionHistoryTimelineLabelToday'
        : diff <= 1
          ? 'sessionHistoryTimelineLabelYesterday'
          : diff < 7
            ? 'sessionHistoryTimelineLabel7days'
            : diff < 30
              ? 'sessionHistoryTimelineLabel30days'
              : null
    const groupKey = key ?? monthKey(session.updatedAt) ?? ''
    const last = groups.at(-1)
    if (last?.key === groupKey) {
      last.sessions.push(session)
    } else {
      groups.push({ key: groupKey, label: key ? translate(key) : groupKey, sessions: [session] })
    }
  }
  return groups
}
