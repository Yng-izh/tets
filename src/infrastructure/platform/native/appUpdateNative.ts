/**
 * AppUpdatePort 的 Android 原生适配器 —— 旧 `AppUpdatePlugin.java` 的端口化（W11-04）。
 *
 * 分工与 Web 实现一致，**门禁只有一份**：渠道白名单 / https / sha256 形状 / **禁降级** /
 * runtimeVersion / 验签，全部由 `appUpdatePort.ts` 的 {@link enforceCandidateGates} 判（`apply`
 * 的第一件事就是 await 它）。本文件只干三件原生才有的事：读已安装版本、把包下下来并逐字节校验、
 * 用 `FileProvider` 把系统安装器拉起来。
 *
 * 旧 Java 里那四条**必须保留**的安全能力，逐条对应到这里的检查点：
 *
 * | 旧 `AppUpdatePlugin.verify()` 里的检查 | 端口侧对应 |
 * | --- | --- |
 * | `MessageDigest` 逐块算 SHA-256 后与清单比对（`HASH_MISMATCH`） | `download()` 必须交回它实际校验过的摘要，这里与候选**逐字节**比对 |
 * | `getPackageArchiveInfo` 取新包签名 + `getPackageInfo` 取已装包签名，`SIGNATURE_MISMATCH` | 注入的 `verifySignature()`（端口把「验签实现缺失」判成 `signature-required`）+ 原生错误码映射成 `signature-invalid` |
 * | `code(apk) <= code(current)` → `VERSION_MISMATCH`（**禁降级**） | `enforceCandidateGates` 的 `versionCode` 前进判定 + 原生 `VERSION_MISMATCH` 映射成 `invalid-candidate` |
 * | `FileProvider.getUriForFile(...)` + `ACTION_VIEW` 拉起安装器 | `install()` 必须回 `status: 'installer-opened'`，否则一律失败 |
 *
 * **缺任一能力就失败关闭**：`capability()` 把缺失项列成 `degraded/missing-bridge`（`check()` 还能用），
 * 而 `apply()` 里缺验签 → 端口自己抛 `signature-required`；缺 `download` / `install` → `blocked`。
 * 没有「验不了就先装上」这条路。
 *
 * 未接线（如实记录，见报告）：旧插件的 `downloadProgress` 事件与 `cancel()` 没有搬到这里。
 * 进度帧的语义很特殊（满格 = 「校验通过、可安装」，只能在校验之后发，见 Java 的 #376 注释），
 * 搬的时候要连着那套语义一起搬，不能顺手塞一个「字节收齐了就算 100%」。
 */
import {
  APP_UPDATE_PORT,
  AppUpdateError,
  DEFAULT_UPDATE_POLICY,
  enforceCandidateGates,
  validateCandidate,
  type AppUpdateErrorKind,
  type AppUpdatePolicy,
  type AppUpdatePort,
  type ApplyResult,
  type InstalledAppInfo,
  type SignatureVerifier,
  type UpdateCandidate,
  type UpdateChannelName,
  type UpdateCheckResult,
} from '../appUpdatePort.js'
import {
  capabilityAvailable,
  capabilityDegraded,
  capabilityBlocked,
  requireCapability,
  type Capability,
} from '../capability.js'

/** 下载入参：与旧 `AppUpdatePlugin.download` 的字段一一对应（`id` 用于去重 / 取消） */
export type NativeUpdateDownloadInput = {
  readonly id: string
  readonly url: string
  readonly sha256: string
  readonly size: number
  readonly versionCode: number
}

/** 安装入参：与旧 `AppUpdatePlugin.install` 一致 —— 只有「缓存里那个已校验的包」的坐标 */
export type NativeUpdateInstallInput = {
  readonly sha256: string
  readonly size: number
  readonly versionCode: number
}

/**
 * 原生更新模块的最小形状（旧 `AppUpdate` 插件 → Expo Module）。
 * 全部声明成可选：**缺哪个由 `capability()` 如实报**，而不是靠「调用时才发现 undefined」。
 */
