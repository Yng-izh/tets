/**
 * 钱包屏的运行时控制器（W15-03 子项 B）：把 `walletViewModel` 的纯状态机接上
 * 钱包事实加载、付款后自动兑现（`/api/v1/redeem` + 刷余额）与网页支付回跳对账（`planWebPayReturn`）。
 *
 * 设计纪律：
 *   1. **鸭子类型结构接口，不 import `src/shell/**`**：presentation 不反向依赖壳；
 *   2. **活开关由端口驱动**：`isRedeemWired(deps)` 由 `deps.executeAutoRedeem` 是否提供真实函数决定，
 *      消除路由层硬编码的 `REDEEM_WIRED = false`；
 *   3. **打开钱包自动兑现**：`runWalletStartup` 先调 `loadWalletFacts()` → dispatch `loaded`（卡密当场脱敏为 `****3456`）
 *      → 自动生成 `redeem-plan` → 若计划为 `redeem` 且 `executeAutoRedeem` 已接线，立即调用 `executeAutoRedeem`
 *      并 dispatch `redeem-outcome`（已到账弹 `¥X` 轻提示并加余额；处理中/失败给「去兑换」且 `autoRetry: false`；
 *      已兑现 `already-done` 零网络请求）；
 *   4. **网页支付回跳对账（`runWalletPayReturn`）**：先跑 `planWebPayReturn`（第一步必为 `queryOrderStatus`，
 *      绝不采信 URL 里的金额或状态），若订单已付未兑（`paid`）则自动串入兑现，若已兑现（`already-settled` / `settled`）
 *      则只刷余额（幂等，不二次入账）。
 */
import { planWebPayReturn, type PayReturnPlan } from '../../../../../src/features/purchases/index.js'
import {
  planAutoRedeem,
  redactCard,
  redeemRequestIdOf,
  type AutoRedeemPlan,
  type PendingOrderLike,
  type RedeemAttemptOutcome,
  type RedeemInput,
  type RedeemOutcome,
  type WalletResult,
} from '../../../../../src/features/wallet/index.js'
import type { ConsumeCommercialGateway } from '../../../../../src/infrastructure/providers/consumeCommercialGateway.js'
import type { WalletEvent, WalletOrderLike, WalletState } from './walletViewModel.js'

// ───────────────────────────── 端口契约 ─────────────────────────────

export type WalletOrderInput = WalletOrderLike

export type PendingOrderInput = PendingOrderLike

export type RedeemOutcomeInput = RedeemAttemptOutcome

export type WalletFactsSnapshot = {
  /** 余额（元）。`null` = 没读到（服务端与缓存都没给）—— 与「余额为 0」是两件事 */
  readonly balanceYuan: number | null
  readonly balanceUpdatedAtMs: number | null
  readonly cardRaw: string | null
  readonly alreadyRedeemedOrderIds: readonly string[]
  readonly orders: readonly WalletOrderInput[]
  readonly latestPendingOrder: PendingOrderInput | null
}

export type PayReturnServerOutcome = {
  readonly status: 'paid' | 'settled' | 'pending' | 'failed'
  readonly order?: PendingOrderInput
  readonly balanceYuan?: number
  readonly balanceUpdatedAtMs?: number
}

export interface WalletRuntimeDeps {
  /** 加载钱包首屏事实：余额 + 本地待兑卡密 + 已兑订单号集合 + 订单列表 + 最新一笔待兑订单 */
  readonly loadWalletFacts?: () => Promise<WalletFactsSnapshot>
  /**
   * 卡密来源（**自动兑现的唯一合法卡密出处**）。
   *
   * 订单形状（`PendingOrderLike` / `WalletOrderLike` / 订单域 `OrderSnapshot`）里
   * **没有**卡密字段，只有一个订单号；把 `orderId` 当 `cardNo` 送出去就是把单号当卡密。
   * 因此自动兑现必须从本端口取卡密；端口没接 = 卡密未知 = 如实不自动兑现
   * （`RedeemAttemptOutcome` 的 `failed` / `reason: 'card-missing'`）。
   */
  readonly readCardRaw?: () => Promise<string | null> | string | null
  /** 对接 `ConsumeCommercialGateway.redeem` + 刷余额 */
  readonly executeAutoRedeem?: (order: PendingOrderInput) => Promise<RedeemOutcomeInput>
  /** 对接网页支付回跳后的第一步服务端订单查询（`queryOrderStatus`）+ 余额刷新 */
  readonly executePayReturn?: (orderId: string) => Promise<PayReturnServerOutcome>
  /** 时钟注入（测试用确定性时钟，生产缺省 `Date.now`） */
  readonly nowMs?: () => number
}

