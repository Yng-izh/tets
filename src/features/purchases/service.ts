/**
 * 订单服务（F07）：createOrder / pay / reconcile / restore + 支付回调处理。
 *
 * 四条规定（每条都能在实现里指到行）：
 *
 * 1. **支付回调不自行加余额。** 回调只做两件事：把订单迁到 `paid`，然后向账本域发一个
 *    `requestBalanceRefresh('paymentCallback')` 信号 —— 信号里不带金额，账本域自己去问服务端。
 *    `CallbackOutcome` 里也没有余额字段。
 *
 * 2. **超时先查询，不盲目重试。** `requestPay` 超时 / 网络断之后，先 `fetchOrder` 看服务端状态：
 *    已支付 → `awaitingConfirmation`（等回调）；仍未支付 → `retryable`（允许用**同一个幂等键**再试）。
 *    任何情况下都不在内部自动重发 `requestPay`。
 *
 * 3. **幂等键覆盖三个动作。** `create:{requestId}`、`pay:{orderId}`、`callback:{callbackId}`。
 *    台账命中即回放，不再打服务端：建单回放返回同一单，支付回放返回同一个支付链接，
 *    回调回放返回 `duplicate` 且**不再请求余额刷新**。
 *
 * 4. **补偿路径明确。** 服务端落后于本地已支付状态时，不硬改本地、不重复刷余额，
 *    而是产出可执行的补偿步骤（再查一次 / 开工单 / 转退款复核）并登记到补偿队列（按订单幂等）。
 */
import type { BalanceRefreshPort, ClockPort, OrderGateway } from './ports.js'
import type {
  CallbackOutcome,
  CompensationRecord,
  CompensationStep,
  CreateOrderInput,
  OrderSnapshot,
  PayOutcome,
  PaymentCallback,
  PurchaseErrorBody,
  PurchaseResult,
  ReconcileOutcome,
} from './types.js'
import { adoptServerState, canRetryPay, createOrderState, isTerminal, transition } from './pure/machine.js'
import type { Ledger } from './pure/ledger.js'

export interface PurchasesDeps {
  readonly gateway: OrderGateway
  /** 幂等台账：注入是为了让用例能把「无记忆台账」跑一遍当负向对照 */
  readonly ledger: Ledger
  readonly clock: ClockPort
  readonly wallet: BalanceRefreshPort
}

export interface PurchasesService {
  getOrder(orderId: string): OrderSnapshot | null
  orders(): readonly OrderSnapshot[]
  createOrder(input: CreateOrderInput): Promise<PurchaseResult<OrderSnapshot>>
  pay(orderId: string): Promise<PurchaseResult<PayOutcome>>
  handlePaymentCallback(callback: PaymentCallback): Promise<PurchaseResult<CallbackOutcome>>
  reconcile(orderId: string): Promise<PurchaseResult<ReconcileOutcome>>
  restore(orderId: string): Promise<PurchaseResult<OrderSnapshot>>
  compensationQueue(): readonly CompensationRecord[]
}

const CREATE_KEY = 'create:'
const PAY_KEY = 'pay:'
const CALLBACK_KEY = 'callback:'
const PAY_URL_PREFIX = 'url:'