export type AppUpdateModule = {
  /** `{ version, versionCode, artifactVariant }` */
  installed?(): Promise<unknown>
  /** 该渠道的候选；`null` = 没有更新。字段形状按 `candidateOf` 严格校验 */
  latest?(channel: UpdateChannelName): Promise<unknown>
  /** 下载 + 逐字节校验；必须回 `{ cached, sha256 }`，其中 sha256 是它**实际校验过**的摘要 */
  download?(input: NativeUpdateDownloadInput): Promise<unknown>
  /** `FileProvider` 拉起系统安装器；必须回 `{ status: 'installer-opened' }` */
  install?(input: NativeUpdateInstallInput): Promise<unknown>
  /** 新包签名证书与已安装包比对。**只有明确的 true 算通过** */
  verifySignature?(input: {
    readonly url: string
    readonly sha256: string
    readonly signature?: string
  }): Promise<unknown>
}

export type NativeAppUpdateOptions = {
  /** null = 没有注入原生更新模块（能力 blocked） */
  module: AppUpdateModule | null
  policy?: AppUpdatePolicy
}

/**
 * 必须齐的四项能力（缺一项就不许安装）。写成表是为了让 `capability()` 的 `detail` 直接说清
 * 「缺的是哪一件」—— 报「更新不可用」而不说原因，等于把排障时间推给下一个人。
 */
const REQUIRED_ABILITIES = [
  ['installed', '读已安装版本（installed）'],
  ['download', '下载并逐字节校验 APK（download）'],
  ['install', 'FileProvider 拉起系统安装器（install）'],
  ['verifySignature', '安装包签名证书比对（verifySignature）'],
] as const satisfies readonly (readonly [keyof AppUpdateModule, string])[]

const missingAbilities = (target: AppUpdateModule): string[] =>
  REQUIRED_ABILITIES.filter(([key]) => typeof target[key] !== 'function').map(([, label]) => label)

/**
 * 原生错误码 → 端口错误种类。
 *
 * 映射表存在的理由：旧插件 `call.reject(message, code)` 的 **code 就是这些常量**
 * （`HASH_MISMATCH` / `SIGNATURE_MISMATCH` / `VERSION_MISMATCH` …）。把它们一律压成
 * `install-failed` 会丢掉「为什么被拒」，上层就分不清「网络不好」和「有人在给你塞包」。
 */
const NATIVE_FAILURE_KINDS: Readonly<Record<string, AppUpdateErrorKind>> = {
  HASH_MISMATCH: 'invalid-candidate',
  SIZE_MISMATCH: 'invalid-candidate',
  INVALID_HASH: 'invalid-candidate',
  INVALID_URL: 'invalid-candidate',
  INVALID_SIZE: 'invalid-candidate',
  PACKAGE_MISMATCH: 'invalid-candidate',
  VARIANT_MISMATCH: 'invalid-candidate',
  VERSION_MISMATCH: 'invalid-candidate',
  SIGNATURE_MISMATCH: 'signature-invalid',
  CANCELLED: 'install-failed',
}

const errorCodeOf = (error: unknown): string => {
  if (typeof error === 'string') {
    return error.trim()
  }
  if (error instanceof Error) {
    return error.message.trim()
  }
  return ''
}

const nativeFailure = (error: unknown, what: string): AppUpdateError => {
  const code = errorCodeOf(error)
  const kind = NATIVE_FAILURE_KINDS[code] ?? 'install-failed'
  return new AppUpdateError(
    kind,
    `${what}：${code === '' ? '原生侧没有给出错误码' : code}`,
    error
  )
}

const recordOf = (raw: unknown): Record<string, unknown> =>
  raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}

