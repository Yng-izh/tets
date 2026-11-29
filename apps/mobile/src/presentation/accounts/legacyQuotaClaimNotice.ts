/**
 * 登录后的「历史额度认领」：编排 + 提示（W14-02 子项 B2）。
 *
 * ## 顺序是硬要求（照抄 W13-02 `legacyQuotaClaim.ts` 的口径）
 *
 *   ① 开关关着 → **立刻返回，零痕迹**：不写指纹、不发请求、不改状态；
 *   ② **先写设备指纹**（内部有超时上限，失败静默）；
 *   ③ **再发**认领请求 —— 服务端这时才读得到 `deviceFp`；
 *   ④ 结果写进状态。
 *
 * 反过来（先发请求再写指纹）发出去的永远是**缺字段**的请求，服务端只能回「没有可认领的历史额度」，
 * 用户看到的是「我以前的额度不见了」而不是「还没认领完」。这不是风格问题，是结果对错问题。
 *
 * ## 为什么提示必须能关、而且 0 元不提示
 *
 * 认领是「锦上添花」的一步，用户并没有请求它。所以：
 *   - 认领到 **> 0 元** → 一条可关闭的提示「已为你认领历史额度 X 元」；
 *   - 认领到 **0 元**、**失败**、**开关关着**、**会话已换代** → **一个字都不显示**。
 *     在这四种情况下弹提示等于制造噪音，用户会问「我认领了什么？」——答案是「什么都没认领到」。
 *
 * ## 本模块没有的东西
 *
 * 不发网络、不读时钟（`nowMs` 注入）、不 import 基础设施 —— `claimRequest` 与
 * `writeDeviceFingerprint` 都是注入端口。这样「顺序」与「0 元不提示」都能用内存 fake 逐条断言，
 * 不需要真实网关。
 */
import type { LegacyQuotaClaimStatusLike } from './claimTypes.js'

import { formatYuan } from './accountStatusViewModel.js'

/** 与 W13-02 的 `LegacyQuotaClaimSnapshot` 结构兼容（只取本层要用的字段，不 import 基础设施） */
export interface ClaimSnapshotLike {
  readonly status: LegacyQuotaClaimStatusLike
  readonly quotaYuan: number | null
  readonly claimEpoch: number
  readonly message: string | null
}

export interface QuotaNotice {
  /** 是否要显示这条提示 */
  readonly visible: boolean
  /** 认领到的历史额度（元）；不提示时为 null */
  readonly amountYuan: number | null
  /** 文案键；不提示时为空串 */
  readonly messageKey: string
  /** 文案参数（`{amount}` 例如「12.5 元」） */
  readonly params: Record<string, string | number>
  /** 关闭按钮文案键 */
  readonly dismissKey: string
}

export const HIDDEN_QUOTA_NOTICE: QuotaNotice = Object.freeze({
  visible: false,
  amountYuan: null,
  messageKey: '',
  params: {},
  dismissKey: 'auth.quota.dismiss',
})

/**
 * 认领结果 → 提示。
 * 只有 `claimed` 且金额 **严格大于 0** 才显示。金额用 `formatYuan` 统一成「元 + 一位小数」，
 * 与资料页余额同一种写法（两处写法不一致会让用户以为这是两个不同的数）。
 */
export const toQuotaNotice = (snapshot: ClaimSnapshotLike | null): QuotaNotice => {
  if (snapshot === null || snapshot.status !== 'claimed') {
    return HIDDEN_QUOTA_NOTICE
  }
  const amount = snapshot.quotaYuan
  if (amount === null || !Number.isFinite(amount) || amount <= 0) {
    return HIDDEN_QUOTA_NOTICE
  }
  const text = formatYuan(amount)
  if (text === null) {
    return HIDDEN_QUOTA_NOTICE
  }
  return {
    visible: true,
    amountYuan: amount,
    messageKey: 'auth.quota.claimed',
    params: { amount: text },
    dismissKey: 'auth.quota.dismiss',
  }
}

/** 用户点了关闭：回到「不显示」。关闭是终局，不会因为下一次快照订阅被重新打开。 */
export const dismissQuotaNotice = (_notice?: QuotaNotice): QuotaNotice => {
  void _notice
  return HIDDEN_QUOTA_NOTICE
}