/** 壳容器的最小鸭子类型结构（无需 import `src/shell/**`） */
export interface WalletContainerLike {
  readonly walletRuntime?: WalletRuntimeDeps | null
  readonly features?: {
    readonly wallet?: {
      readonly service?: {
        // 真实契约来自 `src/features/wallet/types.ts` 的 `BalanceProjection`：
        // `points: number | null` / `authoritative` / `asOfMs: number | null`。
        // 以前这里按 `displayPoints` / `fetchedAtMs` 鸭子类型声明，运行时恒为 undefined
        // → 钱包页余额永远是 0。字段名必须与领域类型一致。
        getBalance?: (options?: { force?: boolean }) => Promise<{
          readonly ok: boolean
          readonly value?: {
            readonly points: number | null
            readonly authoritative?: boolean
            readonly asOfMs: number | null
          }
        }>
        restoreFromCache?: () => Promise<{
          readonly ok: boolean
          readonly value?: {
            readonly points: number | null
            readonly authoritative?: boolean
            readonly asOfMs: number | null
          }
        }>
        /**
         * 手输卡密兑换。真实契约就是领域 `WalletService.redeem`
         * （`src/features/wallet/service.ts`）：`RedeemInput = { cardNo, requestId }`，
         * `cardNo` 是**卡密**、不是订单号；`requestId` 缺了服务层会以
         * `missingIdempotencyKey` 失败关闭。类型直接引用领域类型，不在这里另抄一份。
         */
        redeem?: (input: RedeemInput) => Promise<WalletResult<RedeemOutcome>>
      }
    }
    readonly purchases?: {
      readonly service?: {
        orders?: () => readonly WalletOrderInput[]
        reconcile?: (orderId: string) => Promise<{
          readonly ok: boolean
          readonly value?: { readonly order: WalletOrderInput }
        }>
      }
    }
  }
}

export type WalletDispatch = (event: WalletEvent) => void

export type RunWalletStartupOutcome = {
  readonly loaded: boolean
  readonly plan: AutoRedeemPlan
  readonly redeemed: boolean
  readonly outcome: RedeemOutcomeInput | null
}

export type RunWalletPayReturnOutcome = {
  readonly plan: PayReturnPlan
  readonly queriedOrder: boolean
  readonly redeemed: boolean
  readonly outcome: RedeemOutcomeInput | null
}

// ───────────────────────────── 活开关判定 ─────────────────────────────

export const isRedeemWired = (deps: WalletRuntimeDeps | null | undefined): boolean =>
  typeof deps?.executeAutoRedeem === 'function'

/**
 * 从壳容器提取 `WalletRuntimeDeps`。
 * 容器为 `null` 或未装配对应网关时安全退回空对象（开关保持 `false`，如实显示未接线）。
 */
