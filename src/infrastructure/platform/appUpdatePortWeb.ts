import { BUILD_TYPES } from '../../../shared/build-types.mjs'
/**
 * AppUpdatePort 的 Web 实现：桥接原生更新桥（AppUpdate 插件迁移后的 Expo Module）。
 *
 * 分工：
 *   - **渠道 / 签名 / runtimeVersion 门禁全在这里**（`validateCandidate` + 验签注入），
 *     桥只负责「下载 + 交给系统安装器」。门禁放到原生侧就等于每个平台各写一遍，
 *     而 iOS 侧通常那一片是空的 —— 禁止照搬成空方法（11 §6）。
 *   - Web 端没有安装通道：`bridge: null` → 能力 `degraded/notice-only`，
 *     `check()` 只回「请去下载页」，`apply()` 抛 `blocked`。
 */
import {
  APP_UPDATE_PORT,
  AppUpdateError,
  DEFAULT_UPDATE_POLICY,
  validateCandidate,
  type AppUpdatePolicy,
  type AppUpdatePort,
  type ApplyResult,
  type InstalledAppInfo,
  type SignatureVerifier,
  type UpdateCandidate,
  type UpdateChannelName,
  type UpdateCheckResult,
} from './appUpdatePort.js'
import {
  capabilityAvailable,
  capabilityDegraded,
  requireCapability,
  type Capability,
} from './capability.js'

/** 原生更新桥的最小形状（对应 Android 的自研 AppUpdatePlugin → Expo Module） */
export type UpdateBridgeLike = {
  installed(): Promise<InstalledAppInfo>
  /** 取该渠道的最新候选；`null` = 没有更新。渠道是否允许由端口先判 */
  latest(channel: UpdateChannelName): Promise<UpdateCandidate | null>
  /** 下载 + 交给系统安装器；失败抛错 */
  install(candidate: UpdateCandidate): Promise<{ versionCode: number }>
}

export type WebAppUpdateOptions = {
  /** undefined / null = 这个宿主不能安装（Web） */
  bridge?: UpdateBridgeLike | null
  policy?: AppUpdatePolicy
  /** 验签实现（原生公钥）；策略要求验签时必须给，否则 apply 阻断 */
  verifySignature?: SignatureVerifier | null
  /** 没有桥时用于展示「当前版本」的兜底（来自构建期注入的 __APP_VERSION__） */
  installed?: InstalledAppInfo
}

export const createWebAppUpdatePort = (options: WebAppUpdateOptions = {}): AppUpdatePort => {
  const bridge = options.bridge ?? null
  const policy = options.policy ?? DEFAULT_UPDATE_POLICY
  const verifySignature = options.verifySignature ?? null
  const fallbackInstalled: InstalledAppInfo = options.installed ?? { version: '', versionCode: 0 }
  const capability = (): Capability => {
    if (bridge === null) {
      return capabilityDegraded('notice-only', 'Web 端只能提示新版本，安装请到发行页面')
    }
    if (policy.requiresSignature && verifySignature === null) {
      return capabilityDegraded('missing-bridge', '缺少安装包验签实现：可以检查更新，但不能安装')
    }
    return capabilityAvailable()
  }
  const readInstalled = async (): Promise<InstalledAppInfo> =>
    bridge === null ? fallbackInstalled : bridge.installed()
  const verify = async (candidate: UpdateCandidate): Promise<void> => {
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
  return {
    capability,
    installed: readInstalled,
    async check(input): Promise<UpdateCheckResult> {
      const installed = await readInstalled()
      if (bridge === null) {
        // 诚实：这里既读不到清单也装不了，只能给一个「去发行页面看看」的结论
        return {
          kind: 'notice-only',
          installed,
          noticeUrl: policy.noticeUrl ?? '',
          reason: '当前宿主不能代为安装更新，请在发行页面获取新版本',
        }
      }
      requireCapability(APP_UPDATE_PORT, capability())
      const candidate = await bridge.latest(input.channel)
      if (candidate === null) {
        return { kind: 'up-to-date', installed }
      }
      // 清单不合格就当错误抛：不能让「形状不对的包」以 available 的样子出现在界面上
      validateCandidate(candidate, installed, policy)
      return { kind: 'available', installed, candidate }
    },
    async apply(candidate): Promise<ApplyResult> {
      requireCapability(APP_UPDATE_PORT, capability())
      if (bridge === null) {
        throw new AppUpdateError('blocked', '当前宿主不能安装更新（没有原生更新桥）')
      }
      const installed = await readInstalled()
      validateCandidate(candidate, installed, policy)
      await verify(candidate)
      try {
        const result = await bridge.install(candidate)
        return { installed: true, versionCode: result.versionCode }
      } catch (error) {
        throw new AppUpdateError('install-failed', `安装失败: ${String(error)}`, error)
      }
    },
  }
}

/** 只在内部构建放行的渠道策略（发给 release 前确认过一次渠道表的地方调用） */
export const internalUpdatePolicy = (runtimeVersion?: string): AppUpdatePolicy => ({
  allowedChannels: internalChannels(),
  requiresSignature: true,
  runtimeVersion,
})

/** 内部构建允许的渠道（写成函数是为了让「排除了 internal」这件事只有一处） */
export const internalChannels = (): readonly UpdateChannelName[] => [...BUILD_TYPES, 'internal']

/**
 * 构建期版本注入的读取器：`__APP_VERSION__` / `__APP_VERSION_CODE__` 由 rspack DefinePlugin 给出。
 * 拿不到就回空串 / 0 —— 这是「没有版本信息」，不是「版本 0 可以随便更新」（`validateCandidate`
 * 里 versionCode 必须前进，0 会让任何正整数候选都算更新，所以组合根必须在没有注入时不要调 apply）。
 */
export const bundledInstalledInfo = (): InstalledAppInfo => {
  const scope = globalThis as { __APP_VERSION__?: unknown; __APP_VERSION_CODE__?: unknown }
  return {
    version: typeof scope.__APP_VERSION__ === 'string' ? scope.__APP_VERSION__ : '',
    versionCode: typeof scope.__APP_VERSION_CODE__ === 'number' ? scope.__APP_VERSION_CODE__ : 0,
  }
}
