import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { buildTypeFor } from '../../shared/build-types.mjs'
import {
  DEFAULT_UPDATE_POLICY,
  enforceCandidateGates,
  internalUpdatePolicy,
  type AppUpdatePolicy,
  type InstalledAppInfo,
  type SignatureVerifier,
  type UpdateCandidate,
  type UpdateChannelName,
} from '../infrastructure/platform/index.js'
import {
  DEFAULT_RELEASE_BASE,
  releaseUrl,
  type ArtifactVariant,
  type UpdateRelease,
} from './updateManifest.js'

/**
 * 应用内更新（旧 Web 工程的对外入口）—— **W9-05 之后只做委托，不再自己判更新。**
 *
 * 为什么要改：本文件原来「自己核一眼 sha256 就去下载安装」。那套判断有三处硬伤：
 *   1. 没有渠道白名单（清单里放一条别的渠道的记录就能装）；
 *   2. 没有验签（sha256 只能证明「字节没坏」，不能证明「这个包是我们发的」）；
 *   3. 没有禁降级（versionCode 变小照样能装）。── 这正是 11 §6 要堵的假成功。
 *
 * 现在四道门（渠道白名单 / 验签 / runtimeVersion / 禁降级）**全部**由
 * `src/infrastructure/platform/appUpdatePort.ts` 的 `enforceCandidateGates` 回答，
 * 本文件只保留旧工程非它不可的两件包袱：
 *   · 对外函数签名（`AppUpdateField` 与两个既有测试都按它调用，改了就是全仓连锁改动）；
 *   · 原生桥 `registerPlugin('AppUpdate')` 的登记（迁 Expo Module 属 P4）。
 *
 * 传输（进度 / 取消 / 缓存命中）仍走原生命令通道：端口合同里没有「进度事件」「cancel」这两种
 * 语义，硬塞进去只会造出第二个不完整的下载器。所以分工是「门禁归端口，搬运归桥」。
 */
export interface InstalledApp {
  version: string
  versionCode: number
  artifactVariant?: ArtifactVariant | 'unknown'
}
export interface DownloadProgress {
  id: string
  received: number
  total: number
}
export interface UpdateBridge {
  installed(): Promise<InstalledApp>
  /** base 是原生侧真正拿到清单的分发机（新机 HTTP 优先，失败回退旧机 HTTPS）。 */
  manifest(): Promise<{ body: string; base?: string }>
  download(options: {
    id: string
    url: string
    sha256: string
    size: number
    versionCode: number
  }): Promise<{ cached: boolean }>
  cancel(options: { id: string }): Promise<void>
  install(options: {
    sha256: string
    size: number
    versionCode: number
  }): Promise<{ status: 'permission-required' | 'installer-opened' }>
  /**
   * 渠道公钥验签（原生侧实现，公钥随渠道打包）。
   *
   * **可选，但缺了就等于关掉自动更新**：策略要求验签而没有实现时，端口按
   * `signature-required` 直接拒绝（不是「先装上再说」）。当前 Android 插件的
   * `AppUpdate` 还没有导出这个方法 —— 见 apps/mobile/src/shell 与
   * `src/infrastructure/platform/README.md`「AppUpdate」一节：P4 必须补上，
   * 在那之前这条链路是失败关闭的，界面会如实报「本机不能验证安装包」。
   */
  verifySignature?(candidate: UpdateCandidate): Promise<boolean>
  addListener(
    name: 'downloadProgress',
    listener: (event: DownloadProgress) => void
  ): Promise<PluginListenerHandle>
}
export const nativeUpdate = registerPlugin<UpdateBridge>('AppUpdate')
export const isAndroidUpdate = () => Capacitor.getPlatform() === 'android'
export const currentVariant = (): ArtifactVariant =>
  typeof __INTERNAL_BUILD__ !== 'undefined' && __INTERNAL_BUILD__ ? 'internal' : 'standard'
export const bundledApp = (): InstalledApp => ({
  version: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '',
  versionCode: typeof __APP_VERSION_CODE__ !== 'undefined' ? __APP_VERSION_CODE__ : 0,
})

/**
 * 门禁函数（可注入只为两件事：装配期替换实现、单测做负向对照）。
 * 缺省就是端口的 `enforceCandidateGates` —— 不做任何本地的「差不多也行」版本。
 */
