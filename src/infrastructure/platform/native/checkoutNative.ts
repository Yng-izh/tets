/**
 * CheckoutPort 的 Android 原生适配器 —— 旧 `CheckoutBrowserPlugin.java` 的端口化（W11-04）。
 *
 * 两件事，一个结论：
 *   1. **拉起**：用 Custom Tabs（`androidx.browser`，旧实现是裸 `ACTION_VIEW`）打开服务端下发的
 *      收款页。返回值只有 `opened` —— 端口类型里根本没有 `paid` / `success` 字段，想从「页面打开了」
 *      推出「已支付」，编译期就不成立。
 *   2. **回前台**：Custom Tabs 是**外部**界面，支付结束后用户自己回到 App。回前台这一刻才是
 *      「可以去查单了」的信号，所以这里把它做成一条显式订阅（{@link createNativeCheckoutReturnWatcher}），
 *      而不是让调用方去猜时间。
 *   3. **结论只认服务端**：`verifyPayment` 永远调注入的 `lookupOrder`（`services/ours/api.ts` 的
 *      订单查询），并用 `checkoutPort.ts` 的 {@link settlePayment} 收口。客户端 claim 只用于发现
 *      冲突：claim 说已支付而服务端说没到账 → 直接抛 `client-claim-rejected`，不许吞掉。
 *
 * 为什么「没有订单查询接口」时整条链路 blocked（连收款页都不许开）：
 *   · 打不开收银台 → 用户点不动，损失一次转化，可恢复；
 *   · 打开并付了钱但核验不了 → 用户付了钱却没人认账，不可接受。
 *   两种现场里只有后者不能接受，所以宁可整条阻断。这也是旧 `CheckoutBrowserPlugin` 只回
 *   `{ opened: true }` / `resolveLocation()` 而**从不回支付结果**的原因。
 */
import {
  capabilityAvailable,
  capabilityBlocked,
  requireCapability,
  type Capability,
} from '../capability.js'
import {
  CHECKOUT_PORT,
  CheckoutError,
  normalizeServerStatus,
  requireHttpsPayUrl,
  settlePayment,
  type CheckoutPort,
  type PayPageResult,
  type PaymentVerification,
} from '../checkoutPort.js'
import type { OrderLookup } from '../checkoutPortWeb.js'

/**
 * 原生收银台模块的最小形状（旧 `CheckoutBrowser` 插件 → Expo Module）。
 *
 *   · `open({ url })`        —— 旧 `open`：只放行 https（这里再由端口校验一次），回 `{ opened: true }`
 *   · `resolveLocation(...)` —— 旧 `resolveLocation`：只取 302 的 `Location`（不跟随、不把正文交给 JS）。
 *                               它是 `/buy` 的兜底，不影响端口结论，所以可选。
 *   · `onReturnToForeground` —— Custom Tabs 关闭 / App 回到前台。宿主没有这条事件时，
 *                               {@link createNativeCheckoutReturnWatcher} 会如实报 blocked。
 */
export type CheckoutBrowserModule = {
  open?(input: { readonly url: string }): Promise<unknown>
  resolveLocation?(input: { readonly url: string }): Promise<unknown>
  onReturnToForeground?(listener: () => void): () => void
}

export type NativeCheckoutOptions = {
  /** null = 没有注入原生收银台模块 */
  module: CheckoutBrowserModule | null
  /** 服务端订单查询。**null = 整条链路 blocked**（禁止客户端自报支付成功） */
  lookupOrder: OrderLookup | null
  /** 收款页主机白名单（来自 `config/endpoints*.json`）；缺省不限制主机，但仍是 https-only */
  allowedHosts?: readonly string[]
}

const recordOf = (raw: unknown): Record<string, unknown> =>
  raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}

/** 服务端返回值里取状态字段：`{ status }` 与直接给字符串两种历史写法都认，其余交给 normalize 收敛 */
const serverStatusFieldOf = (raw: unknown): unknown =>
  raw !== null && typeof raw === 'object' ? recordOf(raw).status : raw

