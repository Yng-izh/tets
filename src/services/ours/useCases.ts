/**
 * 「我们的渠道」应用层用例（F06 卡密/额度、F07 收款页与付款记录）。
 *
 * 为什么要有这一层（D03）：`ARCH-UI-NO-INFRA` 禁止 `src/components`、`src/app` 直接 import
 * `ours/api.ts` / `ours/transport.ts`。原因不是「好看」：transport.ts 里装着 `@capacitor/core`
 * 与 `@capacitor/browser`，组件一旦直接摸它，界面就与原生桥、网络实现绑死——组件测试必须
 * 打桩整个传输层，换平台（Web / 原生）要改组件。所以界面真正需要的那几件事在这里收敛成用例：
 *
 *  - `listServices`        服务/套餐列表（GET /api/plans）
 *  - `redeemCode`          卡密兑换（本机池优先，池整条不通才兜底旧 /api/redeem）
 *  - `probeOursKey`        服务端认不认这把 Key（GET /api/balance，只用于提示，不当余额）
 *  - `listPaymentRecords`  付款记录（GET /api/orders）
 *  - `openPayLink`         取收款页地址并在 App 内打开（/api/pay-link + 内嵌浏览器）
 *
 * 本层只认**端口**：传输端口（`OursTransport`）与应用内打开端口（`openInApp`）都由调用方注入，
 * 缺省值在文件底部一次性接线（`DEFAULT_PORTS`，唯一接触 transport.ts 的地方）。
 * 因此本文件不碰 DOM、不判平台、不读 localStorage，单测用假端口就能断言「界面到底发了什么」。
 */
import {
  fetchPayLink,
  fetchPlans,
  formatPoints,
  probeApiKey,
  type OursKeyProbe,
  type OursMessageKey,
  type OursPlansState,
  type OursTransport,
} from './api.js'
import { fetchPaymentRecords, type PaymentRecordsResult } from './paymentRecords.js'
import { redeemCardMigrated, type RedeemCardResult } from '../invite/api.js'
import { httpTransport, openPayLinkInApp } from './transport.js'

/**
 * 界面只认这里的类型：`OursMessageKey`（文案 key）与 `OursKeyProbe`（Key 探测结果）
 * 原本都得从 `ours/api.ts` 取，组件直接 import 就是一条 D03 违规；转发一次把依赖收在本层。
 */
export type { OursKeyProbe, OursMessageKey, OursPlansState, PaymentRecordsResult, RedeemCardResult }
/** 积分数值格式化：纯函数，界面到处在用，同样经本层转发（组件不再 import api.ts） */
export { formatPoints }

/**
 * 用例需要的端口。两个都必须可注入：传输端口决定「怎么发请求」，
 * 打开端口决定「怎么弹收款页」，测试各用各的假实现。
 */
export type OursUseCasePorts = {
  transport: OursTransport
  /** 在 App 内打开收款页；返回 false = 打不开（绝不做整页跳转兜底） */
  openInApp: (url: string, onClosed: () => void) => Promise<boolean>
}

/**
 * 缺省接线：原生走 CapacitorHttp、Web 走 fetch，收款页用 `@capacitor/browser`。
 * 这是**唯一**一处把平台实现接进用例的地方；界面与用例本身都只看见端口。
 */
const DEFAULT_PORTS: OursUseCasePorts = { transport: httpTransport, openInApp: openPayLinkInApp }

const portsOf = (override: Partial<OursUseCasePorts> = {}): OursUseCasePorts => ({
  ...DEFAULT_PORTS,
  ...override,
})

/**
 * 默认传输端口（原生 CapacitorHttp / Web fetch）。
 *
 * 为什么还要单独导出：邀请 / 绑定 / 自愈这一串用例（`services/invite/*`）的签名要求调用方
 * 传一个 `OursTransport`，而调用方是组件 —— 组件要是自己 import `transport.js`，
 * 就又回到了 D03 想消灭的「界面直连基础设施」。所以由本层把同一份端口转发出去。
 */
export const oursTransport: OursTransport = httpTransport

/** F06 · 服务/套餐列表。空列表是「已下架」这个正常状态，不是失败（见 api.ts 的 OursPlansState） */
export const listServices = (ports?: Partial<OursUseCasePorts>): Promise<OursPlansState> =>
  fetchPlans(portsOf(ports).transport)

/**
 * F06 · 卡密兑换。走池优先链路（`redeemCardMigrated`）：业务错误直接返回、不兜底，
 * 只有「池这条链路本身不通」才回落到旧 /api/redeem，避免重复提交。
 */
export const redeemCode = (
  input: { cardNo: string; apiKey: string },
  ports?: Partial<OursUseCasePorts>
): Promise<RedeemCardResult> => redeemCardMigrated(input, portsOf(ports).transport)

/**
 * F06 · 服务端认不认这把 Key。只用于「刚领到的 Key 是否可用」这类提示，
 * **不参与额度**（额度只认邀请服务的 remaining_points）。
 */
export const probeOursKey = (
  apiKey: string,
  ports?: Partial<OursUseCasePorts>
): Promise<OursKeyProbe> => probeApiKey(apiKey, portsOf(ports).transport)

/** F07 · 付款记录（只读查询，重试安全） */
export const listPaymentRecords = (
  apiKey: string,
  ports?: Partial<OursUseCasePorts>
): Promise<PaymentRecordsResult> => fetchPaymentRecords(apiKey, portsOf(ports).transport)

/** F07 · 打开收款页的结果：idle = 已打开（或用户已返回）；error = 带可读文案 key */
export type OpenPayLinkOutcome = { status: 'idle' } | { status: 'error'; messageKey: OursMessageKey }

/**
 * F07 · 取收款页地址并在 App 内打开。
 *
 * 地址每次现取（小铺随时可能换链接），取不到就把**服务端给的失败文案**原样带回界面；
 * 打开失败单独一个 key（`oursPayOpenFailed`），不能和「取地址失败」混成一句 ——
 * 前者是通道问题（可重试），后者是这台设备没有内嵌浏览器（换设备/升级壳子）。
 * `onClosed` 只代表「用户回来了」，**不代表付款成功**：我们这边没有订单可查。
 */
export const openPayLink = async (
  onClosed: () => void,
  ports?: Partial<OursUseCasePorts>
): Promise<OpenPayLinkOutcome> => {
  const { transport, openInApp } = portsOf(ports)
  const link = await fetchPayLink(transport)
  if (link.status === 'error') {
    return { status: 'error', messageKey: link.messageKey }
  }
  const opened = await openInApp(link.url, onClosed)
  return opened ? { status: 'idle' } : { status: 'error', messageKey: 'oursPayOpenFailed' }
}
