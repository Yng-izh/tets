/**
 * 账本服务（F06）：getBalance / redeem / getUsage / claim。
 *
 * 这个文件只需要守住一句话：**服务端账本唯一权威，客户端只做投影。**
 * 落到代码上是四条禁令，每条都在实现里可见：
 *
 * 1. 没有任何写账通道：网关端口上没有 `setBalance`，服务上也没有「本地加积分」的方法。
 *    `applyLocalBalance()` 存在只是为了**显式拒绝并留痕**（抛 `localWriteForbidden`），
 *    不是一条可用的路径。
 * 2. 数值方向只有一条：`服务端响应 → serverBalance → 展示投影 →（可选）落缓存`。
 *    缓存**从不**回写 serverBalance，回写只有 `fetchBalance` 一个来源。
 * 3. 超时 ≠ 失败：`redeem` / `claim` 超时返回 `timeout` 并明确要求先查账本，
 *    不在这里自动重试（重试要带同一个 `requestId`，由调用方决定）。
 * 4. 缺幂等键直接失败关闭：绝不替调用方编一个随机 / 时间戳 id。
 */
import type { BalanceProjectionStore, ClockPort, WalletGateway } from './ports.js'
import type {
  BalanceProjection,
  ClaimOutcome,
  RedeemInput,
  RedeemOutcome,
  UsagePage,
  WalletBalance,
  WalletErrorBody,
  WalletResult,
  WalletSnapshot,
} from './types.js'
import { WALLET_BALANCE_MAX_AGE_MS, WALLET_USAGE_PAGE_LIMIT, WalletError } from './types.js'
import { decideBalanceFetch } from './pure/cachePolicy.js'
import {
  emptyProjection,
  projectFromCache,
  projectFromServer,
  projectPendingCredit,
  selectIsDisplayStale,
} from './pure/selectors.js'

export interface WalletDeps {
  readonly gateway: WalletGateway
  readonly store: BalanceProjectionStore
  readonly clock: ClockPort
}

export interface WalletService {
  getSnapshot(): WalletSnapshot
  subscribe(listener: () => void): () => void
  /** 服务端直读（带手写缓存策略）；`force` 跳过命中判断 */
  getBalance(options?: { force?: boolean }): Promise<WalletResult<BalanceProjection>>
  /** 读本地缓存做首屏投影：**只投影，不写账本，不改 authoritative** */
  restoreFromCache(): Promise<WalletResult<BalanceProjection>>
  getUsage(params?: { limit?: number; cursor?: string | null }): Promise<WalletResult<UsagePage>>
  redeem(input: RedeemInput): Promise<WalletResult<RedeemOutcome>>
  claim(input: { requestId: string }): Promise<WalletResult<ClaimOutcome>>
  /** 标记「有一笔未确认入账」：只影响展示投影，不碰账本 */
  markCreditPending(points: number): void
  /** 只会抛 `localWriteForbidden`；留着是为了让误用者立刻炸，而不是静默改坏展示值 */
  applyLocalBalance(points: number): never
  /** 最近若干次缓存决策（诊断用，字符串形式即可） */
  decisions(): readonly string[]
}

const clampLimit = (limit: number | undefined): number => {
  if (limit === undefined) {
    return WALLET_USAGE_PAGE_LIMIT
  }
  if (!Number.isFinite(limit)) {
    return WALLET_USAGE_PAGE_LIMIT
  }
  const floored = Math.floor(limit)
  if (floored < 1) {
    return 1
  }
  return floored > WALLET_USAGE_PAGE_LIMIT ? WALLET_USAGE_PAGE_LIMIT : floored
}

