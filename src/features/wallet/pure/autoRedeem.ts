/**
 * 「付款后自动兑现」（W13-03）：把「付完钱还要用户自己点一次兑换」这件事拿掉。
 *
 * 数据源是**订单接口的最新一笔待兑现订单**，不是「已兑流水」——真卡还没兑换时，
 * 已兑流水里当然查不到它，靠流水判定就会表现为「付款回来 0 次兑换、余额不动」。
 * 所以入参是 `latestPendingOrder`（订单域查出来的那一笔），不是流水。
 *
 * 四条硬约束（每条都对着一个真实失效模式）：
 *
 * 1. **幂等靠订单号**：`alreadyRedeemedOrderIds` 里已经有了就 `already-done`，不再扣一次。
 *    金额也随之为 0，界面因此不会出现「第二次到账提示」。
 * 2. **不落卡密原文**：本文件只接受并输出 `cardRedacted`（`redactCard` 的结果）。
 *    即便调用方把原文塞进来，`planAutoRedeem` 也会就地再遮一次 —— 领域结果里绝不出现原文。
 * 3. **处理中 / 失败都不自动重试**：给 `go-manual`（「去兑换」），由用户决定。
 *    失败还额外带 `rolledBack: true`（按原有守卫回滚），且**不改**已兑集合。
 * 4. **到账提示是领域结果，不是 UI 调用**：`settlement.notice` 只说「应提示已到账 ¥X」，
 *    真正的 toast 由界面层给。
 *
 * 纯文件：不读时钟、不发请求、不写存储、不产生随机数（幂等键由订单号确定）。
 */

/** 兑现在本地看到的四种处置 */
export type AutoRedeemKind = 'redeem' | 'already-done' | 'none' | 'go-manual'

/** 订单接口给的最小形状（结构类型：不 import 订单域，避免 wallet ↔ purchases 互相依赖） */
export type PendingOrderLike = {
  readonly orderId: string
  /** 服务端状态字符串（`paid` / `fulfilled` / `paying` / `created` / `expired` / `failed`） */
  readonly status: string
  readonly amountYuan: number
}

export type AutoRedeemInput = {
  /** 订单接口查到的**最新一笔待兑现订单**；null = 没有待兑现的 */
  readonly latestPendingOrder: PendingOrderLike | null
  /** 本地已经兑现成功的订单号（按订单号去重） */
  readonly alreadyRedeemedOrderIds: readonly string[]
  /** 卡密（遮盖后）。null = 本地没有可用卡密 */
  readonly cardRedacted: string | null
}

export type AutoRedeemPlan =
  | {
      readonly kind: 'redeem'
      readonly orderId: string
      readonly amountYuan: number
      /** 遮盖后的卡密：领域结果里只有这一种形态 */
      readonly cardRedacted: string
      /** 幂等键：由订单号确定，重试同一次兑现必须带同一个值 */
      readonly requestId: string
      readonly reason: string
    }
  | {
      readonly kind: 'already-done'
      readonly orderId: string
      readonly amountYuan: number
      /** 本次**不应**再入账的金额：恒 0，用来挡住「第二次到账提示」 */
      readonly creditedYuan: 0
      readonly reason: string
    }
  | {
      readonly kind: 'none'
      readonly reason: string
      readonly orderId: null
      readonly reconciled: false
    }
  | {
      readonly kind: 'go-manual'
      readonly orderId: string | null
      readonly reason: 'card-missing' | 'order-failed' | 'unknown-status'
      /** 只给「去兑换」入口，不自动重试 */
      readonly autoRetry: false
    }

/** 卡密遮盖标记（4 个星号，与 `redactCard` 联动） */
export const CARD_MASK = '****'

/** 已兑订单号集合的保留上限：只在本地做去重，不需要无限长（避免草稿无界增长） */
export const MAX_TRACKED_REDEEMED_ORDERS = 200

/** 幂等键：同一订单重试必须复用同一个值，否则服务端会重复入账 */
export const redeemRequestIdOf = (orderId: string): string => `redeem:${orderId}`

const isMaskedCard = (value: string): boolean => value.includes('*') || value.includes('•')

/**
 * 卡密遮盖：只留后 4 位，前面全星号。
 * 太短（≤4 位）连尾号都不给 —— 尾号 + 长度就是半个卡密。
 */
export const redactCard = (cardNo: string | null | undefined): string | null => {
  if (typeof cardNo !== 'string') {
    return null
  }
  const trimmed = cardNo.trim()
  if (trimmed === '') {
    return null
  }
  if (isMaskedCard(trimmed)) {
    return trimmed
  }
  const compact = trimmed.replace(/[\s-]/g, '')
  if (compact.length <= 4) {
    return CARD_MASK
  }
  return `${CARD_MASK}${compact.slice(-4)}`
}

/** 把订单号记进已兑集合（去重 + 截断）。已经在了就原样返回，不产生新数组内容 */
export const mergeRedeemedOrderIds = (
  alreadyRedeemedOrderIds: readonly string[],
  orderId: string
): readonly string[] => {
  if (orderId === '' || alreadyRedeemedOrderIds.includes(orderId)) {
    return alreadyRedeemedOrderIds
  }
  const next = [orderId, ...alreadyRedeemedOrderIds]
  return next.length > MAX_TRACKED_REDEEMED_ORDERS ? next.slice(0, MAX_TRACKED_REDEEMED_ORDERS) : next
}

const NONE_PLAN: AutoRedeemPlan = {
  kind: 'none',
  reason: '没有待兑现订单',
  orderId: null,
  reconciled: false,
}

