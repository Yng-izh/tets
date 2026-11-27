/**
 * 网页支付回跳的对账（W13-03）：`webPayReturn` 那套 —— 回跳地址解析 → 查询订单状态 → 幂等兑现。
 *
 * 三条不能让步的口径：
 *
 * 1. **回跳参数不是证据**。地址里的 `status=paid` 只能当提示：谁能构造一个地址谁就能写 paid。
 *    所以 `planPayReturnReconcile` 无论如何第一步都是 `queryOrderStatus`（服务端说了算），
 *    计划里**没有**金额字段 —— 想「照回跳上的数字加余额」在类型上就不成立。
 * 2. **幂等按订单号**：同一订单回跳多次（用户刷新 / 浏览器重复打开）只兑现一次。
 *    已经兑现过的订单，计划里只剩 `refreshBalance`（回读余额），不再走兑现那一步。
 * 3. **缺订单号就交给人**：`manual` 而不是猜一个订单。猜错等于兑现到别人头上。
 *
 * 纯文件：不读时钟、不发请求、不解析签名（验签在网关），只做字符串解析与决策。
 */

/** 回跳里能表达的状态（`unknown` = 回跳没写 / 认不出，一律按「去查」处理） */
export type PayReturnStatus = 'paid' | 'failed' | 'cancelled' | 'pending' | 'unknown'

export type PayReturnParams = {
  readonly orderId: string | null
  readonly requestId: string | null
  readonly statusRaw: string | null
  readonly status: PayReturnStatus
  /** 只用于展示 / 日志对照，**不参与入账** */
  readonly amountYuan: number | null
  /** 回跳里出现过的参数名（值一律不留：回跳可能带着 token / 签名） */
  readonly keys: readonly string[]
}

/** 各渠道对同一个字段的不同叫法（都只认小写比较） */
const ORDER_ID_KEYS = ['orderid', 'order_id', 'out_trade_no', 'outtradeno', 'trade_no']
const REQUEST_ID_KEYS = ['requestid', 'request_id', 'idempotencykey', 'idempotency_key']
const STATUS_KEYS = ['status', 'trade_status', 'tradestatus', 'result', 'payresult']
const AMOUNT_YUAN_KEYS = ['amountyuan', 'amount_yuan', 'amount', 'total_amount']
const AMOUNT_FEN_KEYS = ['totalfee', 'total_fee', 'amount_fen', 'amountfen']

const PAID_WORDS = ['paid', 'success', 'trade_success', 'tradesuccess', 'ok', 'finished']
const FAILED_WORDS = ['failed', 'fail', 'error', 'trade_failed', 'tradefailed']
const CANCELLED_WORDS = ['cancelled', 'canceled', 'closed', 'trade_closed', 'tradeclosed']
const PENDING_WORDS = ['pending', 'processing', 'waiting', 'trade_pending', 'in_progress']

const safeDecode = (value: string): string => {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    return value
  }
}

type Pair = { readonly key: string; readonly value: string }

/** 把 `?a=1&b=2`、`a=1&b=2`、甚至整条 URL 都切成键值对（不依赖 URL 类，纯字符串） */
const pairsOf = (raw: string | null | undefined): readonly Pair[] => {
  if (typeof raw !== 'string') {
    return []
  }
  let query = raw.trim()
  if (query === '') {
    return []
  }
  const hash = query.indexOf('#')
  if (hash >= 0) {
    query = query.slice(0, hash)
  }
  const question = query.indexOf('?')
  if (question >= 0) {
    query = query.slice(question + 1)
  } else if (!query.includes('=')) {
    return []
  }
  const pairs: Pair[] = []
  for (const chunk of query.split('&')) {
    if (chunk === '') {
      continue
    }
    const eq = chunk.indexOf('=')
    const key = eq < 0 ? chunk : chunk.slice(0, eq)
    const value = eq < 0 ? '' : chunk.slice(eq + 1)
    const normalizedKey = safeDecode(key).trim()
    if (normalizedKey === '') {
      continue
    }
    pairs.push({ key: normalizedKey, value: safeDecode(value).trim() })
  }
  return pairs
}

const valueOf = (pairs: readonly Pair[], candidates: readonly string[]): string | null => {
  for (const candidate of candidates) {
    for (const pair of pairs) {
      if (pair.key.toLowerCase() === candidate && pair.value !== '') {
        return pair.value
      }
    }
  }
  return null
}

const statusOf = (raw: string | null): PayReturnStatus => {
  if (raw === null) {
    return 'unknown'
  }
  const normalized = raw.toLowerCase()
  if (PAID_WORDS.includes(normalized)) {
    return 'paid'
  }
  if (FAILED_WORDS.includes(normalized)) {
    return 'failed'
  }
  if (CANCELLED_WORDS.includes(normalized)) {
    return 'cancelled'
  }
  if (PENDING_WORDS.includes(normalized)) {
    return 'pending'
  }
  return 'unknown'
}

