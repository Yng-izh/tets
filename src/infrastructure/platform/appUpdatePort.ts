/**
 * AppUpdatePort —— 应用更新 / OTA 的统一端口（11 §6「AppUpdate」，11 §6.2 更新签名与渠道）。
 *
 * 三条约束决定了这个端口的形状：
 * 1. **渠道**：只接受策略里列出的渠道（`stable` / `prerelease` / 内部构建的 `internal`）。
 *    渠道不是命令行参数，是发行纪律 —— 从 `prerelease` 装上带内测签名的包，用户是察觉不到的。
 * 2. **签名**：`requiresSignature` 为 true 时，**没有验签实现就阻断**（`signature-required`），
 *    验签失败也是阻断（`signature-invalid`）。绝不出现「验不了就先装上」。
 * 3. **runtimeVersion**：OTA / 热更新只允许在兼容的 runtimeVersion 上发生；策略给了
 *    `runtimeVersion` 而对不上就拒绝 —— 这是「OTA 仅在兼容 runtimeVersion 和批准范围内」
 *    的机械实现（11 §6）。
 *
 * Web 端做不到安装：能力是 `degraded/notice-only`，`check()` 只回「有新版本，请去下载」，
 * `apply()` 直接抛 `blocked`。这不是失败，是不许假装能装。
 */
import { BUILD_TYPES, type BuildType } from '../../../shared/build-types.mjs'
import type { Capability } from './capability.js'

export const APP_UPDATE_PORT = 'appUpdatePort'

/** 更新渠道。`internal` 只在内部构建放行（策略里不给就装不上） */
// 渠道 = 构建类型真源（shared/build-types.mjs）+ 只在内部构建放行的 'internal'。
// 单独再抄一份 'stable' | 'prerelease' 会让发行纪律与构建类型各自漂移（W8 合并步修）。
export type UpdateChannelName = BuildType | 'internal'

export type InstalledAppInfo = {
  readonly version: string
  readonly versionCode: number
}

export type UpdateCandidate = {
  readonly channel: UpdateChannelName
  readonly version: string
  readonly versionCode: number
  /** 安装包地址，必须 https */
  readonly url: string
  /** 安装包摘要，64 位小写十六进制 */
  readonly sha256: string
  readonly size: number
  /** 渠道签名（原生侧用公钥验）；策略要求验签时必须有 */
  readonly signature?: string
  /** 与当前 runtime 的兼容标记（RN/Expo 更新用）；策略给了 runtimeVersion 时必须相等 */
  readonly runtimeVersion?: string
}

export type UpdateCheckResult =
  | { readonly kind: 'up-to-date'; readonly installed: InstalledAppInfo }
  | { readonly kind: 'available'; readonly installed: InstalledAppInfo; readonly candidate: UpdateCandidate }
  /** 只能提示用户（Web）：不可代装。`noticeUrl` 给人点 */
  | {
      readonly kind: 'notice-only'
      readonly installed: InstalledAppInfo
      readonly noticeUrl: string
      readonly reason: string
    }

export type AppUpdateErrorKind =
  /** 能力缺失（Web 不能装、桥未注入） */
  | 'blocked'
  /** 渠道不在策略白名单里 */
  | 'channel-not-allowed'
  /** 候选包本身不合格（非 https / sha256 形状错 / 版本号不前进 / runtimeVersion 不兼容） */
  | 'invalid-candidate'
  /** 策略要求验签但没有验签实现 */
  | 'signature-required'
  /** 验签实现说这个包不是我们的 */
  | 'signature-invalid'
  /** 下载 / 安装失败 */
  | 'install-failed'

export class AppUpdateError extends Error {
  readonly kind: AppUpdateErrorKind

  constructor(kind: AppUpdateErrorKind, message: string, cause?: unknown) {
    super(message)
    if (cause !== undefined) {
      (this as { cause?: unknown }).cause = cause
    }
    this.name = 'AppUpdateError'
    this.kind = kind
  }
}

export type AppUpdatePolicy = {
  /** 允许安装的渠道。空数组 = 不允许任何渠道（等于关掉更新） */
  readonly allowedChannels: readonly UpdateChannelName[]
  /** true = 必须验签；没有验签实现时 apply 阻断 */
  readonly requiresSignature: boolean
  /** 允许的 runtimeVersion（OTA）；缺省 = 不检查 */
  readonly runtimeVersion?: string
  /**
   * 允许从**明文 HTTP** 分发机取包。缺省 false（只收 https）。
   *
   * 为什么要有这道开关：11 §6.2 要求「生产官方链路 HTTPS」，同时要求「现有明文兼容缺口列入 ADR」。
   * 现存分发配置（config/endpoints.json 的 `download.primaryBase`）是裸 HTTP，ADR 还没补完；
   * 于是「https-only」这条规则不能靠改代码单方面收紧 —— 那会让一半机位的自助更新直接失效。
   * 所以本字段把缺口写成**显式、逐处可见**的策略，而不是让收调方各自复制一份弱校验：
   *   · 缺省 false：任何新接线拿到的都是严格口径，忘了写就等于 https-only；
   *   · true 必须由调用点写明理由（见 src/services/appUpdate.ts 的 legacyUpdatePolicy）。
   * 缺口收敛后（primaryBase 上 HTTPS + ADR 落地）这个字段应当删除，而不是留着当默认值。
   */
  readonly allowInsecureDistribution?: boolean
  /** `notice-only` 时给用户点的下载页（Web 端的「去下载」） */
  readonly noticeUrl?: string
}

