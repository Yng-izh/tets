/**
 * 订单域（F07）的类型契约。
 *
 * 三条边界写在类型上：
 * 1. 订单状态只能是 `OrderStatus` 里的 6 个值，迁移表在 `pure/machine.ts`，非法迁移返回 `ok: false`；
 * 2. 回调结果 `CallbackOutcome` 里**没有余额字段** —— 支付回调不自行加余额是类型级的约束，
 *    它只能发一个「去问服务端余额」的信号；
 * 3. 补偿不是「重试」：`CompensationStep` 是给人/后台执行的明确步骤，不是 `retry()`。
 */

export type OrderStatus = 'created' | 'paying' | 'paid' | 'fulfilled' | 'expired' | 'failed'

export interface OrderSnapshot {
  readonly orderId: string
  readonly planId: string
  readonly status: OrderStatus
  readonly amountYuan: number
  /** 支付链接：只在非终态有意义；进终态一律清空（链接可能被复用/泄漏） */
  readonly payUrl: string | null
  readonly createdAtMs: number
  readonly updatedAtMs: number
  /** 采纳服务端状态的次数：验收时用它证明「状态确实换了来源」而非原地不动 */
  readonly revision: number
}

/** 服务端支付回调。`signatureVerified` 由网关验签后写入，未通过一律拒绝 */
export interface PaymentCallback {
  readonly callbackId: string
  readonly orderId: string
  readonly paidAtMs: number
  readonly paidYuan: number
  readonly signatureVerified: boolean
}

export type CallbackReason = 'applied' | 'duplicate' | 'unknownOrder' | 'rejectedSignature' | 'illegalTransition'

export interface CallbackOutcome {
  readonly applied: boolean
  readonly reason: CallbackReason
  readonly order: OrderSnapshot | null
  /** 是否向账本域发了「去问服务端余额」的信号；回调自己**永不**改余额 */
  readonly balanceRefreshRequested: boolean
}

export type CompensationStepCode = 'queryOrderAgain' | 'openSupportTicket' | 'requestRefundReview'

export interface CompensationStep {
  readonly code: CompensationStepCode
  readonly note: string
}

export interface CompensationRecord {
  readonly orderId: string
  readonly steps: readonly CompensationStep[]
  readonly recordedAtMs: number
}

export type ReconcileAction = 'inSync' | 'adoptedServer' | 'retryLater' | 'compensationRequired'

export interface ReconcileOutcome {
  readonly action: ReconcileAction
  readonly order: OrderSnapshot | null
  readonly steps: readonly CompensationStep[]
  readonly balanceRefreshRequested: boolean
}

export interface CreateOrderInput {
  readonly planId: string
  readonly amountYuan: number
  /** 幂等键：同一次「点击购买」的所有重试必须复用同一个值 */
  readonly requestId: string
}

export type PayOutcome =
  | { readonly kind: 'payLink'; readonly payUrl: string; readonly replayed: boolean }
  /** 超时后查询到服务端已在支付中 / 已支付：等回调，不重试 */
  | { readonly kind: 'awaitingConfirmation'; readonly order: OrderSnapshot; readonly note: string }
  /** 超时后查询到服务端仍是未支付：允许用同一个幂等键再试一次 */
  | { readonly kind: 'retryable'; readonly order: OrderSnapshot; readonly note: string }

export type PurchaseErrorKind =
  | 'unknownOrder'
  | 'illegalTransition'
  | 'missingIdempotencyKey'
  /** 结果未知（超时 / 网络断）且查询也失败：不能假装成功，也不能自动重试 */
  | 'timeoutUnknown'
  | 'network'
  | 'server'
  | 'rateLimited'
  | 'badResponse'
  | 'callbackRejected'

export interface PurchaseErrorBody {
  readonly kind: PurchaseErrorKind
  readonly message: string
  readonly status?: number
}

export type PurchaseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: PurchaseErrorBody }

export class PurchaseError extends Error {
  readonly kind: PurchaseErrorKind
  readonly status: number | null

  constructor(body: PurchaseErrorBody) {
    super(body.message)
    this.name = 'PurchaseError'
    this.kind = body.kind
    this.status = body.status === undefined ? null : body.status
  }
}
