/**
 * F13 announcements 的接线（W14-01 子项 B）。
 *
 * 两半各自独立，都能单独坏：
 *   · **拉取** —— W13-06 的远程适配器（`src/infrastructure/announcements/remoteAdapter.ts`），
 *     主备静态站 + 宽松解析 + 全挂抛错（让上层降级成 `ok:false / unread:null`，不冒充「没有公告」）；
 *   · **已读状态** —— 同步键值（`StorageLike`），存一个 id 数组。读写都是同步的（端口合同如此），
 *     所以存不进去要当场抛，由 `features/announcements` 收成 `read-state-unavailable`。
 *
 * 为什么已读账不放进 SQLite：它是「界面偏好」量级的小账，进主库会让「公告读没读过」
 * 与「聊天数据完整性」耦合在一起 —— 主库正在迁移时公告徽标就没得读了。
 */
import type { AnnouncementPort, AnnouncementReadStore } from '../../../../../src/features/announcements/index.js'
import {
  createAnnouncementPort,
} from '../../../../../src/infrastructure/announcements/remoteAdapter.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import type { StorageLike } from './storage.js'

/** 已读 id 账的存储键（与其它设置项同一前缀）。 */
export const ANNOUNCEMENT_READ_KEY = 'chat-demo:announcement-read-v1'

const parseIds = (raw: string | null): readonly string[] => {
  if (raw === null || raw.trim() === '') {
    return []
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // 账坏了当「一条都没读过」：徽标会重算成「全未读」，比让公告页整页炸掉好，
    // 但不静默 —— 下一次 write 会把它覆盖成合法数组。
    return []
  }
  return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
}

export const createAnnouncementReadStore = (
  storage: StorageLike,
  key: string = ANNOUNCEMENT_READ_KEY,
): AnnouncementReadStore => ({
  read: () => parseIds(storage.getItem(key)),
  write: (ids) => {
    storage.setItem(key, JSON.stringify([...ids]))
  },
})

export type RemoteAnnouncementWiring = {
  readonly network: NetworkPort
  /** 主备静态站（按顺序试，第一个能拿到合法载荷的算成功）。域名只从这里来。 */
  readonly baseUrls: readonly string[]
  readonly timeoutMs?: number
}

/** 远程公告端口（`features/announcements` 只认 `list()`）。 */
export const createRemoteAnnouncementPort = (wiring: RemoteAnnouncementWiring): AnnouncementPort =>
  createAnnouncementPort({
    network: wiring.network,
    baseUrls: wiring.baseUrls,
    ...(wiring.timeoutMs === undefined ? {} : { timeoutMs: wiring.timeoutMs }),
  })