/**
 * 决定这一次要不要自动兑现。
 *
 * 状态表（服务端状态 → 处置）：
 *   paid + 卡密可用 + 未兑 → redeem
 *   paid + 已兑        → already-done
 *   paid + 没有卡密    → go-manual（card-missing：让用户去填 / 去兑换，不自动重试）
 *   fulfilled          → already-done（服务端已经算兑现了，本地不再扣）
 *   created / paying / expired → none（还没到「该兑现」的时刻，等回调，不是失败）
 *   failed / 认不出的状态 → go-manual（order-failed / unknown-status）
 *
 * 「created / paying → none」这条单列出来很重要：付款流程里订单会短暂停在 paying，
 * 此时自动兑现会拿到一张「还没付完」的订单，兑现必然失败并把状态搅乱。
 */
export const planAutoRedeem = (input: AutoRedeemInput): AutoRedeemPlan => {
  const order = input.latestPendingOrder
  if (order === null || order.orderId.trim() === '') {
    return NONE_PLAN
  }

  const orderId = order.orderId.trim()
  const card = redactCard(input.cardRedacted)

  if (input.alreadyRedeemedOrderIds.includes(orderId)) {
    return {
      kind: 'already-done',
      orderId,
      amountYuan: order.amountYuan,
      creditedYuan: 0,
      reason: '该订单已兑现过（本地按订单号去重），不再重复入账',
    }
  }

  switch (order.status) {
    case 'paid':
      if (card === null) {
        return { kind: 'go-manual', orderId, reason: 'card-missing', autoRetry: false }
      }
      return {
        kind: 'redeem',
        orderId,
        amountYuan: order.amountYuan,
        cardRedacted: card,
        requestId: redeemRequestIdOf(orderId),
        reason: '付款已完成，自动兑现这一次',
      }
    case 'fulfilled':
      return {
        kind: 'already-done',
        orderId,
        amountYuan: order.amountYuan,
        creditedYuan: 0,
        reason: '服务端订单已是 fulfilled，本地不重复入账',
      }
    case 'created':
    case 'paying':
      return { kind: 'none', reason: '订单还没到待兑现状态（等支付回调）', orderId: null, reconciled: false }
    case 'expired':
      return { kind: 'none', reason: '订单已过期，没有可兑现的金额', orderId: null, reconciled: false }
    case 'failed':
      return { kind: 'go-manual', orderId, reason: 'order-failed', autoRetry: false }
    default:
      return { kind: 'go-manual', orderId, reason: 'unknown-status', autoRetry: false }
  }
}

/** 兑换调用的结果（由账本域转述；`timeout` 不属于这里 —— 超时是「结果未知」，由上层先查再决定） */
export type RedeemAttemptOutcome =
  | { readonly kind: 'credited'; readonly points: number }
  | { readonly kind: 'processing' }
  | { readonly kind: 'failed'; readonly reason: string }

export type AutoRedeemSettlement =
  | {
      readonly kind: 'credited'
      readonly orderId: string
      readonly creditedPoints: number
      readonly creditedYuan: number
      /** 已经记进本地去重集合的订单号（调用方直接存这份，不要再自己 push） */
      readonly alreadyRedeemedOrderIds: readonly string[]
      /** 领域结果：UI 层据此给「已到账 ¥X」的 toast */
      readonly notice: { readonly kind: 'toast-credited'; readonly amountYuan: number; readonly currency: 'CNY' }
      readonly autoRetry: false
    }
  | {
      readonly kind: 'go-manual'
      readonly orderId: string
      readonly reason: 'processing' | 'failed'
      /** 失败按原有守卫回滚：不改余额、不改已兑集合 */
      readonly rolledBack: boolean
      readonly detail: string
      readonly alreadyRedeemedOrderIds: readonly string[]
      readonly autoRetry: false
    }

/**
 * 兑换调用的收尾。三条分支都把「不重复扣」写在数据结构里：
 *   - 成功：把订单号并进去重集合，并给出到账提示（金额来自订单，不来自服务端点数回填）；
 *   - 处理中（202）：不改集合、不给到账提示，返回 `go-manual` 让用户去「去兑换」看结果；
 *   - 失败：`rolledBack: true`，集合不动 —— 用户想再来一次必须自己点。
 *
 * 任何一种都不带 `autoRetry` 的 true：自动重试在 202/失败这两种现场会造成重复扣。
 */
export const settleRedeemAttempt = (input: {
  readonly plan: Extract<AutoRedeemPlan, { kind: 'redeem' }>
  readonly outcome: RedeemAttemptOutcome
  readonly alreadyRedeemedOrderIds: readonly string[]
}): AutoRedeemSettlement => {
  const { plan, outcome } = input
  if (outcome.kind === 'credited') {
    return {
      kind: 'credited',
      orderId: plan.orderId,
      creditedPoints: outcome.points,
      creditedYuan: plan.amountYuan,
      alreadyRedeemedOrderIds: mergeRedeemedOrderIds(input.alreadyRedeemedOrderIds, plan.orderId),
      notice: { kind: 'toast-credited', amountYuan: plan.amountYuan, currency: 'CNY' },
      autoRetry: false,
    }
  }
  if (outcome.kind === 'processing') {
    return {
      kind: 'go-manual',
      orderId: plan.orderId,
      reason: 'processing',
      rolledBack: false,
      detail: '服务端还在处理这笔兑换（202），只给「去兑换」入口，不自动重试',
      alreadyRedeemedOrderIds: input.alreadyRedeemedOrderIds,
      autoRetry: false,
    }
  }
  return {
    kind: 'go-manual',
    orderId: plan.orderId,
    reason: 'failed',
    rolledBack: true,
    detail: `兑换失败，已按原有守卫回滚：${outcome.reason}`,
    alreadyRedeemedOrderIds: input.alreadyRedeemedOrderIds,
    autoRetry: false,
  }
}
