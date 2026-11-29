/**
 * 钱包屏的 ViewModel（W14-03 子项 C）：一个 reducer + 一组选择器，纯函数、纯数据。
 *
 * 领域真源不在本文件：自动兑现的决策与结算在 `src/features/wallet/pure/autoRedeem`，
 * 网页回跳对账在 `src/features/purchases/pure/webPayReturn`。本文件只负责：
 *
 *   1. **金额口径**：单位是**元**、一位小数、大额带千分位（`formatYuan`）。金额不进 `Number` 的
 *      自由格式，也不在这里做四舍五入以外的事 —— 币种符号与单位文案由 i18n 决定。
 *   2. **不需要用户点兑现**：`redeem-plan` 事件由界面在「付款回来 / 打开钱包」时自动派发一次，
 *      计划来自 `planAutoRedeem`（不是让用户手点）。成功 → 一条「已到账 ¥X」轻提示；
 *      处理中 → 「处理中，稍后到账」+「去兑换」；失败 → 「去兑换」，**都不自动重试**。
 *   3. **卡密只有遮罩形态**：状态里只存 `cardMasked`（`****3456`），原始卡密在 `loaded` 事件里
 *      当场遮罩后立即丢弃 —— 视图里没有任何字段能拿到原文。
 *   4. **订单列表**：订单号 / 金额 / 状态 / 时间；已兑现的额外给「已到账」。时间**不由本文件格式化**
 *      （纯性：不许取当前时间），由调用方注入 `formatTimestamp`。
 *
 * 纯性：无时钟、无定时器、无随机、不发请求、不读存储 —— 可被 `node:test` 直接加载。
 */
import { planWebPayReturn, type PayReturnPlan } from '../../../../../src/features/purchases/index.js'
import {
  mergeRedeemedOrderIds,
  planAutoRedeem,
  redactCard,
  settleRedeemAttempt,
  type AutoRedeemPlan,
  type AutoRedeemSettlement,
  type PendingOrderLike,
  type RedeemAttemptOutcome,
} from '../../../../../src/features/wallet/index.js'

// ───────────────────────────── 金额 ─────────────────────────────

/** 币种符号（单位文案另由 i18n 的 `wallet.unitYuan` 给） */
export const CURRENCY_SYMBOL = '¥'

/**
 * 金额格式化：**元、一位小数、千分位**。
 *
 *   formatYuan(1234.56) → '1,234.6'
 *   formatYuan(0)       → '0.0'
 *   formatYuan(-12.34)  → '-12.3'
 *
 * 非法输入（NaN / Infinity）回落 '0.0' 而不是把 'NaN' 端到用户脸上。
 */
