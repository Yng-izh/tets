/**
 * CheckoutPort —— 收银台 / 支付的统一端口（11 §6「Checkout / Purchase」，11 §6.2 商业化门禁）。
 *
 * 这个端口存在的唯一理由是钉住一条**安全语义**：
 *
 *   > 支付成功必须由服务端核验；客户端自报（回调 / 深链参数 / 前端页面说「已支付」）不是证据，
 *   > 客户端不得因此自行加余额（11 §6.2：客户端不因为支付回调成功而自行加余额）。
 *
 * 所以端口只暴露两件事：
 *   - `openPayPage`：把服务端下发的收款页打开（App 内浏览器）。它的返回值**只有 `opened`**，
 *     类型上就没有 `paid` / `success` 字段 —— 想从「打开了页面」推出「已支付」，编译期就不成立。
 *   - `verifyPayment`：**永远**查服务端。客户端 claim 只用于比对告警：claim 说已支付而服务端说没到账，
 *     直接抛 `client-claim-rejected`（这种不一致必须让上层看见，不能吞掉）。
 *
 * 服务端查询函数由组合根注入（`ours/api` 的订单查询），端口自己不发网络请求 —— 与 NetworkPort
 * 的分层约定一致：端口不认识渠道、不认识 store。
 */
import type { Capability } from './capability.js'

export const CHECKOUT_PORT = 'checkoutPort'

export type CheckoutErrorKind =
  /** 能力缺失（发行渠道不允许客户端支付 / 没有验单接口） */
  | 'blocked'
  /** 收款页地址不是 https（明文或自定义 scheme 一律拒绝） */
  | 'invalid-url'
  /** 打开收款页失败（系统浏览器 / App 内浏览器起不来） */
  | 'open-failed'
  /** 服务端没能给出结论（超时 / 网络失败 / 订单不存在）：**不可**当成功也不可当失败 */
  | 'unverified'
  /** 客户端说已支付，但服务端说没到账 —— 明确的自报冲突 */
  | 'client-claim-rejected'

export class CheckoutError extends Error {
  readonly kind: CheckoutErrorKind

  constructor(kind: CheckoutErrorKind, message: string, cause?: unknown) {
    super(message)
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause
    }
    this.name = 'CheckoutError'
    this.kind = kind
  }
}

/** 服务端订单状态（词汇与后端对账口径一致；`unknown` = 服务端没说清） */
export type ServerPaymentStatus = 'paid' | 'pending' | 'failed' | 'unknown'

export type PaymentVerification = {
  readonly orderId: string
  readonly status: ServerPaymentStatus
  /** 恒为 'server'：这个结论来自服务端查询，不是本地推断 */
  readonly verifiedBy: 'server'
  /** 恒为 true：客户端 claim 未参与结论（不一致时已经抛错，不会走到这里） */
  readonly clientClaimIgnored: true
}

export type PayPageResult = {
  readonly opened: true
}

export interface CheckoutPort {
  capability(): Capability
  /** 打开收款页。**不产生任何「已支付」结论**，返回值里也没有这个字段 */
  openPayPage(input: { orderId: string; url: string }): Promise<PayPageResult>
  /** 查服务端订单状态。claim 只用来发现冲突，不参与结论 */
  verifyPayment(input: { orderId: string; clientClaim?: unknown }): Promise<PaymentVerification>
}

/** 客户端 claim 是否在声称「已支付」（三种历史写法都认：'paid' / 'success' / { status: 'paid' }） */
export const clientClaimedPaid = (claim: unknown): boolean => {
  if (claim === undefined || claim === null) {
    return false
  }
  if (typeof claim === 'string') {
    const value = claim.trim().toLowerCase()
    return value === 'paid' || value === 'success' || value === 'succeeded'
  }
  const status = (claim as { status?: unknown }).status
  if (typeof status === 'string') {
    const value = status.trim().toLowerCase()
    return value === 'paid' || value === 'success' || value === 'succeeded'
  }
  return false
}

/**
 * 收款页地址校验：只允许 https，且（给了白名单时）主机必须在白名单内。
 *
 * 为什么不用 `isOpenableCheckout`（ours/api）：那是渠道层的业务判断，还允许内部 http 联调地址；
 * 端口是安全边界，默认只放 https，白名单由组合根按 `config/endpoints*.json` 传入。
 */
export const requireHttpsPayUrl = (url: string, allowedHosts?: readonly string[]): string => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new CheckoutError('invalid-url', `收款页地址不是合法 URL: ${url}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new CheckoutError('invalid-url', `收款页必须是 https（当前 ${parsed.protocol}）`)
  }
  if (allowedHosts !== undefined && allowedHosts.length > 0 && !allowedHosts.includes(parsed.host)) {
    throw new CheckoutError('invalid-url', `收款页主机不在白名单内: ${parsed.host}`)
  }
  return parsed.toString()
}

const KNOWN_STATUSES: readonly ServerPaymentStatus[] = ['paid', 'pending', 'failed', 'unknown']

/** 服务端返回值的形状收敛：认不出来的东西一律按 `unknown`（不猜「已支付」） */
export const normalizeServerStatus = (value: unknown): ServerPaymentStatus =>
  typeof value === 'string' && (KNOWN_STATUSES as readonly string[]).includes(value)
    ? (value as ServerPaymentStatus)
    : 'unknown'

/**
 * 验单收口：Web 与 fake 两个适配器都调它，保证「服务端说了算」只有一份实现。
 *
 * 三条分支：
 *   1. `unknown` → 抛 `unverified`（服务端没给结论；上层应提示「请稍后在订单记录里查看」，
 *      而不是重试扣费，也不是加余额）；
 *   2. claim 说已支付但服务端不是 paid → 抛 `client-claim-rejected`；
 *   3. 其余如实返回服务端状态（`pending` / `failed` 也都是合法结论）。
 */
export const settlePayment = (input: {
  orderId: string
  serverStatus: ServerPaymentStatus
  clientClaim?: unknown
}): PaymentVerification => {
  const orderId = input.orderId.trim()
  if (orderId === '') {
    throw new CheckoutError('unverified', '订单号为空，无法向服务端核验')
  }
  if (input.serverStatus === 'unknown') {
    throw new CheckoutError('unverified', `订单 ${orderId}：服务端未给出结论，不能据此加余额或重试扣费`)
  }
  if (clientClaimedPaid(input.clientClaim) && input.serverStatus !== 'paid') {
    throw new CheckoutError(
      'client-claim-rejected',
      `订单 ${orderId}：客户端声称已支付，但服务端状态是 ${input.serverStatus}`
    )
  }
  return {
    orderId,
    status: input.serverStatus,
    verifiedBy: 'server',
    clientClaimIgnored: true,
  }
}

/** 端口对象上允许出现的方法名：多一个 `markPaid()` 之类的就会被合同测试点名 */
export const CHECKOUT_PORT_METHODS: readonly string[] = ['capability', 'openPayPage', 'verifyPayment']
