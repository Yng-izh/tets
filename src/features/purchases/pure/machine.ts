/**
 * 订单状态机（F07）：纯函数，只有白名单里的迁移能成。
 *
 * 为什么把迁移表写成**数组对**而不是 `Record<状态, 状态[]>`：
 * 后者必须用方括号取值（`ALLOWED[from]`），在 pure 目录里这是被禁的写法
 * （方括号取值可以绕过任何静态检查）。数组对 + `some()` 一样快，且完全可审。
 */
import type { OrderSnapshot, OrderStatus } from '../types.js'

/** 允许的迁移（from → to）。未列出的一律拒绝 */
export const ALLOWED_TRANSITIONS: readonly (readonly [OrderStatus, OrderStatus])[] = [
  ['created', 'paying'],
  ['created', 'paid'],
  ['created', 'expired'],
  ['created', 'failed'],
  ['paying', 'paid'],
  ['paying', 'expired'],
  ['paying', 'failed'],
  ['paid', 'fulfilled'],
  ['paid', 'failed'],
]

export const TERMINAL_STATUSES: readonly OrderStatus[] = ['fulfilled', 'expired', 'failed']

export const ALL_ORDER_STATUSES: readonly OrderStatus[] = ['created', 'paying', 'paid', 'fulfilled', 'expired', 'failed']

export const isAllowedTransition = (from: OrderStatus, to: OrderStatus): boolean =>
  ALLOWED_TRANSITIONS.some((pair) => pair[0] === from && pair[1] === to)

export const isTerminal = (status: OrderStatus): boolean => TERMINAL_STATUSES.includes(status)

export interface CreateOrderStateInput {
  readonly orderId: string
  readonly planId: string
  readonly amountYuan: number
  readonly nowMs: number
}

export const createOrderState = (input: CreateOrderStateInput): OrderSnapshot => ({
  orderId: input.orderId,
  planId: input.planId,
  status: 'created',
  amountYuan: input.amountYuan,
  payUrl: null,
  createdAtMs: input.nowMs,
  updatedAtMs: input.nowMs,
  revision: 0,
})

export type TransitionOutcome =
  | { readonly ok: true; readonly order: OrderSnapshot }
  | { readonly ok: false; readonly reason: 'illegalTransition'; readonly from: OrderStatus; readonly to: OrderStatus }

/**
 * 迁移一次。`to === 当前状态` 视为幂等空操作（重复回调走这里也不会炸），
 * 但**不**自增 revision：这样「入账一次」和「入账两次」在 revision 上可区分。
 */
export const transition = (
  order: OrderSnapshot,
  to: OrderStatus,
  nowMs: number,
  patch?: { readonly payUrl?: string | null },
): TransitionOutcome => {
  if (to === order.status) {
    return { ok: true, order }
  }
  if (!isAllowedTransition(order.status, to)) {
    return { ok: false, reason: 'illegalTransition', from: order.status, to }
  }
  const nextPayUrl = patch === undefined ? order.payUrl : patch.payUrl === undefined ? order.payUrl : patch.payUrl
  return {
    ok: true,
    order: {
      ...order,
      status: to,
      payUrl: isTerminal(to) ? null : nextPayUrl,
      updatedAtMs: nowMs,
      revision: order.revision + 1,
    },
  }
}

export type AdoptOutcome =
  | { readonly kind: 'inSync'; readonly order: OrderSnapshot }
  /** 服务端更靠后（或另一个终态）：直接采纳 */
  | { readonly kind: 'adopted'; readonly order: OrderSnapshot }
  /** 服务端落后于本地（本地已 paid 而服务端还是 paying/created）：走补偿，不硬改本地 */
  | { readonly kind: 'serverBehind'; readonly order: OrderSnapshot }

/**
 * 采纳服务端状态。判定顺序有讲究：
 * 「本地比服务端更靠后」必须先判，否则会把一个已确认支付成功的本地状态倒回 paying，
 * 用户就会看到「钱扣了但显示未支付」，而且没有任何人被告知需要补偿。
 */
export const adoptServerState = (
  local: OrderSnapshot,
  server: { readonly status: OrderStatus; readonly updatedAtMs: number | null },
  nowMs: number,
): AdoptOutcome => {
  if (server.status === local.status) {
    return { kind: 'inSync', order: local }
  }
  if (isAllowedTransition(server.status, local.status)) {
    return { kind: 'serverBehind', order: local }
  }
  return {
    kind: 'adopted',
    order: {
      ...local,
      status: server.status,
      payUrl: isTerminal(server.status) ? null : local.payUrl,
      updatedAtMs: nowMs,
      revision: local.revision + 1,
    },
  }
}

/** 还能再发一次支付请求吗（终态一律不行） */
export const canRetryPay = (order: OrderSnapshot): boolean => order.status === 'created' || order.status === 'paying'

/** 缓存键：状态或 revision 一变即失效，不需要额外的时间戳 */
export const orderCacheKey = (order: OrderSnapshot): string => `${order.orderId}@${order.status}@${order.revision}`