/** 一次认领执行的结果（含**逐步留痕**，让「顺序」可被断言） */
export interface PostLoginClaimResult {
  readonly status: LegacyQuotaClaimStatusLike
  readonly quotaYuan: number | null
  readonly deviceFpWritten: boolean
  /** 实际走过的步骤，按发生顺序：`fingerprint` / `claim` / `state`；开关关着时为空数组 */
  readonly steps: readonly string[]
  readonly claimEpoch: number
  readonly notice: QuotaNotice
}

export interface PostLoginClaimDeps {
  /** 功能开关（`config/endpoints.json` 的 `migration.enabled`）；关着就零痕迹 */
  readonly enabled: boolean
  /** 写设备指纹；失败/超时返回 null（不抛） */
  readonly writeDeviceFingerprint: () => Promise<string | null>
  /** 发认领请求：指纹 `null` 表示没写成（照样发，服务端自己判） */
  readonly claimRequest: (
    deviceFp: string | null,
  ) => Promise<{ readonly ok: true; readonly quotaYuan: number | null } | { readonly ok: false; readonly message: string }>
  /** 当前会话代数（登录时抓的那一代） */
  readonly getSessionEpoch: () => number
  /** 注入时钟（保留位：本实现不读时钟，留给将来的埋点/超时统计） */
  readonly nowMs?: () => number
}

export interface PostLoginClaim {
  /** 跑一次；**永不抛**（登录已经成功了，认领失败不许把登录变成错误态） */
  run(): Promise<PostLoginClaimResult>
}

export const createPostLoginClaim = (deps: PostLoginClaimDeps): PostLoginClaim => {
  let running: Promise<PostLoginClaimResult> | null = null

  const execute = async (): Promise<PostLoginClaimResult> => {
    const claimEpoch = deps.getSessionEpoch()
    const epochChanged = (): boolean => deps.getSessionEpoch() !== claimEpoch

    // ① 开关关着：零痕迹返回（不写指纹、不发请求、不改状态）
    if (!deps.enabled) {
      return {
        status: 'disabled',
        quotaYuan: null,
        deviceFpWritten: false,
        steps: [],
        claimEpoch,
        notice: HIDDEN_QUOTA_NOTICE,
      }
    }

    const steps: string[] = []

    // ② 先写设备指纹
    steps.push('fingerprint')
    let deviceFp: string | null = null
    try {
      deviceFp = await deps.writeDeviceFingerprint()
    } catch {
      // 指纹服务失败不阻塞：服务端拿不到 deviceFp 只是「这次认领不到」，不是登录失败
      deviceFp = null
    }
    if (epochChanged()) {
      return { status: 'superseded', quotaYuan: null, deviceFpWritten: deviceFp !== null, steps, claimEpoch, notice: HIDDEN_QUOTA_NOTICE }
    }

    // ③ 再发认领请求
    steps.push('claim')
    let response: Awaited<ReturnType<PostLoginClaimDeps['claimRequest']>>
    try {
      response = await deps.claimRequest(deviceFp)
    } catch {
      return { status: 'failed', quotaYuan: null, deviceFpWritten: deviceFp !== null, steps, claimEpoch, notice: HIDDEN_QUOTA_NOTICE }
    }
    if (epochChanged()) {
      // A 的认领结果不许落到 B 的钱包页上
      return { status: 'superseded', quotaYuan: null, deviceFpWritten: deviceFp !== null, steps, claimEpoch, notice: HIDDEN_QUOTA_NOTICE }
    }

    // ④ 结果落状态
    steps.push('state')
    if (!response.ok) {
      return { status: 'failed', quotaYuan: null, deviceFpWritten: deviceFp !== null, steps, claimEpoch, notice: HIDDEN_QUOTA_NOTICE }
    }
    const amount = response.quotaYuan
    const positive = amount !== null && Number.isFinite(amount) && amount > 0
    const snapshot: ClaimSnapshotLike = {
      status: positive ? 'claimed' : 'empty',
      quotaYuan: amount,
      claimEpoch,
      message: null,
    }
    return {
      status: snapshot.status,
      quotaYuan: amount,
      deviceFpWritten: deviceFp !== null,
      steps,
      claimEpoch,
      notice: toQuotaNotice(snapshot),
    }
  }

  return {
    run(): Promise<PostLoginClaimResult> {
      // 同一代并发调用共用一次执行：切号 / 重试按钮连点不应该发两份认领请求
      running ??= execute().finally(() => {
        running = null
      })
      return running
    },
  }
}