export const createWalletRuntimeDeps = (
  container: WalletContainerLike | null | undefined,
  overrides: WalletRuntimeDeps = {},
): WalletRuntimeDeps => {
  const fromContainer: WalletRuntimeDeps = container?.walletRuntime ?? {}
  const walletService = container?.features?.wallet?.service
  const purchasesService = container?.features?.purchases?.service

  const getBalanceFn = walletService?.getBalance

  /** 卡密端口：override 优先，其次容器装配的 `walletRuntime.readCardRaw` */
  const readCardRawFn = overrides.readCardRaw ?? fromContainer.readCardRaw
  /** 读卡密并给出「干净的卡密或 null」；端口缺失 / 抛错 / 空串一律 null（不猜、不编） */
  const readCardNo = async (): Promise<string | null> => {
    if (typeof readCardRawFn !== 'function') {
      return null
    }
    try {
      const raw = await readCardRawFn()
      return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
    } catch {
      return null
    }
  }

  const autoLoadWalletFacts: (() => Promise<WalletFactsSnapshot>) | undefined =
    overrides.loadWalletFacts ??
    fromContainer.loadWalletFacts ??
    (typeof getBalanceFn === 'function'
      ? async () => {
          // 「读不到」不是「0」：两处都读不到时保持 null，界面据此显示 `—`
          let balanceYuan: number | null = null
          let balanceUpdatedAtMs: number | null = null
          const live = await getBalanceFn.call(walletService, { force: true })
          if (live.ok && live.value !== undefined && live.value.points !== null) {
            balanceYuan = live.value.points
            balanceUpdatedAtMs = live.value.asOfMs
          } else if (typeof walletService?.restoreFromCache === 'function') {
            const cached = await walletService.restoreFromCache()
            if (cached.ok && cached.value !== undefined && cached.value.points !== null) {
              balanceYuan = cached.value.points
              balanceUpdatedAtMs = cached.value.asOfMs
            }
          }
          const orders = typeof purchasesService?.orders === 'function' ? purchasesService.orders() : []
          const latestPending =
            orders.find((o) => o.status === 'paid') ?? null
          // 卡密与自动兑现同源（`readCardRaw`）：没有就如实 null，`planAutoRedeem` 因此给
          // `go-manual/card-missing`，而不是拿订单号硬凑一个「卡密」
          const cardRaw = await readCardNo()
          return {
            balanceYuan,
            balanceUpdatedAtMs,
            cardRaw,
            alreadyRedeemedOrderIds: [],
            orders,
            latestPendingOrder:
              latestPending === null
                ? null
                : {
                    orderId: latestPending.orderId,
                    status: latestPending.status,
                    amountYuan: latestPending.amountYuan,
                  },
          }
        }
      : undefined)

  const redeemServiceFn = walletService?.redeem
  const autoExecuteAutoRedeem: ((order: PendingOrderInput) => Promise<RedeemOutcomeInput>) | undefined =
    overrides.executeAutoRedeem ??
    fromContainer.executeAutoRedeem ??
    (typeof redeemServiceFn === 'function'
      ? async (order) => {
          // 订单形状里**没有**卡密字段（`PendingOrderLike` 只有 orderId / status / amountYuan）。
          // 这里曾经写 `cardNo: order.orderId.trim()` —— 把订单号当卡密送到 `/api/v1/redeem`，
          // 服务端必然拒收，且日志里还会出现「卡密 = 单号」这种假证据。
          // 现在：卡密只来自 `readCardRaw`；拿不到就如实回「无法自动兑现」，由用户走「去兑换」。
          const cardNo = await readCardNo()
          if (cardNo === null) {
            return { kind: 'failed', reason: 'card-missing' }
          }
          const requestId = redeemRequestIdOf(order.orderId.trim())
          // 只走领域服务（`RedeemInput` 幂等键校验、错误分类都在那边）。
          // 原先这里还有一条 `ports.features.wallet.gateway.redeem` 的鸭子分支：生产装配里
          // 从没有这个字段（零生产来源），已删除，免得读代码的人以为有第二条兑换通道。
          const res = await redeemServiceFn.call(walletService, { cardNo, requestId })
          if (!res.ok) {
            return { kind: 'failed', reason: res.error.kind }
          }
          if (res.value.pending) {
            return { kind: 'processing' }
          }
          await walletService?.getBalance?.({ force: true })
          return { kind: 'credited', points: res.value.points || Math.round(order.amountYuan * 100) }
        }
      : undefined)

  const reconcileFn = purchasesService?.reconcile
  const autoExecutePayReturn: ((orderId: string) => Promise<PayReturnServerOutcome>) | undefined =
    overrides.executePayReturn ??
    fromContainer.executePayReturn ??
    (typeof reconcileFn === 'function'
      ? async (orderId) => {
          const rec = await reconcileFn.call(purchasesService, orderId)
          if (!rec.ok || rec.value === undefined) {
            return { status: 'failed' }
          }
          const order = rec.value.order
          const status =
            order.status === 'fulfilled'
              ? 'settled'
              : order.status === 'paid'
                ? 'paid'
                : order.status === 'failed' || order.status === 'cancelled' || order.status === 'refunded'
                  ? 'failed'
                  : 'pending'
          return {
            status,
            order: {
              orderId: order.orderId,
              status: order.status,
              amountYuan: order.amountYuan,
            },
          }
        }
      : undefined)

  return {
    ...fromContainer,
    ...overrides,
    ...(autoLoadWalletFacts === undefined ? {} : { loadWalletFacts: autoLoadWalletFacts }),
    ...(autoExecuteAutoRedeem === undefined ? {} : { executeAutoRedeem: autoExecuteAutoRedeem }),
    ...(autoExecutePayReturn === undefined ? {} : { executePayReturn: autoExecutePayReturn }),
  }
}