export const createNativeCheckoutPort = (options: NativeCheckoutOptions): CheckoutPort => {
  const module = options.module
  const lookupOrder = options.lookupOrder
  const capability = (): Capability => {
    if (lookupOrder === null) {
      return capabilityBlocked(
        'missing-bridge',
        '没有服务端订单查询接口：无法核验支付，整条支付链路阻断（宁可点不动，也不许前端判成功）'
      )
    }
    if (module === null) {
      return capabilityBlocked('missing-bridge', '没有注入 CheckoutBrowser 原生模块：拉不起 Custom Tabs')
    }
    if (typeof module.open !== 'function') {
      return capabilityBlocked('missing-bridge', '原生模块没有 open()：拉不起收款页')
    }
    return capabilityAvailable('收款页由 Custom Tabs 打开；支付结论只来自服务端订单查询')
  }
  return {
    capability,
    async openPayPage(input): Promise<PayPageResult> {
      requireCapability(CHECKOUT_PORT, capability())
      // 端口自己的 https 边界（原生插件也查一次 `https://` 前缀，两道互不替代）
      const url = requireHttpsPayUrl(input.url, options.allowedHosts)
      const native = module
      if (native === null || native.open === undefined) {
        throw new CheckoutError('open-failed', '原生模块没有 open()：拉不起收款页')
      }
      const open = native.open
      let raw: unknown
      try {
        raw = await open({ url })
      } catch (error) {
        throw new CheckoutError('open-failed', `打开收款页失败: ${String(error)}`, error)
      }
      // 只有明确的 opened:true 算打开。`{}` / `undefined` / `{ opened: 'yes' }` 一律当失败 ——
      // 这一步唯一的语义是「界面起来了没有」，含糊就等于没起。
      if (recordOf(raw).opened !== true) {
        throw new CheckoutError('open-failed', 'Custom Tabs 未确认打开（返回里没有 opened: true）')
      }
      return { opened: true }
    },
    async verifyPayment(input): Promise<PaymentVerification> {
      requireCapability(CHECKOUT_PORT, capability())
      if (lookupOrder === null) {
        // 走不到（capability 已挡），保留这一跳为了不写非空断言
        throw new CheckoutError('unverified', '没有服务端订单查询接口')
      }
      const orderId = input.orderId.trim()
      let raw: unknown
      try {
        raw = await lookupOrder(orderId)
      } catch (error) {
        // 网络失败 / 超时 / 404：**不可**当成功，也不当失败 —— unverified 的语义就是这个
        throw new CheckoutError('unverified', `服务端订单查询失败，无法确认支付结果: ${String(error)}`, error)
      }
      // 订单不存在（undefined / null）/ 状态字段认不出来 → 'unknown' → settlePayment 抛 unverified。
      // 客户端 claim 只有在「服务端说 paid」时才被忽略；claim 说 paid 而服务端不是 paid 时抛冲突。
      return settlePayment({
        orderId,
        serverStatus: normalizeServerStatus(serverStatusFieldOf(raw)),
        clientClaim: input.clientClaim,
      })
    },
  }
}

export type NativeCheckoutReturnWatcher = {
  capability(): Capability
  /** 回前台时回调一次。返回退订函数；没有这条事件时**抛错**，不返回一个永远不响的订阅 */
  subscribe(onReturn: () => void): () => void
}

/**
 * 「用户从 Custom Tabs 回到 App」的订阅口。
 *
 * 单独一个工厂而不是塞进端口：端口的方法表（`CHECKOUT_PORT_METHODS`）只有
 * `capability` / `openPayPage` / `verifyPayment`，多一个 `onReturn()` 就会被合同测试点名。
 * 回前台这件事本身也不产生任何支付结论 —— 它只是「该去查单了」的时钟。
 */
export const createNativeCheckoutReturnWatcher = (options: {
  module: CheckoutBrowserModule | null
}): NativeCheckoutReturnWatcher => {
  const module = options.module
  const capability = (): Capability =>
    module === null || typeof module.onReturnToForeground !== 'function'
      ? capabilityBlocked('missing-bridge', '原生模块没有 onReturnToForeground()：拿不到「支付结束回到 App」的时刻')
      : capabilityAvailable()
  return {
    capability,
    subscribe(onReturn) {
      requireCapability(CHECKOUT_PORT, capability())
      if (module === null || module.onReturnToForeground === undefined) {
        // 走不到（capability 已挡）
        throw new CheckoutError('blocked', '原生模块没有 onReturnToForeground()')
      }
      return module.onReturnToForeground(onReturn)
    },
  }
}