export const formatYuan = (amountYuan: number): string => {
  if (!Number.isFinite(amountYuan)) {
    return '0.0'
  }
  const rounded = Math.round(amountYuan * 10) / 10
  const negative = rounded < 0
  const fixed = Math.abs(rounded).toFixed(1)
  const dot = fixed.indexOf('.')
  const whole = fixed.slice(0, dot)
  const fraction = fixed.slice(dot + 1)
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${negative ? '-' : ''}${grouped}.${fraction}`
}

/** 带币种符号的金额：`¥1,234.6`（到账提示里用的就是它） */
export const formatYuanWithSymbol = (amountYuan: number): string => `${CURRENCY_SYMBOL}${formatYuan(amountYuan)}`

/**
 * 「读不到」的唯一可显示形态：破折号，**不带**货币符号。
 *
 * `¥0.0` 的含义是「余额确实是零」，`—` 的含义是「没读到」——混用会让用户以为账户被清零。
 */
export const UNKNOWN_AMOUNT_TEXT = '—'

// ───────────────────────────── 卡密 ─────────────────────────────

/**
 * 卡密的**唯一**可显示形态：`****3456`。
 *
 * 这不是「界面上注意别显示原文」，而是数据层就没有原文：`loaded` 事件进来时立刻 `redactCard`，
 * 之后状态里只有 `cardMasked`（`redactCard` 见 `src/features/wallet/pure/autoRedeem.ts`：
 * ≤4 位的卡密连尾号都不给，避免「尾号 + 长度」等于半个卡密）。
 */
export const cardDisplayOf = (cardRaw: string | null | undefined): string | null => redactCard(cardRaw)

// ───────────────────────────── 订单 ─────────────────────────────

/** 订单接口给的最小形状（结构类型：本文件不认识网关的完整视图） */
export type WalletOrderLike = {
  readonly orderId: string
  readonly status: string
  readonly amountYuan: number
  readonly createdAtMs: number | null
}

export type OrderStatusKey =
  | 'wallet.orderStatusPaid'
  | 'wallet.orderStatusFulfilled'
  | 'wallet.orderStatusCreated'
  | 'wallet.orderStatusPaying'
  | 'wallet.orderStatusExpired'
  | 'wallet.orderStatusFailed'
  | 'wallet.orderStatusUnknown'

/** 服务端状态 → 文案 key（认不出的状态不猜「成功」，一律 unknown） */
export const orderStatusKeyOf = (status: string): OrderStatusKey => {
  switch (status) {
    case 'paid':
      return 'wallet.orderStatusPaid'
    case 'fulfilled':
      return 'wallet.orderStatusFulfilled'
    case 'created':
      return 'wallet.orderStatusCreated'
    case 'paying':
      return 'wallet.orderStatusPaying'
    case 'expired':
      return 'wallet.orderStatusExpired'
    case 'failed':
      return 'wallet.orderStatusFailed'
    default:
      return 'wallet.orderStatusUnknown'
  }
}

/**
 * 状态标签的语气（四档，取值与旧版同一组 token —— 见
 * `src/components/consume/AccountConsume.module.css`）：
 *   · `neutral` → `.chip:155`（底 interactive-bg-hover / 字 label-secondary）
 *   · `ok`      → `.chipUsed:165` / `.feedbackOk:232`（green-100 / green-900）
 *   · `warn`    → `.feedbackWarn:237`（amber-100 / amber-900）
 *   · `danger`  → `.feedbackError:242`（interactive-bg-hover-danger / state-error-primary）
 * 这里只给「哪一档」，颜色仍在渲染层从 tokens 取 —— 数据层不认识颜色。
 */
export type OrderStatusTone = 'neutral' | 'ok' | 'warn' | 'danger'

/**
 * 服务端状态 → 标签语气。**认不出的状态一律 neutral**（不猜成功）：只有 `fulfilled`
 * 才是「已到账」那一档绿；`expired` 是黄（过期不等于失败，也不等于成功）；`failed` 才是红。
 */
export const orderStatusToneOf = (statusKey: OrderStatusKey): OrderStatusTone => {
  switch (statusKey) {
    case 'wallet.orderStatusFulfilled':
      return 'ok'
    case 'wallet.orderStatusExpired':
      return 'warn'
    case 'wallet.orderStatusFailed':
      return 'danger'
    case 'wallet.orderStatusPaid':
    case 'wallet.orderStatusCreated':
    case 'wallet.orderStatusPaying':
    case 'wallet.orderStatusUnknown':
    default:
      return 'neutral'
  }
}

export type OrderRowView = {
  readonly orderId: string
  readonly amountText: string
  readonly statusKey: OrderStatusKey
  readonly timeText: string
  /** 已兑现（本地去重集合里有它，或服务端已是 fulfilled）→ 列表上给「已到账」 */
  readonly redeemed: boolean
  readonly badgeKey: 'wallet.orderRedeemed' | null
  /** 状态标签的语气（渲染层据此选 `.chip` / `.chipUsed` / 黄 / 红四档配色） */
  readonly tone: OrderStatusTone
}

export type OrderRowOptions = {
  /** 本地已兑现的订单号（与自动兑现共用同一份去重集合） */
  readonly alreadyRedeemedOrderIds: readonly string[]
  /** 时间格式化**由调用方注入**（本文件不许取当前时间） */
  readonly formatTimestamp: (ms: number | null) => string
}

export const orderRowOf = (order: WalletOrderLike, options: OrderRowOptions): OrderRowView => {
  const redeemed = order.status === 'fulfilled' || options.alreadyRedeemedOrderIds.includes(order.orderId)
  const statusKey = orderStatusKeyOf(order.status)
  return {
    orderId: order.orderId,
    amountText: formatYuanWithSymbol(order.amountYuan),
    statusKey,
    timeText: options.formatTimestamp(order.createdAtMs),
    redeemed,
    badgeKey: redeemed ? 'wallet.orderRedeemed' : null,
    tone: orderStatusToneOf(statusKey),
  }
}

// ───────────────────────────── 兑现三态 ─────────────────────────────

/**
 * 兑现的界面状态。**三态各有出路**（任务书要求的映射在这里，界面只按 kind 渲染）：
 *   credited   —— 已到账 ¥X（轻提示）
 *   processing —— 处理中，稍后到账 + 「去兑换」
 *   go-manual  —— 「去兑换」（不自动重试）
 * 另有三种不打扰用户的态：idle（没有待兑现）/ already-done（已经兑过，不再入账一次）/ crediting（正在跑计划）。
 */
export type RedeemUiState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'crediting'; readonly orderId: string }
  | { readonly kind: 'credited'; readonly orderId: string; readonly amountText: string; readonly noticeKey: 'wallet.noticeCredited' }
  | { readonly kind: 'already-done'; readonly orderId: string; readonly amountText: string }
  | {
      readonly kind: 'processing'
      readonly orderId: string
      readonly noticeKey: 'wallet.noticeProcessing'
      readonly manualKey: 'wallet.goRedeem'
      readonly autoRetry: false
    }
  | {
      readonly kind: 'go-manual'
      readonly orderId: string | null
      readonly noticeKey: 'wallet.noticeRedeemFailed'
      readonly manualKey: 'wallet.goRedeem'
      readonly reason: 'card-missing' | 'order-failed' | 'unknown-status' | 'failed'
      readonly autoRetry: false
    }

export type WalletToast =
  | { readonly kind: 'credited'; readonly textKey: 'wallet.noticeCredited'; readonly amountText: string }
  | { readonly kind: 'processing'; readonly textKey: 'wallet.noticeProcessing' }

/** 计划 → 界面态（`redeem` = 该跑一次；`already-done` / `none` / `go-manual` 都不跑） */
export const redeemUiOfPlan = (plan: AutoRedeemPlan): RedeemUiState => {
  switch (plan.kind) {
    case 'redeem':
      return { kind: 'crediting', orderId: plan.orderId }
    case 'already-done':
      return { kind: 'already-done', orderId: plan.orderId, amountText: formatYuanWithSymbol(plan.amountYuan) }
    case 'go-manual':
      return {
        kind: 'go-manual',
        orderId: plan.orderId,
        noticeKey: 'wallet.noticeRedeemFailed',
        manualKey: 'wallet.goRedeem',
        reason: plan.reason,
        autoRetry: false,
      }
    default:
      return { kind: 'idle' }
  }
}

/** 结算结果 → 界面态 + 轻提示。任何一支都**不带**自动重试 */
export const redeemUiOfSettlement = (
  settlement: AutoRedeemSettlement,
): { readonly redeem: RedeemUiState; readonly toast: WalletToast | null } => {
  if (settlement.kind === 'credited') {
    const amountText = formatYuanWithSymbol(settlement.creditedYuan)
    return {
      redeem: {
        kind: 'credited',
        orderId: settlement.orderId,
        amountText,
        noticeKey: 'wallet.noticeCredited',
      },
      toast: { kind: 'credited', textKey: 'wallet.noticeCredited', amountText },
    }
  }
  if (settlement.reason === 'processing') {
    return {
      redeem: {
        kind: 'processing',
        orderId: settlement.orderId,
        noticeKey: 'wallet.noticeProcessing',
        manualKey: 'wallet.goRedeem',
        autoRetry: false,
      },
      toast: null,
    }
  }
  return {
    redeem: {
      kind: 'go-manual',
      orderId: settlement.orderId,
      noticeKey: 'wallet.noticeRedeemFailed',
      manualKey: 'wallet.goRedeem',
      reason: 'failed',
      autoRetry: false,
    },
    toast: null,
  }
}

// ───────────────────────────── 状态 / 事件 ─────────────────────────────

export type WalletState = {
  /**
   * 余额（元）。`null` = **读不到**（服务端与缓存都没给），跟「余额为 0」不是一回事：
   * 读不到显示 `—`，0 才是 `¥0.0`。
   */
  readonly balanceYuan: number | null
  readonly balanceUpdatedAtMs: number | null
  readonly orders: readonly WalletOrderLike[]
  /** 只有遮罩形态（`****3456`）；原文在 `loaded` 事件里当场丢弃 */
  readonly cardMasked: string | null
  readonly alreadyRedeemedOrderIds: readonly string[]
  readonly redeem: RedeemUiState
  /** 正在跑的那一份兑现计划；结算必须带着它，防止「没有计划却入账」 */
  readonly pendingRedeem: Extract<AutoRedeemPlan, { kind: 'redeem' }> | null
  readonly payReturn: PayReturnPlan | null
  readonly toast: WalletToast | null
}

export type WalletEvent =
  /** 打开钱包 / 拉到数据：余额 + 订单 + 卡密（原文进来即遮罩） */
  | {
      readonly type: 'loaded'
      /** `null` = 余额读不到（不是 0） */
      readonly balanceYuan: number | null
      readonly balanceUpdatedAtMs: number | null
      readonly cardRaw: string | null
      readonly alreadyRedeemedOrderIds: readonly string[]
      readonly orders: readonly WalletOrderLike[]
    }
  /** 网页支付回跳：只产出「查哪个订单」的对账计划（回跳参数不当证据） */
  | { readonly type: 'pay-return'; readonly url: string | null }
  /** 由界面自动派发一次：按订单接口的最新一笔待兑现订单产出兑现计划（用户不用点） */
  | { readonly type: 'redeem-plan'; readonly latestPendingOrder: PendingOrderLike | null }
  /** 兑换调用的结果（账本域转述） */
  | { readonly type: 'redeem-outcome'; readonly outcome: RedeemAttemptOutcome }
  | { readonly type: 'balance-refreshed'; readonly balanceYuan: number; readonly balanceUpdatedAtMs: number }
  | { readonly type: 'dismiss-toast' }

export const createWalletState = (overrides: Partial<WalletState> = {}): WalletState => ({
  // 初始态什么都没读到 → null（渲染 `—`），绝不用 0 冒充一个「余额为零」的结论
  balanceYuan: null,
  balanceUpdatedAtMs: null,
  orders: [],
  cardMasked: null,
  alreadyRedeemedOrderIds: [],
  redeem: { kind: 'idle' },
  pendingRedeem: null,
  payReturn: null,
  toast: null,
  ...overrides,
})

export const reduceWallet = (state: WalletState, event: WalletEvent): WalletState => {
  switch (event.type) {
    case 'loaded': {
      return {
        ...state,
        balanceYuan: event.balanceYuan,
        balanceUpdatedAtMs: event.balanceUpdatedAtMs,
        // 原文到此为止：之后状态里只有遮罩形态
        cardMasked: cardDisplayOf(event.cardRaw),
        alreadyRedeemedOrderIds: event.alreadyRedeemedOrderIds,
        orders: event.orders,
        redeem: { kind: 'idle' },
        pendingRedeem: null,
        toast: null,
      }
    }

    case 'pay-return': {
      const { plan } = planWebPayReturn({
        url: event.url,
        alreadyFulfilledOrderIds: state.alreadyRedeemedOrderIds,
      })
      return { ...state, payReturn: plan }
    }

    case 'redeem-plan': {
      const plan = planAutoRedeem({
        latestPendingOrder: event.latestPendingOrder,
        alreadyRedeemedOrderIds: state.alreadyRedeemedOrderIds,
        cardRedacted: state.cardMasked,
      })
      return {
        ...state,
        redeem: redeemUiOfPlan(plan),
        pendingRedeem: plan.kind === 'redeem' ? plan : null,
        toast: null,
      }
    }

    case 'redeem-outcome': {
      // 没有计划就不结算：凭空入账比「这次没兑成」糟得多
      if (state.pendingRedeem === null) {
        return state
      }
      const settlement = settleRedeemAttempt({
        plan: state.pendingRedeem,
        outcome: event.outcome,
        alreadyRedeemedOrderIds: state.alreadyRedeemedOrderIds,
      })
      const mapped = redeemUiOfSettlement(settlement)
      if (settlement.kind === 'credited') {
        return {
          ...state,
          redeem: mapped.redeem,
          toast: mapped.toast,
          alreadyRedeemedOrderIds: settlement.alreadyRedeemedOrderIds,
          // 余额未知时不拿「0 + 到账额」编一个数：仍保持 null，等下一次 `loaded` 读服务端
          balanceYuan: state.balanceYuan === null ? null : state.balanceYuan + settlement.creditedYuan,
          pendingRedeem: null,
        }
      }
      // 处理中 / 失败：不改余额、不改已兑集合（失败已按领域守卫回滚），也不自动重试
      return { ...state, redeem: mapped.redeem, toast: mapped.toast, pendingRedeem: null }
    }

    case 'balance-refreshed':
      return { ...state, balanceYuan: event.balanceYuan, balanceUpdatedAtMs: event.balanceUpdatedAtMs }

    case 'dismiss-toast':
      return state.toast === null ? state : { ...state, toast: null }

    default:
      return state
  }
}

// ───────────────────────────── 视图 ─────────────────────────────

export type BalanceCardView = {
  /** `¥1,234.6`（元、一位小数、千分位）；余额读不到时是 `—`（不带货币符号） */
  readonly amountText: string
  readonly unitKey: 'wallet.unitYuan'
  readonly rechargeKey: 'wallet.recharge'
  readonly transactionsKey: 'wallet.transactions'
}

export const balanceCardOf = (state: WalletState): BalanceCardView => ({
  // 读不到 ≠ 0：`null` 渲染破折号，只有真的 0 才显示 `¥0.0`
  amountText: state.balanceYuan === null ? UNKNOWN_AMOUNT_TEXT : formatYuanWithSymbol(state.balanceYuan),
  unitKey: 'wallet.unitYuan',
  rechargeKey: 'wallet.recharge',
  transactionsKey: 'wallet.transactions',
})

// ───────────────────────── 套餐 / 邀请（本版无端口 → 只给空态） ─────────────────────────

/**
 * 套餐卡片（旧版 `.plan:265` 的一格：名称 + 副标题 + 一个购买按钮）。
 *
 * **本版没有套餐端口**（`WalletService` 只回余额与订单），所以 `walletPlansOf()` 返回的
 * `rows` 恒为空数组 —— 界面落 `.empty:925` 空态，**不编价格、不编折扣**。
 * 类型先立在这里：等端口接上，只要把 `rows` 填满，渲染层一行都不用改。
 */
export type WalletPlanRowView = {
  readonly id: string
  readonly nameText: string
  /** 副标题（旧版 `.planMeta:291`：12/18 等宽数字） */
  readonly priceText: string
  readonly actionLabel: string
}

export type WalletPlansView = {
  /** 空列表 = 没有套餐（不编数字） */
  readonly rows: readonly WalletPlanRowView[]
  readonly titleKey: 'oursPayTitle'
  /** 空态主文案（旧版 `.emptyMain:934`） */
  readonly emptyKey: 'oursPayEmpty'
  /** 空态下的说明（旧版 `.hint:298`） */
  readonly hintKey: 'oursPayHint'
}

/** 套餐区块：端口未接，恒为空态；文案键全部取自既有 i18n（不新增词条） */
export const walletPlansOf = (): WalletPlansView => ({
  rows: [],
  titleKey: 'oursPayTitle',
  emptyKey: 'oursPayEmpty',
  hintKey: 'oursPayHint',
})

/**
 * 邀请返利区块。旧版该区块的主体是「我的邀请码 + 已邀请人数 + 填码绑定」，
 * 这三样都要服务端口（`invite/*`）才有值；本屏没有那个端口，所以只给空态：
 * 既不给假邀请码，也不给 0/0 这种看起来像真数据的计数。
 */
export type WalletInviteView = {
  readonly titleKey: 'oursInviteTitle'
  /** 空态文案：旧版就是「先领取凭据，再显示你的邀请码」（`oursInviteNeedsClaim`） */
  readonly emptyKey: 'oursInviteNeedsClaim'
  readonly actionKey: 'oursInviteAction'
}

export const walletInviteOf = (): WalletInviteView => ({
  titleKey: 'oursInviteTitle',
  emptyKey: 'oursInviteNeedsClaim',
  actionKey: 'oursInviteAction',
})

export type WalletScreenView = {
  readonly balance: BalanceCardView
  readonly redeem: RedeemUiState
  readonly toast: WalletToast | null
  readonly orders: readonly OrderRowView[]
  /** 卡密只有这一种形态；null = 本地没有可用卡密 */
  readonly cardText: string | null
  readonly emptyKey: 'wallet.empty' | null
  /** 套餐网格（本版无端口 → 恒为空态） */
  readonly plans: WalletPlansView
  /** 邀请返利（本版无端口 → 恒为空态） */
  readonly invite: WalletInviteView
}

export const walletScreenView = (
  state: WalletState,
  formatTimestamp: (ms: number | null) => string,
): WalletScreenView => {
  const options: OrderRowOptions = {
    alreadyRedeemedOrderIds: state.alreadyRedeemedOrderIds,
    formatTimestamp,
  }
  return {
    balance: balanceCardOf(state),
    redeem: state.redeem,
    toast: state.toast,
    orders: state.orders.map((order) => orderRowOf(order, options)),
    cardText: state.cardMasked,
    emptyKey: state.orders.length === 0 ? 'wallet.empty' : null,
    plans: walletPlansOf(),
    invite: walletInviteOf(),
  }
}

/**
 * 回跳之后要不要自动跑兑现。
 *
 * `already-settled` 的步骤里**没有** `autoRedeem`（只回读余额）—— 这就是「刷新页面不会二次扣」
 * 在数据结构上的样子，界面据此决定探不探，而不是自己加一个 if 猜。
 */
export const shouldAutoRedeemAfterPayReturn = (plan: PayReturnPlan | null): boolean => {
  if (plan === null) {
    return false
  }
  // 各分支的 steps 是字面量元组，联合起来元素类型会收成 never —— 这里按字符串集合读
  const steps: readonly string[] = plan.steps
  return steps.includes('autoRedeem')
}

/** 已兑集合的合并口径（与领域同源，界面不自己 push） */
export const rememberRedeemedOrder = (
  alreadyRedeemedOrderIds: readonly string[],
  orderId: string,
): readonly string[] => mergeRedeemedOrderIds(alreadyRedeemedOrderIds, orderId)