/**
 * 将 `ConsumeCommercialGateway.redeem` 装配成 `executeAutoRedeem` 端口：
 * 使用按订单号确定的幂等键 `redeem:<orderId>` 调 `/api/v1/redeem`，
 * 200 → `credited`，202（历史未查到）→ `processing`，其余错误 → `failed`。
 */
export const createGatewayAutoRedeem = (input: {
  readonly gateway: Pick<ConsumeCommercialGateway, 'redeem'>
  readonly readCardRaw: () => Promise<string | null> | string | null
  readonly refreshBalance?: () => Promise<void> | void
}): ((order: PendingOrderInput) => Promise<RedeemOutcomeInput>) => {
  return async (order: PendingOrderInput): Promise<RedeemOutcomeInput> => {
    const cardNo = await input.readCardRaw()
    if (typeof cardNo !== 'string' || cardNo.trim() === '') {
      return { kind: 'failed', reason: 'card-missing' }
    }
    const requestId = redeemRequestIdOf(order.orderId.trim())
    const res = await input.gateway.redeem({
      cardNo: cardNo.trim(),
      requestId,
      orderId: order.orderId.trim(),
    })
    if (!res.ok) {
      return { kind: 'failed', reason: res.error.kind }
    }
    if (res.value.pending) {
      return { kind: 'processing' }
    }
    await input.refreshBalance?.()
    return { kind: 'credited', points: res.value.points ?? Math.round(order.amountYuan * 100) }
  }
}

// ───────────────────────────── 控制器函数 ─────────────────────────────

const EMPTY_FACTS: WalletFactsSnapshot = {
  // 空事实 = 什么都没读到：余额是 null（显示 `—`），不是 0（显示 `¥0.0`）
  balanceYuan: null,
  balanceUpdatedAtMs: null,
  cardRaw: null,
  alreadyRedeemedOrderIds: [],
  orders: [],
  latestPendingOrder: null,
}

const safeExecuteAutoRedeem = async (
  executeAutoRedeem: NonNullable<WalletRuntimeDeps['executeAutoRedeem']>,
  order: PendingOrderInput,
): Promise<RedeemOutcomeInput> => {
  try {
    return await executeAutoRedeem(order)
  } catch (error: unknown) {
    const reason = error instanceof Error && error.message.trim() !== '' ? error.message.trim() : 'redeem-failed'
    return { kind: 'failed', reason }
  }
}

