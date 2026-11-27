/**
 * 订单读取的手写缓存策略（F07 第 4 点：纯函数式 selector + 手写策略）。
 *
 * 与余额不同的地方：订单是**有终态**的。进了 fulfilled / expired / failed 的订单不会再变，
 * 可以永久命中缓存；非终态订单则必须按新鲜度回读 —— 因为「用户在别的设备上付了款」
 * 这件事只能从服务端知道。
 */
import type { OrderSnapshot } from '../types.js'
import { isTerminal } from './machine.js'

export type FetchDecision =
  | { readonly kind: 'hit'; readonly reason: string }
  | { readonly kind: 'fetch'; readonly reason: string }
  | { readonly kind: 'join'; readonly reason: string }

export interface OrderFetchInput {
  readonly order: OrderSnapshot | null
  readonly nowMs: number
  readonly maxAgeMs: number
  readonly inFlight: boolean
}

export const decideOrderFetch = (input: OrderFetchInput): FetchDecision => {
  if (input.inFlight) {
    return { kind: 'join', reason: '已有该订单的请求在飞，复用结果' }
  }
  if (input.order === null) {
    return { kind: 'fetch', reason: '本地没有该订单' }
  }
  if (isTerminal(input.order.status)) {
    // 终态不可再变：缓存是安全且必须的（否则每次打开详情都白打一次服务端）
    return { kind: 'hit', reason: `订单已是终态 ${input.order.status}，状态不会再变` }
  }
  const ageMs = Math.max(0, input.nowMs - input.order.updatedAtMs)
  if (ageMs > input.maxAgeMs) {
    return { kind: 'fetch', reason: `非终态订单已过期（${ageMs}ms > ${input.maxAgeMs}ms）` }
  }
  return { kind: 'hit', reason: `非终态订单仍在有效期（${ageMs}ms）` }
}

/** 非终态订单的新鲜度上限：超过它就要回读服务端 */
export const ORDER_ACTIVE_MAX_AGE_MS = 30_000