/** 已安装版本：字段形状不认识就当「读不到」，绝不用 0 兜底（0 会让任何正整数候选都算更新） */
const installedInfoOf = (raw: unknown): InstalledAppInfo => {
  const record = recordOf(raw)
  const version = record.version
  const versionCode = record.versionCode
  if (typeof version !== 'string' || typeof versionCode !== 'number' || !Number.isInteger(versionCode)) {
    throw new AppUpdateError('blocked', '原生 installed() 的返回缺 version / 整数 versionCode：读不到已安装版本')
  }
  return { version, versionCode }
}

/** 候选：逐字段读，缺一个就拒（不靠 `as` 把 undefined 塞进端口类型） */
const candidateOf = (raw: unknown): UpdateCandidate => {
  const record = recordOf(raw)
  const { channel, url, sha256, version, versionCode, size } = record
  if (
    typeof channel !== 'string' ||
    typeof version !== 'string' ||
    typeof url !== 'string' ||
    typeof sha256 !== 'string' ||
    typeof versionCode !== 'number' ||
    typeof size !== 'number'
  ) {
    throw new AppUpdateError(
      'invalid-candidate',
      '原生 latest() 的候选字段不全（channel / version / versionCode / url / sha256 / size）'
    )
  }
  const signature = typeof record.signature === 'string' ? record.signature : undefined
  const runtimeVersion = typeof record.runtimeVersion === 'string' ? record.runtimeVersion : undefined
  return {
    channel: channel as UpdateChannelName,
    version,
    versionCode,
    url,
    sha256,
    size,
    ...(signature === undefined ? {} : { signature }),
    ...(runtimeVersion === undefined ? {} : { runtimeVersion }),
  }
}

/**
 * 下载回来之后必须核对的那一枚摘要。
 *
 * 为什么不让原生「自己说校验过了」就算数：端口这一层要能回答「装的就是候选的那一个包」。
 * 所以 `download()` 必须把**它实际比对过**的 sha256 交回来，这里与候选逐字节比 ——
 * 两者不一致时，无论谁对，都拒绝安装（`.part` 与缓存文件名都不构成证据，见 Java 的
 * 「Revalidate every reuse/install; a cache filename alone is not evidence.」）。
 */
const verifiedDigestOf = (raw: unknown): string => {
  const digest = recordOf(raw).sha256
  if (typeof digest !== 'string') {
    throw new AppUpdateError(
      'invalid-candidate',
      '原生 download() 没有交回它实际校验过的 sha256：无法确认「将要装的就是候选那一个包」，拒绝继续'
    )
  }
  return digest.trim().toLowerCase()
}

const statusOf = (raw: unknown): string => {
  const status = recordOf(raw).status
  return typeof status === 'string' ? status : ''
}

