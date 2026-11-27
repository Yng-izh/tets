/**
 * 账本域（F06）的注入端口。
 *
 * 网关只有「读 + 两种入账申请（redeem / claim）」这几条路：
 * 没有 `setBalance`，因为账本唯一权威在服务端，客户端连改账的通道都不该存在。
 */
import type { ClaimOutcome, RedeemOutcome, UsagePage, WalletBalance, WalletErrorBody } from './types.js'

/**
 * 单次调用结果：`timeout` 单独一态。超时是**结果未知**（可能已经入账），
 * 必须与业务失败分开，调用方要按「先查询再决定」处理，不能直接重试。
 */
export type WalletCallOutcome<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'failed'; readonly error: WalletErrorBody }
  | { readonly kind: 'timeout' }

export interface WalletGateway {
  fetchBalance(): Promise<WalletCallOutcome<WalletBalance>>
  fetchUsage(params: { limit: number; cursor: string | null }): Promise<WalletCallOutcome<UsagePage>>
  redeem(input: { cardNo: string; requestId: string }): Promise<WalletCallOutcome<RedeemOutcome>>
  claim(input: { requestId: string }): Promise<WalletCallOutcome<ClaimOutcome>>
}

/**
 * 本地余额投影存储：**只用于首屏展示**，读出来的值永远 `authoritative: false`。
 * 端口上只有 `read` / `write` / `clear`，没有「拿它去对账」的入口。
 */
export interface BalanceProjectionStore {
  read(): Promise<WalletBalance | null>
  write(balance: WalletBalance): Promise<void>
  clear(): Promise<void>
}

/** 时钟端口：新鲜度判断在纯函数里做，时间由此注入（便于用例断言，不用 sleep） */
export interface ClockPort {
  nowMs(): number
}