export const createWalletService = (deps: WalletDeps): WalletService => {
  const { gateway, store, clock } = deps
  let snapshot: WalletSnapshot = { projection: emptyProjection(), usage: null, lastError: null }
  /** 唯一权威值：只能由 gateway.fetchBalance / redeem / claim 的服务端响应写入 */
  let serverBalance: WalletBalance | null = null
  let pendingPoints = 0
  let inFlight = false
  const decisionLog: string[] = []
  const listeners = new Set<() => void>()

  const emit = (next: WalletSnapshot): void => {
    snapshot = next
    for (const listener of listeners) {
      listener()
    }
  }

  const failWith = <T>(error: WalletErrorBody): WalletResult<T> => {
    emit({ projection: snapshot.projection, usage: snapshot.usage, lastError: error })
    return { ok: false, error }
  }

  /** 服务端值落位：这是**唯一**会同时改 serverBalance / 缓存 / 投影的路径 */
  const adoptServerBalance = async (balance: WalletBalance): Promise<BalanceProjection> => {
    serverBalance = balance
    pendingPoints = 0
    const projection = projectFromServer(balance)
    // 方向：服务端 → 缓存。反方向的「缓存 → 服务端」在这套代码里不存在
    await store.write(balance)
    emit({ projection, usage: snapshot.usage, lastError: null })
    return projection
  }

  const getBalance = async (options: { force?: boolean } = {}): Promise<WalletResult<BalanceProjection>> => {
    const force = options.force === true
    const nowMs = clock.nowMs()
    const ageMs = serverBalance === null ? null : Math.max(0, nowMs - serverBalance.fetchedAtMs)
    const decision = decideBalanceFetch({
      hasServerBalance: serverBalance !== null,
      inFlight,
      ageMs,
      maxAgeMs: WALLET_BALANCE_MAX_AGE_MS,
      authoritativeWritePending: pendingPoints > 0,
    })
    decisionLog.push(`${decision.kind}:${decision.reason}`)
    if (inFlight) {
      // join：复用进行中的请求，直接把当前投影给出去（不重复打服务端）
      return { ok: true, value: snapshot.projection }
    }
    if (!force && decision.kind === 'hit' && snapshot.projection.authoritative) {
      return { ok: true, value: snapshot.projection }
    }
    inFlight = true
    try {
      const outcome = await gateway.fetchBalance()
      if (outcome.kind === 'timeout') {
        return failWith({ kind: 'timeout', message: '读取余额超时：展示值保持不变，不猜测余额' })
      }
      if (outcome.kind === 'failed') {
        return failWith(outcome.error)
      }
      const projection = await adoptServerBalance(outcome.value)
      return { ok: true, value: projection }
    } finally {
      inFlight = false
    }
  }

  const restoreFromCache = async (): Promise<WalletResult<BalanceProjection>> => {
    const cached = await store.read()
    // 已经有服务端权威值时不降级：缓存只是首屏占位，不能把权威值覆盖成猜测值
    if (snapshot.projection.authoritative) {
      return { ok: true, value: snapshot.projection }
    }
    const projection = projectFromCache(cached)
    emit({ projection, usage: snapshot.usage, lastError: null })
    return { ok: true, value: projection }
  }

  const getUsage = async (params: { limit?: number; cursor?: string | null } = {}): Promise<WalletResult<UsagePage>> => {
    const outcome = await gateway.fetchUsage({ limit: clampLimit(params.limit), cursor: params.cursor === undefined ? null : params.cursor })
    if (outcome.kind === 'timeout') {
      return failWith({ kind: 'timeout', message: '读取使用记录超时' })
    }
    if (outcome.kind === 'failed') {
      return failWith(outcome.error)
    }
    emit({ projection: snapshot.projection, usage: outcome.value, lastError: null })
    return { ok: true, value: outcome.value }
  }

  const redeem = async (input: RedeemInput): Promise<WalletResult<RedeemOutcome>> => {
    if (input.requestId.trim() === '') {
      return failWith({
        kind: 'missingIdempotencyKey',
        message: '兑换必须带幂等键 requestId：缺了就无法区分「重试」与「第二次兑换」，会重复入账',
      })
    }
    const outcome = await gateway.redeem({ cardNo: input.cardNo, requestId: input.requestId })
    if (outcome.kind === 'timeout') {
      return failWith({
        kind: 'timeout',
        message: '兑换结果未知（可能已入账）：先用同一个 requestId 查账本，不要直接重试',
      })
    }
    if (outcome.kind === 'failed') {
      return failWith(outcome.error)
    }
    const value = outcome.value
    if (value.balance === null) {
      // 服务端没回余额 —— 客户端**不许自己加**，只能标记待确认，等账本刷新
      const pendingDelta = value.pending ? value.points : 0
      pendingPoints += pendingDelta
      emit({
        projection: projectPendingCredit(snapshot.projection, pendingDelta),
        usage: snapshot.usage,
        lastError: null,
      })
    } else {
      await adoptServerBalance(value.balance)
    }
    return { ok: true, value }
  }

  const claim = async (input: { requestId: string }): Promise<WalletResult<ClaimOutcome>> => {
    if (input.requestId.trim() === '') {
      return failWith({
        kind: 'missingIdempotencyKey',
        message: '领取必须带幂等键 requestId：缺了就无法区分「重试」与「第二次领取」',
      })
    }
    const outcome = await gateway.claim({ requestId: input.requestId })
    if (outcome.kind === 'timeout') {
      return failWith({ kind: 'timeout', message: '领取结果未知（可能已入账）：先查账本，不要直接重试' })
    }
    if (outcome.kind === 'failed') {
      return failWith(outcome.error)
    }
    if (outcome.value.balance === null) {
      pendingPoints += outcome.value.points
      emit({ projection: projectPendingCredit(snapshot.projection, outcome.value.points), usage: snapshot.usage, lastError: null })
    } else {
      await adoptServerBalance(outcome.value.balance)
    }
    return { ok: true, value: outcome.value }
  }

  const markCreditPending = (points: number): void => {
    if (!Number.isFinite(points) || points <= 0) {
      return
    }
    pendingPoints += points
    emit({ projection: projectPendingCredit(snapshot.projection, points), usage: snapshot.usage, lastError: null })
  }

  const applyLocalBalance = (points: number): never => {
    // 失败关闭：本地改账一律拒绝。这里刻意抛错而不是静默忽略 —— 忽略等于让人以为改成功了
    throw new WalletError({
      kind: 'localWriteForbidden',
      message: `客户端不得本地改账（收到 ${points}）：余额只来自服务端账本`,
    })
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return (): void => {
        listeners.delete(listener)
      }
    },
    getBalance,
    restoreFromCache,
    getUsage,
    redeem,
    claim,
    markCreditPending,
    applyLocalBalance,
    decisions: () => [...decisionLog],
  }
}

/** 首屏是否应该显示「正在同步」而不是数字：非权威或过期都算（界面直接用它） */
export const shouldShowSyncing = (projection: BalanceProjection, nowMs: number): boolean =>
  selectIsDisplayStale(projection, nowMs, WALLET_BALANCE_MAX_AGE_MS)