/**
 * 打开钱包时的启动加载与自动兑现控制器。
 *
 * 流程：
 *   1. 调用 `deps.loadWalletFacts()`（缺省回退空事实，绝不伪造余额）；
 *   2. dispatch `loaded`（`walletViewModel` 在事件入口把 `cardRaw` 脱敏成 `****3456` 并丢弃原文）；
 *   3. 自动派发 `redeem-plan`；
 *   4. 若 `planAutoRedeem` 判定为 `redeem` 且 `deps.executeAutoRedeem` 已提供：
 *      立即执行一次 `executeAutoRedeem(latestPendingOrder)` 并 dispatch `redeem-outcome`。
 *      若同一订单已在 `alreadyRedeemedOrderIds` 中，`planAutoRedeem` 返回 `already-done`，零网络请求。
 */
export const runWalletStartup = async (
  dispatch: WalletDispatch,
  deps: WalletRuntimeDeps = {},
): Promise<RunWalletStartupOutcome> => {
  let facts: WalletFactsSnapshot = EMPTY_FACTS
  let loaded = false

  if (typeof deps.loadWalletFacts === 'function') {
    try {
      facts = await deps.loadWalletFacts()
      loaded = true
    } catch {
      facts = EMPTY_FACTS
    }
  }

  dispatch({
    type: 'loaded',
    balanceYuan: facts.balanceYuan,
    balanceUpdatedAtMs: facts.balanceUpdatedAtMs,
    cardRaw: facts.cardRaw,
    alreadyRedeemedOrderIds: facts.alreadyRedeemedOrderIds,
    orders: facts.orders,
  })

  const cardMasked = redactCard(facts.cardRaw)
  const plan = planAutoRedeem({
    latestPendingOrder: facts.latestPendingOrder,
    alreadyRedeemedOrderIds: facts.alreadyRedeemedOrderIds,
    cardRedacted: cardMasked,
  })

  dispatch({
    type: 'redeem-plan',
    latestPendingOrder: facts.latestPendingOrder,
  })

  const execRedeem = deps.executeAutoRedeem
  if (plan.kind !== 'redeem' || !isRedeemWired(deps) || typeof execRedeem !== 'function' || facts.latestPendingOrder === null) {
    return {
      loaded,
      plan,
      redeemed: false,
      outcome: null,
    }
  }

  const outcome = await safeExecuteAutoRedeem(execRedeem, facts.latestPendingOrder)
  dispatch({
    type: 'redeem-outcome',
    outcome,
  })

  return {
    loaded,
    plan,
    redeemed: outcome.kind === 'credited',
    outcome,
  }
}

/**
 * 网页支付回跳对账控制器（`runWalletPayReturn`）。
 *
 * 流程：
 *   1. 先跑 `planWebPayReturn` 并 dispatch `{ type: 'pay-return', url: query }`：
 *      - `manual`（缺订单号）：不猜订单，零网络返回；
 *      - `already-settled`（本地已兑现过该订单）：只回读余额（不调 `executeAutoRedeem`，杜绝二次入账）；
 *      - `query-order`：第一步必为 `queryOrderStatus`（调 `deps.executePayReturn(orderId)`，绝不采信 URL 中的 `amount`）；
 *   2. 根据服务端查询结果：
 *      - 若服务端返回 `settled`（已兑现）：只刷余额（幂等，不二次入账）；
 *      - 若服务端返回 `paid`（已付未兑）：用服务端返回的权威订单（不含 URL 金额）派发 `redeem-plan`，
 *        并在 `plan.kind === 'redeem'` 时串入 `deps.executeAutoRedeem(order)` → dispatch `redeem-outcome`；
 *      - 若服务端返回 `pending` / `failed`：派发对应状态的 `redeem-plan`（不触发自动兑现）。
 */
