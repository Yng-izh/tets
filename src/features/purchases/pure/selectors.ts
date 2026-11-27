/**
 * 订单域的纯函数 selector（F07 第 4 点）。
 *
 * 全部是「同输入同输出」，不读时钟、不碰存储：界面与缓存策略都从这里取派生值，
 * 免得每个组件各写一遍 `filter(o => o.status !== 'failed')`。
 */
import type { OrderSnapshot, OrderStatus } from '../types.js'
import { isTerminal } from './machine.js'

/** 未结单（还要盯着服务端的那些） */
export const selectActiveOrders = (orders: readonly OrderSnapshot[]): readonly OrderSnapshot[] =>
  orders.filter((order) => !isTerminal(order.status))

/** 已结单 */
export const selectClosedOrders = (orders: readonly OrderSnapshot[]): readonly OrderSnapshot[] =>
  orders.filter((order) => isTerminal(order.status))

export interface OrderCounts {
  readonly total: number
  readonly created: number
  readonly paying: number
  readonly paid: number
  readonly fulfilled: number
  readonly expired: number
  readonly failed: number
}

/** 各状态计数：显式逐字段写，避免 `counts[status]` 这种方括号取值 */
export const selectOrderCounts = (orders: readonly OrderSnapshot[]): OrderCounts => {
  const countOf = (status: OrderStatus): number => orders.filter((order) => order.status === status).length
  return {
    total: orders.length,
    created: countOf('created'),
    paying: countOf('paying'),
    paid: countOf('paid'),
    fulfilled: countOf('fulfilled'),
    expired: countOf('expired'),
    failed: countOf('failed'),
  }
}

/** 这个状态变化后要不要去问服务端余额（付过钱的都必须问，其余不必） */
export const selectNeedsBalanceRefresh = (status: OrderStatus): boolean => status === 'paid' || status === 'fulfilled'

/** 展示用摘要：不含 payUrl（链接可能被复用，不进日志/缓存） */
export interface OrderSummary {
  readonly orderId: string
  readonly planId: string
  readonly status: OrderStatus
  readonly amountYuan: number
  readonly terminal: boolean
  readonly revision: number
}

export const selectOrderSummary = (order: OrderSnapshot): OrderSummary => ({
  orderId: order.orderId,
  planId: order.planId,
  status: order.status,
  amountYuan: order.amountYuan,
  terminal: isTerminal(order.status),
  revision: order.revision,
})

/** 待人工跟进（补偿队列）的键排序：老的先处理 */
export const selectCompensationOrderIds = (records: readonly { readonly orderId: string }[]): readonly string[] =>
  records.map((record) => record.orderId)