const amountOf = (pairs: readonly Pair[]): number | null => {
  const yuan = valueOf(pairs, AMOUNT_YUAN_KEYS)
  if (yuan !== null) {
    const parsed = Number.parseFloat(yuan)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }
  const fen = valueOf(pairs, AMOUNT_FEN_KEYS)
  if (fen !== null) {
    const parsed = Number.parseFloat(fen)
    if (Number.isFinite(parsed)) {
      return Math.round(parsed) / 100
    }
  }
  return null
}

/** 解析回跳地址（整条 URL 或裸 query 都行）。畸形输入一律降级成「什么都没解析到」，不抛 */
export const parsePayReturnUrl = (url: string | null | undefined): PayReturnParams => {
  const pairs = pairsOf(url)
  const statusRaw = valueOf(pairs, STATUS_KEYS)
  return {
    orderId: valueOf(pairs, ORDER_ID_KEYS),
    requestId: valueOf(pairs, REQUEST_ID_KEYS),
    statusRaw,
    status: statusOf(statusRaw),
    amountYuan: amountOf(pairs),
    keys: pairs.map((pair) => pair.key),
  }
}

/** 对账计划里允许出现的步骤，顺序固定（先查、再兑现、最后回读余额） */
export type PayReturnStep = 'queryOrderStatus' | 'autoRedeem' | 'refreshBalance'

export type PayReturnPlan =
  | {
      readonly kind: 'query-order'
      readonly orderId: string
      /** 幂等键：同一订单多次回跳只兑现一次 */
      readonly idempotencyKey: string
      readonly steps: readonly PayReturnStep[]
      /** 回跳自称的状态，只当提示（真正结论来自服务端） */
      readonly claimedStatus: PayReturnStatus
      readonly reason: string
    }
  | {
      readonly kind: 'already-settled'
      readonly orderId: string
      readonly idempotencyKey: string | null
      readonly steps: readonly PayReturnStep[]
      readonly reason: string
    }
  | {
      readonly kind: 'manual'
      readonly orderId: null
      readonly idempotencyKey: null
      readonly steps: readonly []
      readonly reason: 'missing-order-id'
    }

export type PayReturnReconcileInput = {
  readonly params: PayReturnParams
  /** 本地已经兑现成功的订单号（与自动兑现共用同一份去重集合） */
  readonly alreadyFulfilledOrderIds: readonly string[]
}

/** 回跳幂等键：与 `autoRedeem` 的 `redeem:<orderId>` 区分开（一个订单一次回跳对账） */
export const payReturnIdempotencyKeyOf = (orderId: string): string => `pay-return:${orderId}`

/**
 * 产出「该查哪个订单」的计划。
 *
 * 注意 `already-settled` 分支的 steps：只回读余额，**不含** `autoRedeem` ——
 * 这就是「刷新页面不会二次扣」在数据结构上的样子（不是靠一个 if 挡住）。
 */
export const planPayReturnReconcile = (input: PayReturnReconcileInput): PayReturnPlan => {
  const orderId = input.params.orderId
  if (orderId === null || orderId.trim() === '') {
    return {
      kind: 'manual',
      orderId: null,
      idempotencyKey: null,
      steps: [],
      reason: 'missing-order-id',
    }
  }
  const normalized = orderId.trim()
  const idempotencyKey = payReturnIdempotencyKeyOf(normalized)
  if (input.alreadyFulfilledOrderIds.includes(normalized)) {
    return {
      kind: 'already-settled',
      orderId: normalized,
      idempotencyKey,
      steps: ['refreshBalance'],
      reason: '该订单已兑现过（本地按订单号去重），只回读余额',
    }
  }
  return {
    kind: 'query-order',
    orderId: normalized,
    idempotencyKey,
    steps: ['queryOrderStatus', 'autoRedeem', 'refreshBalance'],
    claimedStatus: input.params.status,
    reason: '先向服务端查订单状态，再按订单自动兑现（回跳自称的状态不作证据）',
  }
}

/** 一步到位：解析 + 计划（接线层只调这一个） */
export const planWebPayReturn = (input: {
  readonly url: string | null | undefined
  readonly alreadyFulfilledOrderIds: readonly string[]
}): { readonly params: PayReturnParams; readonly plan: PayReturnPlan } => {
  const params = parsePayReturnUrl(input.url)
  return {
    params,
    plan: planPayReturnReconcile({ params, alreadyFulfilledOrderIds: input.alreadyFulfilledOrderIds }),
  }
}
