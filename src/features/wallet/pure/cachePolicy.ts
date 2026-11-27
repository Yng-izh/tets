/**
 * 余额读取的手写缓存策略（F06 第 4 点：纯函数式 selector + 手写策略）。
 *
 * 为什么不是一个「TTL 30s」就完事：余额有两条**必须回读**的时机 ——
 * 刚兑换完（202 处理中）、刚收到支付回调。这两种情况下缓存里的数字是「旧的正确值」，
 * 按 TTL 命中就等于给用户看一个已经不对的余额。所以策略里显式带一个
 * `authoritativeWritePending`：只要账本可能刚被服务端改过，一律 `fetch`。
 */
export type FetchDecision =
  | { readonly kind: 'hit'; readonly reason: string }
  | { readonly kind: 'fetch'; readonly reason: string }
  | { readonly kind: 'join'; readonly reason: string }

export interface BalanceFetchInput {
  readonly hasServerBalance: boolean
  /** 是否已有同一份数据的请求在飞：在飞就 join，不重复打服务端 */
  readonly inFlight: boolean
  readonly ageMs: number | null
  readonly maxAgeMs: number
  /** 服务端可能刚改过账本（刚入账 / 刚回调）：命中缓存是不允许的 */
  readonly authoritativeWritePending: boolean
}

export const decideBalanceFetch = (input: BalanceFetchInput): FetchDecision => {
  if (input.inFlight) {
    return { kind: 'join', reason: '已有余额请求在飞，复用它的结果' }
  }
  if (input.authoritativeWritePending) {
    return { kind: 'fetch', reason: '账本可能刚被服务端修改，必须回读' }
  }
  if (!input.hasServerBalance) {
    return { kind: 'fetch', reason: '还没有服务端余额' }
  }
  if (input.ageMs === null) {
    return { kind: 'fetch', reason: '没有可用的读取时刻' }
  }
  if (input.ageMs > input.maxAgeMs) {
    return { kind: 'fetch', reason: `余额已过期（${input.ageMs}ms > ${input.maxAgeMs}ms）` }
  }
  return { kind: 'hit', reason: `余额仍在有效期（${input.ageMs}ms）` }
}