export type CandidateGate = typeof enforceCandidateGates

/**
 * 旧链路的策略：渠道跟着构建变体走（内部包才认 internal 渠道），验签一律要求。
 *
 * `allowInsecureDistribution: true` 是本文件唯一的例外，理由写在端口字段的注释里：
 * config/endpoints.json 的 `download.primaryBase` 目前是裸 HTTP，ADR 未补（11 §6.2 允许
 * 「现有明文兼容缺口列入 ADR」）。这个开关让现状**显式可见地**继续工作，而不是被静默收紧成
 * 「一半机位更新不了」或静默放松成「不看协议」。等 primaryBase 上 HTTPS 后，这里连同开关一起删。
 */
const legacyUpdatePolicy = (): AppUpdatePolicy => ({
  ...(currentVariant() === 'internal' ? internalUpdatePolicy() : DEFAULT_UPDATE_POLICY),
  allowInsecureDistribution: true,
})

/** 已安装版本：桥给了就用桥的（真机唯一真源）；没给才退回构建期注入值（同一份版本口径）。 */
const installedOf = async (bridge: UpdateBridge): Promise<InstalledAppInfo> => {
  if (typeof bridge.installed === 'function') {
    return await bridge.installed()
  }
  return bundledApp()
}

/** 验签实现：桥没有就是`null`（端口据此按 `signature-required` 拒绝，绝不当作「验过了」）。 */
const verifierOf = (bridge: UpdateBridge): SignatureVerifier | null => {
  const verify = bridge.verifySignature
  if (typeof verify !== 'function') {
    return null
  }
  return (candidate) => verify.call(bridge, candidate)
}

/**
 * 发布记录 → 端口候选。渠道取记录自报的 buildType；记录没自报才用版本号推（shared/build-types
 * 的唯一判定函数），不在这里另写一份 `-beta` 前缀规则。
 */
const candidateOf = (release: UpdateRelease, base: string): UpdateCandidate => {
  const channel: UpdateChannelName = release.buildType ?? buildTypeFor(release.version)
  return {
    channel,
    version: release.version,
    versionCode: release.versionCode,
    // 相对 file 拼在「清单实际生效」的 base 上，回退后不会拿错域名导致 404。
    url: releaseUrl(release.file, base),
    sha256: release.sha256 ?? '',
    size: release.size,
  }
}

/** Injectable bridge: cancelled/stale events never update another download's UI. */
export const downloadUpdate = async (
  release: UpdateRelease,
  signal: AbortSignal,
  progress: (event: DownloadProgress) => void,
  bridge: UpdateBridge = nativeUpdate,
  base: string = DEFAULT_RELEASE_BASE,
  gates: CandidateGate = enforceCandidateGates
): Promise<{ cached: boolean }> => {
  if (!release.sha256 || !release.artifactVariant) {
    throw new Error('INCOMPLETE_RELEASE')
  }
  if (signal.aborted) {
    throw new DOMException('Cancelled', 'AbortError')
  }
  // 先过门禁再开下载：不合格的候选不该花掉用户流量，也不该在界面上显示任何进度。
  // 抛出的错误码由端口统一给（channel-not-allowed / invalid-candidate / signature-required /
  // signature-invalid），调用方原样展示，不要在这里翻译成「下载失败」。
  await gates(candidateOf(release, base), await installedOf(bridge), legacyUpdatePolicy(), verifierOf(bridge))
  const id = crypto.randomUUID()
  const listener = await bridge.addListener('downloadProgress', (event) => {
    if (!signal.aborted && event.id === id) {
      progress(event)
    }
  })
  const cancel = () => {
    void bridge.cancel({ id }).catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    if (signal.aborted) {
      throw new DOMException('Cancelled', 'AbortError')
    }
    const result = await bridge.download({
      id,
      url: releaseUrl(release.file, base),
      sha256: release.sha256,
      size: release.size,
      versionCode: release.versionCode,
    })
    if (signal.aborted) {
      throw new DOMException('Cancelled', 'AbortError')
    }
    return result
  } finally {
    signal.removeEventListener('abort', cancel)
    await listener.remove()
  }
}
