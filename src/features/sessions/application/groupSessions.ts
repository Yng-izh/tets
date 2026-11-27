import type { SessionSummary } from '../../../services/contracts/chat.js'
import { groupSessionsPure, type SessionGroupLabelKey } from '../../../services/chat/pureSessions.js'
import { sortSessionSummaries } from '../domain/session.js'
import type { SessionClock } from '../ports/clock.js'

/** 一个分组：`key` 是稳定标识（时间桶 key 或月份），`label` 由注入的 translate 给出。 */
export type SessionGroup = { key: string; label: string; sessions: SessionSummary[] }

/**
 * 用例：按时间分桶（今天 / 昨天 / 7 天内 / 30 天内 / 按月）。
 *
 * 分组规则**复用** `pureSessions.groupSessionsPure`（同一条规则只有一份真源），
 * 这里只补两件事：先按列表口径排序（分组是「按顺序切段」，输入乱序会把同一组切成两段），
 * 以及把当前时间与文案函数注入进去（纯函数不读时钟、不碰 i18n）。
 */
export const groupSessions = (
  summaries: readonly SessionSummary[],
  ports: {
    clock: SessionClock
    translate: (key: SessionGroupLabelKey) => string
    /** 日界：W8-01 把 `new Date` 从纯层赶出来后，由装配方注入（缺省 = 本机时区当日 00:00）。 */
    startOfDay?: (atMs: number) => number
  }
): SessionGroup[] => {
  const startOfDay = ports.startOfDay ?? defaultStartOfDay
  return groupSessionsPure(
    sortSessionSummaries(summaries),
    ports.clock.now(),
    ports.translate,
    startOfDay
  )
}

/** 缺省日界：本机时区当日 00:00。宿主能力（时区/Date）只允许出现在应用层，不在纯层。 */
const defaultStartOfDay = (atMs: number): number => {
  const d = new Date(atMs)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}