export const createNativeAppUpdatePort = (options: NativeAppUpdateOptions): AppUpdatePort => {
  const module = options.module
  const policy = options.policy ?? DEFAULT_UPDATE_POLICY
  /** 下载 id：只用于原生侧去重 / 取消，不需要随机性（所以不碰 crypto / Math.random） */
  let sequence = 0
  const nextId = (): string => {
    sequence += 1
    return `app-update-${sequence}`
  }
  const capability = (): Capability => {
    if (module === null) {
      return capabilityBlocked('missing-bridge', '没有注入 AppUpdate 原生模块：本适配器只在 Android 侧可用')
    }
    const missing = missingAbilities(module)
    if (missing.length > 0) {
      return capabilityDegraded(
        'missing-bridge',
        `原生更新模块缺少能力：${missing.join('、')}。检查更新仍可用，但安装一律拒绝（不装「没验过的包」）`
      )
    }
    return capabilityAvailable()
  }
  const requireModule = (): AppUpdateModule => {
    requireCapability(APP_UPDATE_PORT, capability())
    if (module === null) {
      // 走不到（capability 已挡），保留这一跳是为了不写非空断言
      throw new AppUpdateError('blocked', '没有注入 AppUpdate 原生模块')
    }
    return module
  }
  /**
   * 验签实现：模块没给就返回 null —— 端口据此按 `signature-required` **拒绝安装**
   * （这正是「策略要求验签但没有验签实现」那条既有语义，不另造错误码）。
   */
  const verifierOf = (native: AppUpdateModule): SignatureVerifier | null => {
    const verify = native.verifySignature
    if (verify === undefined) {
      return null
    }
    // 只有**明确的 true** 算通过：`'ok'` / `1` / `{ valid: true }` 一律不算
    // （「没说不」不是「通过」，这是验签这件事唯一值得的严格）。
    return async (candidate: UpdateCandidate): Promise<boolean> =>
      (await verify({ url: candidate.url, sha256: candidate.sha256, signature: candidate.signature })) === true
  }
  const readInstalled = async (): Promise<InstalledAppInfo> => {
    const native = requireModule()
    const read = native.installed
    if (read === undefined) {
      throw new AppUpdateError('blocked', '原生模块没有 installed()：读不到已安装版本，不能判断「是不是升级」')
    }
    return installedInfoOf(await read())
  }
  return {
    capability,
    installed: readInstalled,
    async check(input): Promise<UpdateCheckResult> {
      const installed = await readInstalled()
      const native = requireModule()
      const latest = native.latest
      if (latest === undefined) {
        throw new AppUpdateError(
          'blocked',
          '原生模块没有 latest(channel)：拿不到候选版本（清单解析属于 services/updateManifest.ts，不在这里重写）'
        )
      }
      const raw = await latest(input.channel)
      if (raw === null || raw === undefined) {
        return { kind: 'up-to-date', installed }
      }
      const candidate = candidateOf(raw)
      // 形状不合格当场抛：不能让「渠道不对 / 版本不前进」的包以 available 的样子出现在界面上
      validateCandidate(candidate, installed, policy)
      return { kind: 'available', installed, candidate }
    },
    async apply(candidate): Promise<ApplyResult> {
      const native = requireModule()
      const installed = await readInstalled()
      // 第一件事就是门禁：渠道 / https / sha256 形状 / **禁降级** / runtimeVersion / 验签，
      // 一条不过就不该花掉用户的流量，更不该拉起安装器。
      await enforceCandidateGates(candidate, installed, policy, verifierOf(native))
      const download = native.download
      const install = native.install
      if (download === undefined || install === undefined) {
        throw new AppUpdateError(
          'blocked',
          '原生模块缺少 download() / install()：拒绝「只检查、不校验就装」的路径'
        )
      }
      const id = nextId()
      let downloaded: unknown
      try {
        downloaded = await download({
          id,
          url: candidate.url,
          sha256: candidate.sha256,
          size: candidate.size,
          versionCode: candidate.versionCode,
        })
      } catch (error) {
        throw nativeFailure(error, '下载或校验失败')
      }
      const digest = verifiedDigestOf(downloaded)
      if (digest !== candidate.sha256) {
        throw new AppUpdateError(
          'invalid-candidate',
          `下载回来的包摘要与候选不符（${digest} ≠ ${candidate.sha256}）：拒绝安装`
        )
      }
      let installedRaw: unknown
      try {
        installedRaw = await install({
          sha256: candidate.sha256,
          size: candidate.size,
          versionCode: candidate.versionCode,
        })
      } catch (error) {
        throw nativeFailure(error, '打开系统安装器失败')
      }
      const status = statusOf(installedRaw)
      if (status === 'permission-required') {
        // 旧插件的语义：授权回来**也不自动装**，要用户再点一次。这里如实转成 blocked，
        // 上层据此提示「去允许安装未知来源应用」，而不是假装装好了。
        throw new AppUpdateError(
          'blocked',
          '需要用户允许「安装未知来源应用」：授权之后也必须由用户再次点安装，不能自动装'
        )
      }
      if (status !== 'installer-opened') {
        throw new AppUpdateError(
          'install-failed',
          `系统安装器未拉起（原生返回 status=${status === '' ? '(空)' : status}）`
        )
      }
      return { installed: true, versionCode: candidate.versionCode }
    },
  }
}
