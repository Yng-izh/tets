/**
 * F01 accounts 的网关接线（W14-01 子项 B）。
 *
 * 链路（每一层都是现成实现，本文件只把线接上）：
 *   账号域 `AccountGateway` ← `createConsumeAuthGateway`（W13 适配器，认 `ConsumeTransport`）
 *   ← `createConsumeTransport`（401 单飞刷新 + 重放一次，JWT 只进 header）
 *   ← 注入的 `NetworkPort`（真机 = expo/fetch 包装，CI = 脚本回放）
 *   ＋ token 现读 / 刷新 / 会话失效三个回调（由调用方给，见下）。
 *
 * 为什么 token 三个回调由调用方注入而不是这里实现：token 的落地方式跟着平台走
 * （原生 = Keystore/Keychain，Web = 明文 localStorage，W4-G 已如实登记），
 * 而「token 存哪」一旦被适配层决定，账号域就再也换不了存储介质。这里只认一份**窄接口**：
 * `readAccessToken()` 现读、`refreshOnce()` 换新、`onSessionLost()` 清态。
 *
 * `baseUrl` 同样由调用方注入（真源 `config/endpoints.json` 的 `consume.baseUrl`）：
 * 本层不认识任何域名，写死一个就等于开了第二个真源。
 */
import { createConsumeAuthGateway, createConsumeTransport } from '../../../../../src/infrastructure/providers/index.js'
import type { AccountGateway } from '../../../../../src/features/accounts/index.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'

/** token 三件事的窄接口（谁实现谁负责存哪；本层不假设存储介质）。 */
export type MobileTokenSource = {
  /** 现读当前 access token；没有会话就回 null（不做缓存 —— 缓存过期 token 比没有更坏）。 */
  readAccessToken(): string | null
  /** 换一个新 token（内部去调 `/api/v1/auth/refresh`）；回 null 表示刷新失败。 */
  refreshOnce(): Promise<{ readonly accessToken: string } | null>
  /** 会话真失效：清登录态、回登录页。刷新失败时**只调一次**。 */
  onSessionLost(): void
}

export type MobileAccountGatewayWiring = {
  readonly network: NetworkPort
  /** 网关根（来自 `config/endpoints.json`），本层不写死域名。 */
  readonly baseUrl: string
  readonly tokens: MobileTokenSource
  readonly nowMs?: () => number
  /** 设备码来源（注册时可选带上；回 null 就不带这个字段）。 */
  readonly readDeviceId?: () => string | null
}

export const createMobileAccountGateway = (wiring: MobileAccountGatewayWiring): AccountGateway => {
  const transport = createConsumeTransport({
    network: wiring.network,
    baseUrl: wiring.baseUrl,
    readAccessToken: () => wiring.tokens.readAccessToken(),
    refreshOnce: () => wiring.tokens.refreshOnce(),
    onSessionLost: () => wiring.tokens.onSessionLost(),
  })
  return createConsumeAuthGateway({
    transport,
    ...(wiring.nowMs === undefined ? {} : { nowMs: wiring.nowMs }),
    ...(wiring.readDeviceId === undefined ? {} : { readDeviceId: wiring.readDeviceId }),
  })
}
