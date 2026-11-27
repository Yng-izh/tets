/**
 * CheckoutPort 的 Web 实现：把「App 内浏览器打开服务端下发的收款页」+「服务端订单查询」接成端口。
 *
 * 两个依赖都**注入**（组合根接线，见 README「接线位置」）：
 *   - `openUrl`：现网是 `services/ours/transport.ts` 的 `openPayLinkInApp`（App 内浏览器）；
 *   - `lookupOrder`：现网是 `services/ours/api.ts` 的订单查询。**没有它能力就 blocked** ——
 *     打不开收银台的后果是用户点不动，而「能付款但核验不了」的后果是用户付了钱却没人认账。
 *     这两种现场里，只有后者不能接受，所以宁可整条链路阻断。
 */
import {
  CheckoutError,
  CHECKOUT_PORT,
  normalizeServerStatus,
  requireHttpsPayUrl,
  settlePayment,
  type CheckoutPort,
  type PayPageResult,
  type PaymentVerification,
} from './checkoutPort.js'
import {
  capabilityAvailable,
  capabilityBlocked,
  requireCapability,
  type Capability,
} from './capability.js'

/** 打开收款页：返回 false 表示宿主拒绝打开（不是「已支付」） */
export type PayPageOpener = (url: string) => Promise<boolean>

/** 服务端订单查询：返回值按 `normalizeServerStatus` 收敛，认不出来的按 unknown */
export type OrderLookup = (orderId: string) => Promise<unknown>

export type WebCheckoutOptions = {
  /** undefined = 没有可用的收银台打开方式；由组合根注入 */
  openUrl?: PayPageOpener | null
  /** undefined = 没有服务端订单查询：能力 blocked（禁止客户端自报支付成功） */
  lookupOrder?: OrderLookup | null
  /** 收款页主机白名单（来自 config/endpoints*.json）；缺省不限制主机，但仍只允许 https */
  allowedHosts?: readonly string[]
}

export const createWebCheckoutPort = (options: WebCheckoutOptions = {}): CheckoutPort => {
  const openUrl = options.openUrl ?? null
  const lookupOrder = options.lookupOrder ?? null
  const allowedHosts = options.allowedHosts
  const capability = (): Capability => {
    if (lookupOrder === null) {
      return capabilityBlocked('missing-bridge', '没有服务端订单查询接口：无法核验支付，整条支付链路阻断')
    }
    if (openUrl === null) {
      return capabilityBlocked('not-implemented', '当前宿主没有可用的收银台打开方式')
    }
    return capabilityAvailable()
  }
  return {
    capability,
    async openPayPage(input): Promise<PayPageResult> {
      requireCapability(CHECKOUT_PORT, capability())
      const url = requireHttpsPayUrl(input.url, allowedHosts)
      if (openUrl === null) {
        throw new CheckoutError('open-failed', '收银台打开方式未注入')
      }
      let opened: boolean
      try {
        opened = await openUrl(url)
      } catch (error) {
        throw new CheckoutError('open-failed', `打开收款页失败: ${String(error)}`, error)
      }
      if (!opened) {
        throw new CheckoutError('open-failed', '系统拒绝了收款页的打开请求')
      }
      return { opened: true }
    },
    async verifyPayment(input): Promise<PaymentVerification> {
      requireCapability(CHECKOUT_PORT, capability())
      if (lookupOrder === null) {
        // 走不到（capability 已挡），保留这一跳是为了不写非空断言
        throw new CheckoutError('unverified', '没有服务端订单查询接口')
      }
      let raw: unknown
      try {
        raw = await lookupOrder(input.orderId)
      } catch (error) {
        // 网络失败 / 超时 / 订单不存在：明确「没核验出来」，绝不当成功
        throw new CheckoutError('unverified', `订单 ${input.orderId} 核验失败: ${String(error)}`, error)
      }
      return settlePayment({
        orderId: input.orderId,
        serverStatus: normalizeServerStatus(raw),
        clientClaim: input.clientClaim,
      })
    },
  }
}
