import { translate } from '../../i18n/index.js'
import { groupSessionsPure, type SessionGroupLabelKey } from './pureSessions.js'
import type { SessionSummary } from './types.js'

/**
 * 分组：今天 / 昨天 / 7 天内 / 30 天内 / 按月。
 * 旧导出路径：纯逻辑已迁到 `pureSessions.ts`，这里只负责把默认的 i18n `translate` 注入进去。
 */
export const groupSessions = (
  sessions: SessionSummary[],
  now: number,
  t: (key: SessionGroupLabelKey) => string = translate
) => groupSessionsPure(sessions, now, t)
