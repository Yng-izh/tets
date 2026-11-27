/**
 * 账号域的纯函数 selector（F05 第 4 点：服务端状态适合缓存的用纯函数式 selector + 手写策略）。
 *
 * 本仓库没有 TanStack Query，也不允许为这件事引入新依赖，所以缓存策略由调用方手写：
 * selector 只负责「从快照算出该展示/该缓存的东西」，且**不读时钟**（nowMs 一律当参数传入）。
 * 这样同一份快照在同一时刻永远算出同一个值，缓存 key 才可能稳定。
 */
import type { SessionSnapshot, TokenSlot } from '../types.js'

/** 会话快照的缓存键：账号 + 代数。代数变了缓存必须失效（否则会拿上一个人的数据渲染） */
export const selectSessionFingerprint = (snapshot: SessionSnapshot): string => {
  const accountId = snapshot.identity === null ? 'anonymous' : snapshot.identity.accountId
  return `${accountId}#${snapshot.epoch}#${snapshot.phase}`
}

/** 账号级缓存命名空间：匿名时给一个固定名字，避免各处各写一遍 'anonymous' 字面量 */
export const selectCacheNamespace = (snapshot: SessionSnapshot): string =>
  snapshot.identity === null ? 'anonymous' : snapshot.identity.accountId

export const selectIsSignedIn = (snapshot: SessionSnapshot): boolean =>
  snapshot.phase === 'signedIn' && snapshot.identity !== null && snapshot.token !== null

export const selectAccessToken = (snapshot: SessionSnapshot): string | null =>
  snapshot.token === null ? null : snapshot.token.accessToken

/**
 * 模型 Key 只在「归属账号 == 当前账号」时给出去。
 * 归属不匹配说明这个 Key 属于上一个人，返回 null 是**失败关闭**（宁可不带 Key，也不串号）。
 */
export const selectModelKey = (snapshot: SessionSnapshot): string | null => {
  const accountId = snapshot.identity === null ? null : snapshot.identity.accountId
  if (accountId === null || snapshot.modelKey.ownerAccountId !== accountId) {
    return null
  }
  return snapshot.modelKey.key
}

/** token 剩余有效期；没有 token 时 null（null ≠ 0：调用方要能区分「没有」和「已过期」） */
export const selectTokenRemainingMs = (snapshot: SessionSnapshot, nowMs: number): number | null =>
  snapshot.token === null ? null : snapshot.token.expiresAtMs - nowMs

/** 是否需要提前刷新：剩余时间 ≤ 提前量即视为需要（提前量由调用方按网络状况给） */
export const selectNeedsRefresh = (snapshot: SessionSnapshot, nowMs: number, skewMs: number): boolean => {
  const remaining = selectTokenRemainingMs(snapshot, nowMs)
  return remaining === null ? false : remaining <= skewMs
}

/** 只给界面看的粗粒度摘要（不含任何凭据，可以安全进日志/缓存） */
export interface SessionSummary {
  readonly signedIn: boolean
  readonly accountId: string | null
  readonly email: string | null
  readonly hasModelKey: boolean
  readonly phase: SessionSnapshot['phase']
}

export const selectSessionSummary = (snapshot: SessionSnapshot): SessionSummary => ({
  signedIn: selectIsSignedIn(snapshot),
  accountId: snapshot.identity === null ? null : snapshot.identity.accountId,
  email: snapshot.identity === null ? null : snapshot.identity.email,
  hasModelKey: selectModelKey(snapshot) !== null,
  phase: snapshot.phase,
})

/** token 槽里只允许取这一份；把它们分开是为了让「刷新写回」永远只能写 token 槽 */
export const selectTokenSlot = (snapshot: SessionSnapshot): TokenSlot | null => snapshot.token
