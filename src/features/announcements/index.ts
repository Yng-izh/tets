/**
 * F13 公告：list / markRead —— 网络异常独立降级，不阻断聊天。
 *
 * 独立降级怎么做到（三条一起才成立）：
 *   1. 本层对外**永不抛错**：任何异常都收成 `ok:false`，调用方不可能因为公告而进入错误边界；
 *   2. 本层**不 import 聊天链路**（store / db / reply 一个都不碰），公告失败在依赖图上就没有
 *      反向拖住聊天的边（`tests/unit/w8-10-feat-ops-protection.test.mjs` 有源码级断言）；
 *   3. 失败时 `unread: null`（未知），不是 0 —— 界面保持上一次徽标，不会因为一次断网把
 *      「3 条未读」抹成「没有未读」。
 */
import {
  announcementRowProblem,
  toAnnouncement,
  type AnnouncementItem,
  type AnnouncementListResult,
  type AnnouncementPort,
  type AnnouncementReadStore,
  type MarkReadResult,
} from './types.js'

export type ListDeps = {
  port: AnnouncementPort
  store: AnnouncementReadStore
  /** 取消信号：页面切走时传进来，端口抛 AbortError 也走同一套降级（不当成「无公告」）。 */
  signal?: AbortSignal
}

const readIds = (store: AnnouncementReadStore): readonly string[] | null => {
  try {
    return store.read()
  } catch {
    return null
  }
}

export const listAnnouncements = async (deps: ListDeps): Promise<AnnouncementListResult> => {
  let rows: readonly unknown[]
  try {
    rows = await deps.port.list(deps.signal)
  } catch (err) {
    return { ok: false, items: [], unread: null, degraded: { reason: 'network', detail: String(err).slice(0, 200) } }
  }
  if (!Array.isArray(rows)) {
    return {
      ok: false,
      items: [],
      unread: null,
      degraded: { reason: 'invalid-response', detail: 'port did not return an array' },
    }
  }
  // 逐行校验：只要有一行不合法就整份不可信（不跳过坏行 —— 跳过等于让用户以为公告看全了）。
  for (const [index, row] of rows.entries()) {
    const problem = announcementRowProblem(row, index)
    if (problem !== null) {
      return { ok: false, items: [], unread: null, degraded: { reason: 'invalid-response', detail: problem } }
    }
  }
  const readSet = readIds(deps.store)
  if (readSet === null) {
    return {
      ok: false,
      items: [],
      unread: null,
      degraded: { reason: 'read-state-unavailable', detail: 'read store threw' },
    }
  }
  const known = new Set(readSet)
  const items: AnnouncementItem[] = rows
    .map((row) => {
      const announcement = toAnnouncement(row)
      return { ...announcement, read: known.has(announcement.id) }
    })
    // 新→旧：时间相同时按 id 稳定排序，避免两次渲染顺序抖动。
    .sort((a, b) => b.publishedAt - a.publishedAt || a.id.localeCompare(b.id))
  return { ok: true, items, unread: items.filter((item) => !item.read).length, degraded: null }
}

/**
 * 标记已读：只追加、只写回一份新数组，失败不改任何状态。
 * 返回的 `unread` 是写回之后由存储重新读出来的值（不是"我以为写了多少"）。
 */
export const markAnnouncementRead = async (
  id: string,
  deps: { store: AnnouncementReadStore; total: number }
): Promise<MarkReadResult> => {
  if (typeof id !== 'string' || id.trim() === '') {
    return { ok: false, reason: 'invalid-id', unread: null }
  }
  const current = readIds(deps.store)
  if (current === null) {
    return { ok: false, reason: 'store-unavailable', unread: null }
  }
  if (!current.includes(id)) {
    try {
      deps.store.write([...current, id])
    } catch {
      return { ok: false, reason: 'store-unavailable', unread: null }
    }
  }
  const after = readIds(deps.store)
  if (after === null) {
    return { ok: false, reason: 'store-unavailable', unread: null }
  }
  const readNow = new Set(after)
  const unread = Math.max(0, deps.total - readNow.size)
  return { ok: true, unread }
}

export * from './types.js'
// 强制阅读门禁（5 秒）与缓存/刷新策略（1h TTL + 页面重新可见）：都是纯状态机 / 纯函数，时钟注入。
export * from './readGate.js'
export * from './cachePolicy.js'
