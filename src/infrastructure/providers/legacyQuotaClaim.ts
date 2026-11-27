/**
 * legacyQuotaClaim.ts —— 登录后的「历史额度认领」（上游 `LegacyMigration` 的口径）。
 *
 * 顺序是**硬要求**，不是风格问题：
 *   ① 开关关着 → 立刻返回（**零痕迹**：不写指纹、不发请求、不发布状态）；
 *   ② **先写设备指纹**（内部 1.5s 上限，失败静默）；
 *   ③ **再发** `claimLegacyMigration` —— 服务端这时才读得到 `deviceFp`；
 *   ④ 结果写进可观察状态。
 * 反过来（先发请求）发出去的永远是**缺字段**的请求：服务端拿不到 deviceFp，
 * 只能回「没有可认领的历史额度」，用户看到的是「我的额度不见了」而不是「还没认领完」。
 *
 * 还要管**会话代次**：认领是异步的，中途用户可能退出或切号。任何一步回来看见代数变了，
 * 就必须整体放弃 —— 否则 A 的迁移结果会落到 B 的钱包页上（跨账号串号）。
 *
 * 本子项**永不抛**：它在登录成功之后跑，是「锦上添花」的步骤；宁可静默失败，
 * 也不能让一次额度认领把刚成功的登录变成错误态。
 */

import type { ConsumeCallResult, ConsumeTransport } from './consumeHttp.js'

/** 认领状态机：每个值都对应界面上一种说法，别再加「模糊的中间态」 */
export type LegacyQuotaClaimStatus =
  /** 还没跑过 */
  | 'idle'
  /** 开关关着：零痕迹跳过 */
  | 'disabled'
  /** 会话已换代（退出 / 切号），本次认领的整体结果被丢弃 */
  | 'superseded'
  /** 认领成功且有额度 */
  | 'claimed'
  /** 认领成功但没有历史额度（新用户 / 没有可迁移的旧数据） */
  | 'empty'
  /** 网络 / 服务端失败（静默；界面不必弹错） */
  | 'failed'

export type LegacyQuotaClaimSnapshot = {
  readonly status: LegacyQuotaClaimStatus
  /** 发起时抓的会话代数：状态本身的「我是第几代的结论」，便于和当前代数对账 */
  readonly claimEpoch: number
  /** 认领到的历史额度（**元**，服务端原样，不换算不推导）。`null` = 没认领到数值 */
  readonly quotaYuan: number | null
  /** 给人看的一句话（失败原因是写死的程序文案，不含任何凭据） */
  readonly message: string | null
  /** 设备指纹这一步到底写成了没有（诊断用） */
  readonly deviceFpWritten: boolean
  readonly updatedAtMs: number | null
}

export type LegacyQuotaClaimDeps = {
  /** 功能开关（来自 `config/endpoints.json` 的 `migration.enabled`）；关着就零痕迹 */
  readonly enabled: boolean
  readonly transport: ConsumeTransport
  /**
   * 写设备指纹。成功后回指纹字符串（会一起带进请求体）；失败/超时就当没写过。
   * 本模块给它套 1.5s 上限，**不会因为指纹服务慢而卡住登录之后的流程**。
   */
  readonly writeDeviceFingerprint: () => Promise<string | null>
  /**
   * 当前会话代数（`SessionSnapshot.epoch`）。任何一步回来看见它变了 → 整体放弃。
   * 这是「A 的迁移结果不许落到 B 的钱包页」的机械保证。
   */
  readonly getSessionEpoch: () => number
  /** 指纹写入的上限，缺省 1500ms（上游口径） */
  readonly fingerprintTimeoutMs?: number
  /** 认领路径，缺省 `/api/v1/legacy/claim`（`consume.apiV1Prefix` + `migration.endpoint`） */
  readonly claimPath?: string
  /** 注入时钟：快照里的 `updatedAtMs` 用它，不在模块里偷偷读 Date.now */
  readonly nowMs?: () => number
}

export type LegacyQuotaClaim = {
  /** 跑一次认领。永不抛；同一代并发调用共用一次执行 */
  readonly claim: () => Promise<LegacyQuotaClaimSnapshot>
  readonly getSnapshot: () => LegacyQuotaClaimSnapshot
  readonly subscribe: (listener: () => void) => () => void
}

/** 上游口径：设备指纹这一步最多 1.5 秒，超时就当没写成，继续往下走 */
export const DEFAULT_FINGERPRINT_TIMEOUT_MS = 1500
export const DEFAULT_CLAIM_PATH = '/api/v1/legacy/claim'

const idleSnapshot: LegacyQuotaClaimSnapshot = {
  status: 'idle',
  claimEpoch: 0,
  quotaYuan: null,
  message: null,
  deviceFpWritten: false,
  updatedAtMs: null,
}

/**
 * 给一个 Promise 套上限。超时回 null（**不是抛错**：调用方要的是「没等到」，不是「炸了」）。
 * 内部接住被抛出的情况，避免超时之后那个 Promise 再 reject 时变成 unhandled rejection。
 */
const withinDeadline = async <T>(work: Promise<T>, ms: number): Promise<T | null> => {
  const guarded = work.then(
    (value) => value,
    () => null
  )
  if (!Number.isFinite(ms) || ms <= 0) {
    return guarded
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  try {
    return await Promise.race([guarded, deadline])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
  }
}

/** 认领金额（元）：只认服务端给的数，**不推导**（没有「历史额度 = 旧余额 × 汇率」这种算法） */
const readQuotaYuan = (data: unknown): number | null => {
  if (typeof data !== 'object' || data === null) {
    return null
  }
  const record = data as Record<string, unknown>
  for (const key of ['quota', 'quota_yuan', 'amount', 'claimed', 'claimed_yuan', 'balance', 'credits']) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value
    }
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
      return Number(value)
    }
  }
  const nested = record.data
  if (typeof nested === 'object' && nested !== null && nested !== data) {
    return readQuotaYuan(nested)
  }
  return null
}

