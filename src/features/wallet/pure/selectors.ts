/**
 * 账本域的纯函数 selector（F06 第 4 点）。
 *
 * 关键约束：这里的函数**只做投影，不做运算账本**。
 * `projectPendingCredit` 会把「未确认入账」加进展示值，但它产出的东西
 * `authoritative: false`、`source: 'pending'`，且**永远不会写回存储或服务端**。
 * 想靠它把余额「改」正确是不可能的 —— 类型上就没有写入口。
 */
import type { BalanceProjection, UsagePage, UsageRecord, WalletBalance } from '../types.js'

export const emptyProjection = (): BalanceProjection => ({
  points: null,
  source: 'cache',
  authoritative: false,
  asOfMs: null,
  note: '尚未从服务端账本读取',
})

/** 服务端直读：唯一一种 `authoritative: true` 的来源 */
export const projectFromServer = (balance: WalletBalance): BalanceProjection => ({
  points: balance.points,
  source: 'server',
  authoritative: true,
  asOfMs: balance.fetchedAtMs,
  note: '服务端账本直读',
})

/** 本地缓存快照：可以拿来首屏占位，但必须自己承认「不是当前余额」 */
export const projectFromCache = (balance: WalletBalance | null): BalanceProjection =>
  balance === null
    ? emptyProjection()
    : {
        points: balance.points,
        source: 'cache',
        authoritative: false,
        asOfMs: balance.fetchedAtMs,
        note: '本地缓存快照，仅用于首屏占位，不代表当前余额',
      }

/**
 * 含未确认入账的投影（兑换 202 / 回调已到但账本还没刷）。
 * `points` 为 null（压根没读过账本）时**保持 null**：宁可显示「未知」，也不显示一个凭空的数。
 */
export const projectPendingCredit = (projection: BalanceProjection, pendingPoints: number): BalanceProjection => ({
  ...projection,
  points: projection.points === null ? null : projection.points + pendingPoints,
  source: 'pending',
  authoritative: false,
  note: '含未确认的入账，服务端账本刷新前只是提示',
})

/** 投影年龄（毫秒）；没有可用的 asOfMs 时 null */
export const selectProjectionAgeMs = (projection: BalanceProjection, nowMs: number): number | null =>
  projection.asOfMs === null ? null : Math.max(0, nowMs - projection.asOfMs)

/** 展示值是否已经不可信：非服务端直读、或年龄超过上限都算 */
export const selectIsDisplayStale = (projection: BalanceProjection, nowMs: number, maxAgeMs: number): boolean => {
  if (!projection.authoritative) {
    return true
  }
  const age = selectProjectionAgeMs(projection, nowMs)
  return age === null || age > maxAgeMs
}

/** 使用记录合计（只用于「这段时间扣了多少」这类展示，不参与余额计算） */
export const selectUsageTotal = (page: UsagePage): number => page.records.reduce((sum, record) => sum + record.pointsDelta, 0)

/** 取最近一条记录；空页返回 null */
export const selectLatestUsage = (page: UsagePage): UsageRecord | null => (page.records.length === 0 ? null : page.records[0])

/** 缓存键：账本键必须带服务端版本号，版本变了缓存即失效 */
export const selectBalanceCacheKey = (balance: WalletBalance | null): string =>
  balance === null ? 'wallet:balance:none' : `wallet:balance:${balance.serverRevision}`