/**
 * 验签实现（组合根注入：原生侧公钥、Web 端不提供）。
 * 返回 false = 这个包不是我们签的；抛错 = 验签过程本身失败（同样按失败处理）。
 */
export type SignatureVerifier = (candidate: UpdateCandidate) => Promise<boolean>

export type ApplyResult = {
  readonly installed: true
  readonly versionCode: number
}

export interface AppUpdatePort {
  capability(): Capability
  installed(): Promise<InstalledAppInfo>
  check(input: { channel: UpdateChannelName }): Promise<UpdateCheckResult>
  /** 只有全部门禁通过才落地；任何一条不满足都抛错 */
  apply(candidate: UpdateCandidate): Promise<ApplyResult>
}

/** 64 位小写十六进制（大写不收：原生侧比对是逐字节的，写法不统一会静默不匹配） */
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/

export const DEFAULT_UPDATE_POLICY: AppUpdatePolicy = {
  allowedChannels: BUILD_TYPES,
  requiresSignature: true,
}

/**
 * 候选包校验（**不含**验签，验签是异步的、需要注入实现）。
 *
 * 每一条都对应一个真实的失效模式：
 *   - 非 https → 中间人可以塞包；
 *   - sha256 形状错 → 下载完必然比对失败，但那时流量已经花掉；
 *   - 版本号不前进 → 降级安装（用旧包覆盖新包），是攻击面；
 *   - runtimeVersion 不匹配 → OTA 打到不兼容的运行时上，白屏。
 */
export const validateCandidate = (
  candidate: UpdateCandidate,
  installed: InstalledAppInfo,
  policy: AppUpdatePolicy
): void => {
  if (!policy.allowedChannels.includes(candidate.channel)) {
    throw new AppUpdateError(
      'channel-not-allowed',
      `渠道 ${candidate.channel} 不在允许列表内（${policy.allowedChannels.join('/')}）`
    )
  }
  let url: URL
  try {
    url = new URL(candidate.url)
  } catch {
    throw new AppUpdateError('invalid-candidate', `安装包地址不是合法 URL: ${candidate.url}`)
  }
  if (url.protocol !== 'https:') {
    if (policy.allowInsecureDistribution !== true) {
      throw new AppUpdateError('invalid-candidate', `安装包地址必须是 https（当前 ${url.protocol}）`)
    }
    // 明文兼容缺口：策略显式放行才走到这里，且只放行 http —— 其余协议（file/data/javascript 等）
    // 一律继续拒。放行的代价由调用点的注释与 ADR 记录，不在端口里静默。
    if (url.protocol !== 'http:') {
      throw new AppUpdateError('invalid-candidate', `安装包地址协议不在允许范围（当前 ${url.protocol}）`)
    }
  }
  if (!SHA256_HEX_PATTERN.test(candidate.sha256)) {
    throw new AppUpdateError('invalid-candidate', 'sha256 必须是 64 位小写十六进制')
  }
  if (!Number.isInteger(candidate.size) || candidate.size <= 0) {
    throw new AppUpdateError('invalid-candidate', `安装包大小非法: ${String(candidate.size)}`)
  }
  if (!Number.isInteger(candidate.versionCode) || candidate.versionCode <= installed.versionCode) {
    throw new AppUpdateError(
      'invalid-candidate',
      `候选版本 ${String(candidate.versionCode)} 不高于已安装 ${String(installed.versionCode)}`
    )
  }
  if (policy.runtimeVersion !== undefined && candidate.runtimeVersion !== policy.runtimeVersion) {
    throw new AppUpdateError(
      'invalid-candidate',
      `runtimeVersion 不兼容：候选 ${candidate.runtimeVersion ?? '(空)'}，当前 ${policy.runtimeVersion}`
    )
  }
}

/**
 * 全部门禁的唯一入口：候选校验 + 验签（两道，顺序固定：先形状，后签名）。
 *
 * 单独抽出来的理由：端口实现（Web / Fake / 原生）与**旧调用点**
 * （`src/services/appUpdate.ts` 的下载前检查）必须走同一条判定链。谁在调用点自己再拼一遍
 * 「渠道白名单 + sha256 形状 + 版本前进」，就又回到「两处口径各写一份、改一处漏一处」的老问题。
 * 形状不合格时不打扰验签实现（省一次公钥运算，也让错误码更准）。
 */
export const enforceCandidateGates = async (
  candidate: UpdateCandidate,
  installed: InstalledAppInfo,
  policy: AppUpdatePolicy,
  verifySignature: SignatureVerifier | null
): Promise<void> => {
  validateCandidate(candidate, installed, policy)
  if (!policy.requiresSignature) {
    return
  }
  if (verifySignature === null) {
    throw new AppUpdateError('signature-required', '策略要求验签，但没有注入验签实现：拒绝安装')
  }
  let accepted: boolean
  try {
    accepted = await verifySignature(candidate)
  } catch (error) {
    throw new AppUpdateError('signature-invalid', `安装包验签过程失败: ${String(error)}`, error)
  }
  if (!accepted) {
    throw new AppUpdateError('signature-invalid', '安装包签名与渠道公钥不匹配')
  }
}

/** 端口对象上允许出现的方法名 */
export const APP_UPDATE_PORT_METHODS: readonly string[] = ['capability', 'installed', 'check', 'apply']
