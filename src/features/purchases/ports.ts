/**
 * 订单域（F07）的注入端口。
 *
 * 网关刻意**没有**「加余额」的接口：支付回调只改订单状态，余额一律由账本域（F06）
 * 向服务端回读。这样一来「回调里顺手给用户加分」在类型上就写不出来。
 */
import type { OrderStatus, PurchaseErrorBody } from './types.js'

/** 服务端返回的订单视图（服务端是权威，本地只是上一次看到的） */
export interface ServerOrder {
  readonly orderId: string
  readonly planId: string
  readonly status: OrderStatus
  readonly amountYuan: number
  readonly updatedAtMs: number | null
}

/**
 * 单次调用结果：`timeout` 单独一态，表示**结果未知**。
 * 订单域对「未知」的处理是「先查再决定」，绝不直接重试（重试会变成第二单）。
 */
export type OrderCallOutcome<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'failed'; readonly error: PurchaseErrorBody }
  | { readonly kind: 'timeout' }

export interface OrderGateway {
  createOrder(input: { planId: string; amountYuan: number; requestId: string }): Promise<OrderCallOutcome<ServerOrder>>
  fetchOrder(orderId: string): Promise<OrderCallOutcome<ServerOrder>>
  requestPay(orderId: string, requestId: string): Promise<OrderCallOutcome<{ payUrl: string; status: OrderStatus }>>
}

/**
 * 账本域的信号口：只说明「为什么」，**不传金额**。
 * 传金额等于让订单域有机会顺手改账，那正是本包要禁掉的事。
 */
export interface BalanceRefreshPort {
  requestBalanceRefresh(reason: 'paymentCallback' | 'reconcile' | 'restore'): void
}

export interface ClockPort {
  nowMs(): number
}