export const createPurchasesService = (deps: PurchasesDeps): PurchasesService => {
  const { gateway, ledger, clock, wallet } = deps
  const orders = new Map<string, OrderSnapshot>()
  const compensations = new Map<string, CompensationRecord>()

  const fail = <T>(error: PurchaseErrorBody): PurchaseResult<T> => ({ ok: false, error })

  const save = (order: OrderSnapshot): OrderSnapshot => {
    orders.set(order.orderId, order)
    return order
  }

  const recordCompensation = (orderId: string, steps: readonly CompensationStep[], nowMs: number): CompensationRecord => {
    const existing = compensations.get(orderId)
    if (existing !== undefined) {
      // 按订单幂等：同一单反复对账不该堆出一串工单
      return existing
    }
    const record: CompensationRecord = { orderId, steps, recordedAtMs: nowMs }
    compensations.set(orderId, record)
    return record
  }

  const createOrder = async (input: CreateOrderInput): Promise<PurchaseResult<OrderSnapshot>> => {
    if (input.requestId.trim() === '') {
      return fail({
        kind: 'missingIdempotencyKey',
        message: '建单必须带幂等键 requestId：缺了就无法区分「重试」与「第二单」',
      })
    }
    const key = `${CREATE_KEY}${input.requestId}`
    const replay = ledger.get(key)
    if (replay !== null) {
      const existing = orders.get(replay.value)
      if (existing !== undefined) {
        // 回放：同一把幂等键不再打服务端，直接给出同一单
        return { ok: true, value: existing }
      }
    }
    const outcome = await gateway.createOrder({
      planId: input.planId,
      amountYuan: input.amountYuan,
      requestId: input.requestId,
    })
    if (outcome.kind === 'timeout') {
      return fail({
        kind: 'timeoutUnknown',
        message: '建单结果未知：用同一个 requestId 重试（幂等），不要新建第二单',
      })
    }
    if (outcome.kind === 'failed') {
      return fail(outcome.error)
    }
    const nowMs = clock.nowMs()
    const server = outcome.value
    const base = createOrderState({
      orderId: server.orderId,
      planId: server.planId,
      amountYuan: server.amountYuan,
      nowMs,
    })
    const moved = transition(base, server.status, nowMs)
    const order = save(moved.ok ? moved.order : base)
    ledger.record(key, order.orderId, nowMs)
    return { ok: true, value: order }
  }

  const pay = async (orderId: string): Promise<PurchaseResult<PayOutcome>> => {
    const order = orders.get(orderId)
    if (order === undefined) {
      return fail({ kind: 'unknownOrder', message: `未知订单 ${orderId}：先 restore 再发起支付` })
    }
    if (!canRetryPay(order)) {
      return fail({ kind: 'illegalTransition', message: `订单 ${orderId} 处于 ${order.status}，不能再发起支付` })
    }
    const key = `${PAY_KEY}${orderId}`
    const replay = ledger.get(key)
    if (replay !== null && replay.value.startsWith(PAY_URL_PREFIX)) {
      // 回放：同一个支付链接，绝不因为「再点一次」而向服务端要第二个链接
      return { ok: true, value: { kind: 'payLink', payUrl: replay.value.slice(PAY_URL_PREFIX.length), replayed: true } }
    }
    // 幂等键就是 `pay:{orderId}`：同一单的所有支付重试都用它，服务端据此去重
    const outcome = await gateway.requestPay(orderId, key)
    if (outcome.kind === 'ok') {
      const nowMs = clock.nowMs()
      ledger.record(key, `${PAY_URL_PREFIX}${outcome.value.payUrl}`, nowMs)
      const moved = transition(order, 'paying', nowMs, { payUrl: outcome.value.payUrl })
      if (!moved.ok) {
        return fail({ kind: 'illegalTransition', message: `订单 ${orderId} 状态 ${order.status} 不允许进入支付中` })
      }
      save(moved.order)
      return { ok: true, value: { kind: 'payLink', payUrl: outcome.value.payUrl, replayed: false } }
    }
    // ── 结果未知：先查询，不盲目重试 ──────────────────────────────
    const queried = await gateway.fetchOrder(orderId)
    if (queried.kind === 'timeout') {
      return fail({
        kind: 'timeoutUnknown',
        message: '支付请求结果未知，且查询订单也超时：稍后用同一个幂等键重试，不要新建单',
      })
    }
    if (queried.kind === 'failed') {
      return fail(queried.error)
    }
    const nowMs = clock.nowMs()
    const adopted = adoptServerState(order, queried.value, nowMs)
    const current = adopted.kind === 'inSync' ? adopted.order : save(adopted.order)
    if (adopted.kind === 'serverBehind') {
      // 本地已确认支付、服务端还没跟上：等回调 + 对账，绝不重发支付
      return {
        ok: true,
        value: { kind: 'awaitingConfirmation', order: current, note: '本地已确认支付，服务端尚未跟上：等待回调' },
      }
    }
    if (current.status === 'paid' || current.status === 'fulfilled') {
      // 服务端已支付：只喊账本去回读，不在这条链上加余额
      wallet.requestBalanceRefresh('reconcile')
      return {
        ok: true,
        value: { kind: 'awaitingConfirmation', order: current, note: '服务端已显示支付成功，等待回调确认' },
      }
    }
    if (current.status === 'paying') {
      // 服务端已有「支付中」记录：说明上一次请求其实到了，等回调即可，不要重发
      return {
        ok: true,
        value: { kind: 'awaitingConfirmation', order: current, note: '服务端已有支付中记录：等待用户完成支付' },
      }
    }
    if (current.status === 'created') {
      return {
        ok: true,
        value: { kind: 'retryable', order: current, note: '服务端仍是未支付：可用同一个幂等键重试一次' },
      }
    }
    return fail({ kind: 'illegalTransition', message: `服务端订单已是 ${current.status}，不能再发起支付` })
  }

  const handlePaymentCallback = async (callback: PaymentCallback): Promise<PurchaseResult<CallbackOutcome>> => {
    if (!callback.signatureVerified) {
      // 验签失败失败关闭：不改状态、不刷余额、不记台账（合法回调以后还能进来）
      return fail({ kind: 'callbackRejected', message: `回调 ${callback.callbackId} 验签未通过，拒绝处理` })
    }
    const order = orders.get(callback.orderId)
    if (order === undefined) {
      return fail({ kind: 'unknownOrder', message: `回调指向未知订单 ${callback.orderId}：先 restore 再对账` })
    }
    const nowMs = clock.nowMs()
    const recorded = ledger.record(`${CALLBACK_KEY}${callback.callbackId}`, callback.orderId, nowMs)
    if (recorded.kind === 'duplicate') {
      // 重复回调不是错误：它表示「这件事我已经处理过」。也不再请求余额刷新 ——
      // 每次重复都刷一次余额，会把账本域打成轮询
      return {
        ok: true,
        value: { applied: false, reason: 'duplicate', order, balanceRefreshRequested: false },
      }
    }
    const moved = transition(order, 'paid', nowMs)
    if (!moved.ok) {
      return {
        ok: true,
        value: { applied: false, reason: 'illegalTransition', order, balanceRefreshRequested: false },
      }
    }
    save(moved.order)
    // 回调**不**加余额：只发信号让账本域去问服务端
    wallet.requestBalanceRefresh('paymentCallback')
    return {
      ok: true,
      value: { applied: true, reason: 'applied', order: moved.order, balanceRefreshRequested: true },
    }
  }

  const reconcile = async (orderId: string): Promise<PurchaseResult<ReconcileOutcome>> => {
    const order = orders.get(orderId)
    if (order === undefined) {
      return fail({ kind: 'unknownOrder', message: `未知订单 ${orderId}：无法对账` })
    }
    const queried = await gateway.fetchOrder(orderId)
    if (queried.kind === 'timeout') {
      return { ok: true, value: { action: 'retryLater', order, steps: [], balanceRefreshRequested: false } }
    }
    if (queried.kind === 'failed') {
      return fail(queried.error)
    }
    const nowMs = clock.nowMs()
    const adopted = adoptServerState(order, queried.value, nowMs)
    if (adopted.kind === 'inSync') {
      return { ok: true, value: { action: 'inSync', order: adopted.order, steps: [], balanceRefreshRequested: false } }
    }
    if (adopted.kind === 'adopted') {
      const saved = save(adopted.order)
      const paid = saved.status === 'paid' || saved.status === 'fulfilled'
      if (paid) {
        wallet.requestBalanceRefresh('reconcile')
      }
      return { ok: true, value: { action: 'adoptedServer', order: saved, steps: [], balanceRefreshRequested: paid } }
    }
    // 服务端落后：本地已 paid 而服务端还没跟上 —— 补偿，不硬改本地、不刷余额
    const steps: readonly CompensationStep[] = [
      { code: 'queryOrderAgain', note: `间隔数十秒再查一次订单 ${orderId}（服务端异步落账）` },
      { code: 'openSupportTicket', note: `带订单号 ${orderId} 与回调 id 开工单，附本次对账结果` },
      { code: 'requestRefundReview', note: '若长时间服务端仍未显示已支付，转人工退款复核' },
    ]
    recordCompensation(orderId, steps, nowMs)
    return { ok: true, value: { action: 'compensationRequired', order: adopted.order, steps, balanceRefreshRequested: false } }
  }

  const restore = async (orderId: string): Promise<PurchaseResult<OrderSnapshot>> => {
    const queried = await gateway.fetchOrder(orderId)
    if (queried.kind === 'timeout') {
      return fail({
        kind: 'timeoutUnknown',
        message: '恢复订单超时：不能用本地缓存冒充恢复成功，稍后重试',
      })
    }
    if (queried.kind === 'failed') {
      return fail(queried.error)
    }
    const nowMs = clock.nowMs()
    const local = orders.get(orderId)
    const base =
      local === undefined
        ? createOrderState({
            orderId: queried.value.orderId,
            planId: queried.value.planId,
            amountYuan: queried.value.amountYuan,
            nowMs,
          })
        : local
    // 恢复的目的是回到**服务端真实状态**，所以这里直接采纳服务端状态，
    // 不走迁移白名单（服务端说 expired 就是 expired，本地缓存不是账本）。
    const restored: OrderSnapshot = {
      ...base,
      status: queried.value.status,
      payUrl: isTerminal(queried.value.status) ? null : base.payUrl,
      updatedAtMs: nowMs,
      revision: base.revision + 1,
    }
    save(restored)
    if (restored.status === 'paid' || restored.status === 'fulfilled') {
      wallet.requestBalanceRefresh('restore')
    }
    return { ok: true, value: restored }
  }

  return {
    getOrder: (orderId: string): OrderSnapshot | null => {
      const order = orders.get(orderId)
      return order === undefined ? null : order
    },
    orders: () => [...orders.values()],
    createOrder,
    pay,
    handlePaymentCallback,
    reconcile,
    restore,
    compensationQueue: () => [...compensations.values()],
  }
}
