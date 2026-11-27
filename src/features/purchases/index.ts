/**
 * 订单域（F07）对外出口。
 */
export type {
  CallbackOutcome,
  CallbackReason,
  CompensationRecord,
  CompensationStep,
  CompensationStepCode,
  CreateOrderInput,
  OrderSnapshot,
  OrderStatus,
  PayOutcome,
  PaymentCallback,
  PurchaseErrorBody,
  PurchaseErrorKind,
  PurchaseResult,
  ReconcileAction,
  ReconcileOutcome,
} from './types.js'
export { PurchaseError } from './types.js'

export type { BalanceRefreshPort, ClockPort, OrderCallOutcome, OrderGateway, ServerOrder } from './ports.js'

export type { PurchasesDeps, PurchasesService } from './service.js'
export { createPurchasesService } from './service.js'

export type { Ledger, LedgerEntry, RecordOutcome } from './pure/ledger.js'
export { createLedger } from './pure/ledger.js'

export type { AdoptOutcome, CreateOrderStateInput, TransitionOutcome } from './pure/machine.js'
export {
  ALLOWED_TRANSITIONS,
  ALL_ORDER_STATUSES,
  TERMINAL_STATUSES,
  adoptServerState,
  canRetryPay,
  createOrderState,
  isAllowedTransition,
  isTerminal,
  orderCacheKey,
  transition,
} from './pure/machine.js'

export type { FetchDecision, OrderFetchInput } from './pure/cachePolicy.js'
export { ORDER_ACTIVE_MAX_AGE_MS, decideOrderFetch } from './pure/cachePolicy.js'

export type { OrderCounts, OrderSummary } from './pure/selectors.js'
export {
  selectActiveOrders,
  selectClosedOrders,
  selectCompensationOrderIds,
  selectNeedsBalanceRefresh,
  selectOrderCounts,
  selectOrderSummary,
} from './pure/selectors.js'

// W13-03：网页支付回跳对账（回跳参数只当提示，第一步永远是查服务端订单；同一订单只兑现一次）
export type {
  PayReturnParams,
  PayReturnPlan,
  PayReturnReconcileInput,
  PayReturnStatus,
  PayReturnStep,
} from './pure/webPayReturn.js'
export {
  parsePayReturnUrl,
  payReturnIdempotencyKeyOf,
  planPayReturnReconcile,
  planWebPayReturn,
} from './pure/webPayReturn.js'