export const createLegacyQuotaClaim = (deps: LegacyQuotaClaimDeps): LegacyQuotaClaim => {
  const now = (): number => (deps.nowMs === undefined ? Date.now() : deps.nowMs())
  const fingerprintTimeoutMs =
    deps.fingerprintTimeoutMs !== undefined && deps.fingerprintTimeoutMs > 0
      ? deps.fingerprintTimeoutMs
      : DEFAULT_FINGERPRINT_TIMEOUT_MS
  const claimPath = deps.claimPath === undefined ? DEFAULT_CLAIM_PATH : deps.claimPath

  let snapshot: LegacyQuotaClaimSnapshot = idleSnapshot
  const listeners = new Set<() => void>()
  /** 同一代的并发调用共用一次执行：连点「重试」不该发两个认领请求 */
  let inFlight: { readonly epoch: number; readonly run: Promise<LegacyQuotaClaimSnapshot> } | null = null

  const publish = (next: LegacyQuotaClaimSnapshot): LegacyQuotaClaimSnapshot => {
    snapshot = next
    for (const listener of listeners) {
      listener()
    }
    return next
  }

  const readEpoch = (): number => {
    try {
      return deps.getSessionEpoch()
    } catch {
      // 读不到代数 = 没有可靠会话，按「已经换代」处理：宁可放弃认领，也不要写错账号
      return Number.NaN
    }
  }

  const isSuperseded = (expected: number): boolean => {
    const current = readEpoch()
    return !Number.isFinite(current) || current !== expected
  }

  /** 换代后丢弃：**不发布状态**（写了就等于把 A 的结论贴到 B 身上） */
  const discarded = (expected: number): LegacyQuotaClaimSnapshot => ({
    status: 'superseded',
    claimEpoch: expected,
    quotaYuan: null,
    message: null,
    deviceFpWritten: false,
    updatedAtMs: null,
  })

  const runOnce = async (expected: number): Promise<LegacyQuotaClaimSnapshot> => {
    // ② 先写设备指纹（1.5s 上限，失败静默）。**这一步必须排在请求之前**：服务端靠它认人
    let deviceFp: string | null = null
    try {
      deviceFp = await withinDeadline(Promise.resolve().then(() => deps.writeDeviceFingerprint()), fingerprintTimeoutMs)
    } catch {
      deviceFp = null
    }
    const deviceFpWritten = typeof deviceFp === 'string' && deviceFp.trim() !== ''
    if (isSuperseded(expected)) {
      return discarded(expected)
    }

    // ③ 再发认领请求
    const result: ConsumeCallResult<unknown> = await deps.transport.call<unknown>({
      method: 'POST',
      path: claimPath,
      body: deviceFpWritten ? { deviceFp } : {},
      timeoutMs: 20000,
    })
    // ④ 结果回来时再校验一次代数：中途退出 / 切号 → 不写结果
    if (isSuperseded(expected)) {
      return discarded(expected)
    }
    if (!result.ok) {
      return publish({
        status: 'failed',
        claimEpoch: expected,
        quotaYuan: null,
        message: result.kind === 'session' ? '登录状态已失效，未完成历史额度认领' : '历史额度认领失败，稍后会自动重试',
        deviceFpWritten,
        updatedAtMs: now(),
      })
    }
    const quotaYuan = readQuotaYuan(result.data)
    if (quotaYuan === null || quotaYuan <= 0) {
      return publish({
        status: 'empty',
        claimEpoch: expected,
        quotaYuan: null,
        message: '没有可认领的历史额度',
        deviceFpWritten,
        updatedAtMs: now(),
      })
    }
    return publish({
      status: 'claimed',
      claimEpoch: expected,
      quotaYuan,
      message: `已认领历史额度 ${quotaYuan} 元`,
      deviceFpWritten,
      updatedAtMs: now(),
    })
  }

  const claim = async (): Promise<LegacyQuotaClaimSnapshot> => {
    const expected = readEpoch()
    // ① 开关关着 → 立刻返回，零痕迹（不碰指纹、不发请求、不发布状态）
    if (!deps.enabled) {
      return { ...idleSnapshot, status: 'disabled', claimEpoch: Number.isFinite(expected) ? expected : 0 }
    }
    if (!Number.isFinite(expected)) {
      return discarded(expected)
    }
    const running = inFlight
    if (running !== null && running.epoch === expected) {
      return running.run
    }
    const run = (async (): Promise<LegacyQuotaClaimSnapshot> => {
      try {
        return await runOnce(expected)
      } catch {
        // 本子项永不抛：任何意外都归成 failed，并且换代时连 failed 都不写
        if (isSuperseded(expected)) {
          return discarded(expected)
        }
        return publish({
          status: 'failed',
          claimEpoch: expected,
          quotaYuan: null,
          message: '历史额度认领失败，稍后会自动重试',
          deviceFpWritten: false,
          updatedAtMs: now(),
        })
      }
    })()
    inFlight = { epoch: expected, run }
    const release = (): void => {
      if (inFlight !== null && inFlight.run === run) {
        inFlight = null
      }
    }
    run.then(release, release)
    return run
  }

  return {
    claim,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return (): void => {
        listeners.delete(listener)
      }
    },
  }
}
