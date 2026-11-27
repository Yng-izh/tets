/**
 * 账本域（F06）的类型契约。
 *
 * 一句话：**服务端账本是唯一权威，客户端只有投影。**
 * 因此这里没有任何 `setBalance` / `addPoints` 之类的写入口 —— 类型上没有的东西，
 * 实现里就写不出来。余额只能来自 `WalletBalance`（服务端直读的结果），
 * 其余形态一律是 `BalanceProjection` 且带 `authoritative: false`。
 */

/** 服务端账本快照。`serverRevision` 是服务端给的版本号，用来识别「读到的是旧值」 */
export interface WalletBalance {
  readonly points: number
  readonly serverRevision: string
  readonly fetchedAtMs: number
}

export interface UsageRecord {
  readonly id: string
  readonly atMs: number
  /** 正数是入账，负数是消耗 */
  readonly pointsDelta: number
  readonly reason: string
  readonly orderId: string | null
}

export interface UsagePage {
  readonly records: readonly UsageRecord[]
  readonly nextCursor: string | null
}

/**
 * 展示用投影。`authoritative` 只在「这一秒的数值直接来自服务端响应」时为 true；
 * 缓存、含未确认入账、纯占位一律 false —— 界面必须据此区分「这是余额」和「这是猜测」。
 */
export interface BalanceProjection {
  readonly points: number | null
  readonly source: 'server' | 'cache' | 'pending'
  readonly authoritative: boolean
  readonly asOfMs: number | null
  readonly note: string
}

export interface RedeemInput {
  /** 卡密 */
  readonly cardNo: string
  /** 幂等键：同一次兑换重试必须带同一个值，否则服务端会重复入账 */
  readonly requestId: string
}

export interface RedeemOutcome {
  readonly points: number
  /** 服务端 202（处理中）时为 true：**不是失败**，也不能当成已到账 */
  readonly pending: boolean
  readonly balance: WalletBalance | null
  readonly requestId: string
}

export interface ClaimOutcome {
  readonly points: number
  readonly balance: WalletBalance | null
  readonly requestId: string
}

export interface WalletSnapshot {
  readonly projection: BalanceProjection
  readonly usage: UsagePage | null
  readonly lastError: WalletErrorBody | null
}

export type WalletErrorKind =
  | 'unauthorized'
  | 'network'
  | 'timeout'
  | 'server'
  | 'rateLimited'
  | 'badResponse'
  /** 兑换/领取少了幂等键 —— 失败关闭，绝不替调用方编一个 */
  | 'missingIdempotencyKey'
  /** 客户端试图本地改账 —— 这是最要命的错误，必须显式拒绝并留痕 */
  | 'localWriteForbidden'

export interface WalletErrorBody {
  readonly kind: WalletErrorKind
  readonly message: string
  readonly status?: number
}

export type WalletResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: WalletErrorBody }

export class WalletError extends Error {
  readonly kind: WalletErrorKind
  readonly status: number | null

  constructor(body: WalletErrorBody) {
    super(body.message)
    this.name = 'WalletError'
    this.kind = body.kind
    this.status = body.status === undefined ? null : body.status
  }
}

/** 账本新鲜度上限：超过它首屏就该显示「正在同步」而不是把旧值当余额（毫秒） */
export const WALLET_BALANCE_MAX_AGE_MS = 60_000

/** 使用记录一页的条数上限（服务端也夹，这里先夹一次省一次请求） */
export const WALLET_USAGE_PAGE_LIMIT = 50