export const runWalletPayReturn = async (
  state: WalletState,
  dispatch: WalletDispatch,
  deps: WalletRuntimeDeps = {},
  query: string | null,
): Promise<RunWalletPayReturnOutcome> => {
  const now = deps.nowMs ?? (() => Date.now())
  const { plan } = planWebPayReturn({
    url: query,
    alreadyFulfilledOrderIds: state.alreadyRedeemedOrderIds,
  })

  dispatch({ type: 'pay-return', url: query })

  if (plan.kind === 'manual') {
    return {
      plan,
      queriedOrder: false,
      redeemed: false,
      outcome: null,
    }
  }

  if (plan.kind === 'already-settled') {
    // 已兑现过的订单：只允许回读余额，绝不二次触发自动兑现
    if (typeof deps.executePayReturn === 'function') {
      try {
        const remote = await deps.executePayReturn(plan.orderId)
        if (typeof remote.balanceYuan === 'number' && Number.isFinite(remote.balanceYuan)) {
          dispatch({
            type: 'balance-refreshed',
            balanceYuan: remote.balanceYuan,
            balanceUpdatedAtMs: remote.balanceUpdatedAtMs ?? now(),
          })
        }
      } catch {
        // 余额刷新失败不破坏幂等状态
      }
    }
    return {
      plan,
      queriedOrder: false,
      redeemed: false,
      outcome: null,
    }
  }

  // plan.kind === 'query-order'：第一步必为 queryOrderStatus（向服务端查订单，不信 URL 参数里的金额）
  if (typeof deps.executePayReturn !== 'function') {
    return {
      plan,
      queriedOrder: false,
      redeemed: false,
      outcome: null,
    }
  }

  let remote: PayReturnServerOutcome
  try {
    remote = await deps.executePayReturn(plan.orderId)
  } catch {
    return {
      plan,
      queriedOrder: true,
      redeemed: false,
      outcome: null,
    }
  }

  if (remote.status === 'settled') {
    // 服务端已兑现：只刷余额，不走 autoRedeem
    if (typeof remote.balanceYuan === 'number' && Number.isFinite(remote.balanceYuan)) {
      dispatch({
        type: 'balance-refreshed',
        balanceYuan: remote.balanceYuan,
        balanceUpdatedAtMs: remote.balanceUpdatedAtMs ?? now(),
      })
    }
    dispatch({
      type: 'redeem-plan',
      latestPendingOrder: {
        orderId: remote.order?.orderId ?? plan.orderId,
        status: 'fulfilled',
        amountYuan: remote.order?.amountYuan ?? 0,
      },
    })
    return {
      plan,
      queriedOrder: true,
      redeemed: false,
      outcome: null,
    }
  }

  if (remote.status === 'paid') {
    const serverOrder: PendingOrderInput = remote.order ?? {
      orderId: plan.orderId,
      status: 'paid',
      amountYuan: 0,
    }
    const normalizedOrder: PendingOrderInput = {
      orderId: serverOrder.orderId,
      status: 'paid',
      amountYuan: serverOrder.amountYuan,
    }

    const redeemPlan = planAutoRedeem({
      latestPendingOrder: normalizedOrder,
      alreadyRedeemedOrderIds: state.alreadyRedeemedOrderIds,
      cardRedacted: state.cardMasked,
    })

    dispatch({
      type: 'redeem-plan',
      latestPendingOrder: normalizedOrder,
    })

    const execRedeem = deps.executeAutoRedeem
    if (redeemPlan.kind === 'redeem' && isRedeemWired(deps) && typeof execRedeem === 'function') {
      const outcome = await safeExecuteAutoRedeem(execRedeem, normalizedOrder)
      dispatch({
        type: 'redeem-outcome',
        outcome,
      })
      return {
        plan,
        queriedOrder: true,
        redeemed: outcome.kind === 'credited',
        outcome,
      }
    }

    return {
      plan,
      queriedOrder: true,
      redeemed: false,
      outcome: null,
    }
  }

  // pending 或 failed
  const mappedStatus = remote.status === 'pending' ? 'paying' : 'failed'
  const fallbackOrder: PendingOrderInput = remote.order
    ? { ...remote.order, status: mappedStatus }
    : { orderId: plan.orderId, status: mappedStatus, amountYuan: 0 }

  dispatch({
    type: 'redeem-plan',
    latestPendingOrder: fallbackOrder,
  })

  return {
    plan,
    queriedOrder: true,
    redeemed: false,
    outcome: null,
  }
}
