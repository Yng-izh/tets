/**
 * 生产装配的五个平台端口 —— Phase 5「生产入口去 Fake」切片。
 *
 * ## 病灶
 *
 * `app/_layout.tsx` 曾把 5 个 `createFake*Port()` 当成**生产默认实现**直接塞进 `PlatformPorts`
 * （方案 §1.2 病灶 4：测试替身混进生产入口）。那五个替身的行为确实对得上合同，于是界面永远
 * 看到「能力可用」：剪贴板写进了内存、更新写着装上了、设备身份写着是那串写死的 64 位十六进制。
 * 用户点了没反应，界面却显示正常 —— 正是 `FILE-ENGINE-LAYER.md §3.3`「禁止随意返回假成功」
 * 与 `10-recovery-safety.md §5.8`「不增加未实现功能按钮」要堵的东西。
 *
 * ## 本文件的处置口径（两条，没有第三条）
 *
 * 1. **能接真实现的接真实现**：`lifecycle` 接 RN `AppState`（`createNativeLifecyclePort`）。
 * 2. **接不了的就是「明确不可用」**：其余三个端口的 `capability()` 自报 `blocked/not-implemented`，
 *    每个方法抛 `CapabilityError`。**绝不**返回 `{ ok: true }` / 空串 / 假 id / 空数组。
 * 3. **只接了一半的端口，按能力拆开报**（Phase 6 / W11-04）：`clipboardAudio` 的**复制**接了
 *    真实现（`expo-clipboard` 的 `setStringAsync`），**提示音**仍没实现 —— `capability()` 里
 *    copy=`available`、audio=`blocked/not-implemented`，各自带各自的原因码。合成一句「都不可用」
 *    会把真能用的复制也标成停用；合成一句「都可用」是 Phase 5 要堵的假成功。
 *
 * 替身文件（`src/infrastructure/platform/*PortFake.ts`）**没有删**：合同测试仍在用它们。
 * 生产入口只是不再引用 —— 这就是本切片与「删测试代码」的分界。
 *
 * ## 上游已经按这个口径工作了（所以这里不需要改别人）
 *
 * · `composeRoot` 只读 `capability()` 做能力报告，`blocked` → 壳里如实记 `unavailable`；
 * · 设置页的更新卡片先看 `capability().status === 'blocked'`，命中就显示「更新已停用 + 原因」；
 * · 启动更新闸门走 `createReleaseManifestPort()`，与本端口的 `apply()` 互不相干；
 * · `deviceIdentity` / `checkout` / `lifecycle` 目前除能力报告外**没有**功能调用点。
 *
 * ## 为什么端口名是本地常量而不是 import `*_PORT` 常量
 *
 * 本文件每多一条 `../../../../../src/**` 的相对 import，`check-mono-boundaries.mjs` 的
 * `MONO-CROSS-PKG-REL` 债务就多一笔（该债务只减不增）。四个常量省下的 4 笔用「逐字相同的本地
 * 常量 + 用例断言相等」补回来：`tests/unit/p5b-prod-no-fake.test.mjs` 会拿真常量比一遍，
 * 改错一个字母就红。
 */
import {
  CapabilityError,
  capabilityAvailable,
  capabilityBlocked,
  type Capability,
} from '../../../../../src/infrastructure/platform/capability.js'
import {
  createNativeLifecyclePort,
  type AppStateHandle,
} from '../../../../../src/infrastructure/platform/native/lifecycleNative.js'
import type { PlatformPorts } from '../composeRoot.js'

/** 与 `clipboardAudioPort.ts` / `checkoutPort.ts` / `deviceIdentityPort.ts` / `appUpdatePort.ts` 的 `*_PORT` 逐字一致 */
export const UNAVAILABLE_PORT_NAMES = {
  clipboardAudio: 'clipboardAudioPort',
  checkout: 'checkoutPort',
  deviceIdentity: 'deviceIdentityPort',
  appUpdate: 'appUpdatePort',
} as const

/** 本文件产出的四个「明确不可用」端口的 key（用例逐个覆盖，新增端口必须同步登记） */
export const UNAVAILABLE_PORT_KEYS = ['clipboardAudio', 'checkout', 'deviceIdentity', 'appUpdate'] as const

const blockedCapability = (detail: string): Capability => capabilityBlocked('not-implemented', detail)

/**
 * blocked 端口方法的统一第一行。
 *
 * 语义与 `requireCapability()` 的抛错分支**完全相同**（同一个 `CapabilityError`、同一份
 * `Capability`），只是返回类型收成 `never`，这样 `return blockPort(...)` 在任何
 * `Promise<T>` 上都能直接成立，不必为每个方法再写一遍 throw。
 */
const blockPort = (port: string, capability: Capability): never => {
  throw new CapabilityError(port, capability)
}

/* ── 1. clipboardAudio：复制接真实现（expo-clipboard），提示音仍不可用 ────────────── */

const CLIPBOARD_DETAIL = '这一步没拿到剪贴板模块：复制会明确报错，不假装已复制'

const AUDIO_DETAIL =
  '本机没有提示音播放实现（没接音频库、也没有提示音资源）：提示音会明确报错，不假装已播放'

/** 复制能力可用时的一句话说明（`available` 也要交代走的是哪条实现，诊断里才看得出） */
const CLIPBOARD_AVAILABLE_DETAIL =
  '系统剪贴板走 expo-clipboard（expo@58.1.0 的 bundledNativeModules 锁定的 ~58.0.4）'

/** 模块第一次加载失败之后，复制能力翻成 blocked 时给的原因 */
const CLIPBOARD_LOAD_FAILED_DETAIL =
  '剪贴板原生模块没装上（expo-clipboard 加载失败）：复制会明确报错，不假装已复制'

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * 剪贴板失败归类：判据不是「抛了什么」，而是「用户能做什么」。
 *
 * 为什么在本地归类、不 import `clipboardAudioPort.ts` 的 `classifyClipboardFailure`：本文件每多
 * 一条跨包相对 import，`check-mono-boundaries.mjs` 的 `MONO-CROSS-PKG-REL` 就多一笔（棘轮只减不增，
 * 基线已压到 209，本文件已挂两条）。而那边的结论本来就是一份 `Capability`，用已经 import 进来的
 * `capability.js` 词汇原地表达，比再引一层错误类型更省、口径也更一致（`capability.ts` 的三档词汇
 * 里 `permission-denied` 就是为「剪贴板权限被拒」写的）。
 *
 * 代价说清楚：这里抛的是 `CapabilityError`，不是 `ClipboardAudioError` 的 `kind` 字段 ——
 * 本 app 里没有按 `kind` 分支的调用点（`chatScreenWiring.copyText` 只看成功/失败），
 * 而真正拿 `kind` 做区分的是 Web 侧（`clipboardAudioPortWeb.ts`），那份实现没动。
 */
const clipboardFailureOf = (error: unknown): Capability => {
  const name = (error as { name?: unknown } | null)?.name
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return capabilityBlocked('permission-denied', `系统拒绝了剪贴板写入：${messageOf(error)}`)
  }
  return capabilityBlocked('not-implemented', `剪贴板写入失败：${messageOf(error)}`)
}

/** expo-clipboard 的最小面：只声明本端口真正调用的两个方法，别的一概不放进来 */
export type SystemClipboard = {
  readonly setStringAsync: (text: string) => Promise<boolean>
  readonly getStringAsync?: () => Promise<string>
}

/** 剪贴板模块的取用方式：默认动态 `import('expo-clipboard')`；用例注入替身（`tests/unit/p6d-clipboard.test.mjs`） */
export type ClipboardModuleLoader = () => Promise<SystemClipboard>

/**
 * 默认取用方式：**动态** `import('expo-clipboard')`。
 *
 * 为什么不是文件头的静态 import：`tests/unit/p5b-prod-no-fake.test.mjs` 用裸 `node` 加载本文件
 * 核对四个 unavailable 端口的合同，而 expo 系原生模块的 JS 入口在裸 node 里一加载就炸
 * （`expo/build/Expo.fx` 不存在，实测）。静态 import 会把「生产文件」与「没装原生模块的测试进程」
 * 焊死；动态 import 把解析推迟到第一次真调用，两条运行时各走各的。
 *
 * 顺带收窄：只把端口用得到的两个方法交出去，整个 expo 命名空间不外泄到上层。
 */
export const loadExpoClipboardModule: ClipboardModuleLoader = async () => {
  const module = await import('expo-clipboard')
  return {
    setStringAsync: (text) => module.setStringAsync(text),
    getStringAsync: () => module.getStringAsync(),
  }
}

/**
 * ClipboardAudioPort 的生产实现（Phase 6 / W11-04）：复制接 `expo-clipboard`，提示音仍 blocked。
 *
 * 为什么两个能力分开报：它们的技术前提不一样。剪贴板只差一个 JS 能直接调的 bundled 原生模块
 * （`expo-clipboard@~58.0.4`，按 `expo@58.1.0` 的 bundledNativeModules 装）；提示音既没有音频库、
 * 也没有提示音资源，是真的没实现。合成「都不可用」→ 界面会把 `chatScreenWiring.copyText` 这个
 * **真调用点**错标成停用；合成「都可用」→ 点了没声音还显示已播放，正是 Phase 5 的假成功。
 *
 * 失败语义：写成功才 resolve，失败抛 `CapabilityError`（绝不是回 boolean、更不是静默 resolve）。
 * `setStringAsync` 回 `false`（Web 端「没写成」）同样**当失败抛** —— 端口合同里没有 boolean 这条路，
 * 回 false 让界面自己猜正是假成功的入口。归类见 {@link clipboardFailureOf}。
 *
 * 能力报告跟着事实走：模块没加载过 → `available`（版本由 package.json 锁定）；第一次加载失败就翻成
 * `blocked/missing-bridge` 并记住原因，之后的 `writeText` / `readText` 一律 `CapabilityError`。
 */
export const createProductionClipboardAudioPort = (
  options: { readonly loadClipboard?: ClipboardModuleLoader } = {}
): PlatformPorts['clipboardAudio'] => {
  const loadClipboard = options.loadClipboard ?? loadExpoClipboardModule
  let clipboardCapability: Capability = capabilityAvailable(CLIPBOARD_AVAILABLE_DETAIL)

  const resolveClipboard = async (): Promise<SystemClipboard> => {
    try {
      return await loadClipboard()
    } catch (error) {
      clipboardCapability = capabilityBlocked('missing-bridge', CLIPBOARD_LOAD_FAILED_DETAIL)
      throw new CapabilityError(UNAVAILABLE_PORT_NAMES.clipboardAudio, clipboardCapability)
    }
  }

  return {
    capability: () => ({ clipboard: clipboardCapability, audio: blockedCapability(AUDIO_DETAIL) }),

    async writeText(text: string) {
      if (clipboardCapability.status === 'blocked') {
        return blockPort(UNAVAILABLE_PORT_NAMES.clipboardAudio, clipboardCapability)
      }
      const clipboard = await resolveClipboard()
      try {
        const written = await clipboard.setStringAsync(text)
        if (written === false) {
          throw new Error('setStringAsync resolved false（系统没写成）')
        }
      } catch (error) {
        throw new CapabilityError(UNAVAILABLE_PORT_NAMES.clipboardAudio, clipboardFailureOf(error))
      }
    },

    async readText() {
      if (clipboardCapability.status === 'blocked') {
        return blockPort(UNAVAILABLE_PORT_NAMES.clipboardAudio, clipboardCapability)
      }
      const clipboard = await resolveClipboard()
      if (clipboard.getStringAsync === undefined) {
        throw new CapabilityError(
          UNAVAILABLE_PORT_NAMES.clipboardAudio,
          blockedCapability('这台宿主的适配层没有接剪贴板读取（只接了写入）')
        )
      }
      try {
        return await clipboard.getStringAsync()
      } catch (error) {
        throw new CapabilityError(UNAVAILABLE_PORT_NAMES.clipboardAudio, clipboardFailureOf(error))
      }
    },

    async playCue() {
      return blockPort(UNAVAILABLE_PORT_NAMES.clipboardAudio, blockedCapability(AUDIO_DETAIL))
    },
  }
}

/**
 * 「整端口不可用」的复制 + 音频实现 —— **保留**，但生产装配已经不用它。
 *
 * 保留理由与 `*PortFake.ts` 同一套：`tests/unit/p5b-prod-no-fake.test.mjs` 拿它作样品核对
 * 「unavailable 端口一个方法都不许返回成功」这条合同（每个方法抛 `CapabilityError`、每个能力
 * 自报 `blocked/not-implemented`）。它是合同的**样品**，不是生产路径 —— 生产路径见上面的
 * {@link createProductionClipboardAudioPort}（复制 available、音频 blocked）。
 */
export const createUnavailableClipboardAudioPort = (): PlatformPorts['clipboardAudio'] => ({
  capability: () => ({
    clipboard: blockedCapability(CLIPBOARD_DETAIL),
    audio: blockedCapability(AUDIO_DETAIL),
  }),
  async writeText() {
    return blockPort(UNAVAILABLE_PORT_NAMES.clipboardAudio, blockedCapability(CLIPBOARD_DETAIL))
  },
  async readText() {
    return blockPort(UNAVAILABLE_PORT_NAMES.clipboardAudio, blockedCapability(CLIPBOARD_DETAIL))
  },
  async playCue() {
    return blockPort(UNAVAILABLE_PORT_NAMES.clipboardAudio, blockedCapability(AUDIO_DETAIL))
  },
})

/* ── 2. checkout：不可用（Custom Tabs 原生模块未迁）────────────────────────────── */

const CHECKOUT_DETAIL =
  '收银台原生模块（旧 CheckoutBrowserPlugin）尚未迁到 apps/mobile，且没有服务端订单核验接口：整条链路阻断，不打开收款页'

/**
 * CheckoutPort 的「不可用」实现。
 *
 * 为什么不是真实现：`createNativeCheckoutPort()` 需要注入两样生产环境还没有的东西 ——
 * Custom Tabs 原生模块（`open` / `onReturnToForeground`）与订单查询函数（服务端查单）。
 * 缺任一都按 `checkoutNative.ts` 头注释的口径**整链阻断**：打不开收银台只是少一次转化
 * （可恢复），打不开却付了钱没人认账则不可接受。
 *
 * 旧 Fake 的 `openPayPage()` 回 `{ opened: true }`、`verifyPayment()` 回脚本化的 `pending`，
 * 等于把「支付链路可用」这件事凭空写进生产界面 —— 这正是要摘掉它的原因。
 *
 * 谁补：Phase 6（原生插件迁移 + 订单查询接线）。在此之前 `capability()` 恒 blocked，
 * 界面应显示「购买暂不可用」，而不是给一个点不动的按钮。
 */
export const createUnavailableCheckoutPort = (): PlatformPorts['checkout'] => ({
  capability: () => blockedCapability(CHECKOUT_DETAIL),
  async openPayPage() {
    return blockPort(UNAVAILABLE_PORT_NAMES.checkout, blockedCapability(CHECKOUT_DETAIL))
  },
  async verifyPayment() {
    return blockPort(UNAVAILABLE_PORT_NAMES.checkout, blockedCapability(CHECKOUT_DETAIL))
  },
})

/* ── 3. deviceIdentity：不可用（DeviceFingerprint 原生模块未迁）──────────────────── */

const DEVICE_IDENTITY_DETAIL =
  '设备身份原生模块（旧 DeviceFingerprintPlugin）尚未迁到 apps/mobile：取不到真实设备码就报错，不伪造身份'

/**
 * DeviceIdentityPort 的「不可用」实现。
 *
 * 为什么不是真实现：真实身份只能是 `sha256(ANDROID_ID.trim().toLowerCase() + 包名)`，算法在
 * `native/deviceIdentityNative.ts` 里已有可逐字节核对的实现，但需要原生模块句柄
 * （`deviceFingerprint()`）与 `config/appIdentity.json` 的 applicationId。两者今天都不在装配里。
 *
 * 旧 Fake 的写法是 `createFakeDeviceIdentityPort({ deviceId: '（写死的 64 位十六进制）' })` ——
 * 所有安装、所有设备共用同一枚「设备码」。那不是「暂时没有身份」，是**给服务端递了一枚假身份**：
 * 服务端据此判新人 / 还原账号，会把无关设备并成一个账号（比没有更坏）。
 *
 * 谁补：Phase 6（原生模块迁移）。注意老用户身份是历史包袱：接真实现时必须与旧插件逐字节一致，
 * 否则所有老用户变新用户（见 `native/deviceIdentityNative.ts` 头注释的三条纪律）。
 */
export const createUnavailableDeviceIdentityPort = (): PlatformPorts['deviceIdentity'] => ({
  capability: () => blockedCapability(DEVICE_IDENTITY_DETAIL),
  async read() {
    return blockPort(UNAVAILABLE_PORT_NAMES.deviceIdentity, blockedCapability(DEVICE_IDENTITY_DETAIL))
  },
  async rotate() {
    return blockPort(UNAVAILABLE_PORT_NAMES.deviceIdentity, blockedCapability(DEVICE_IDENTITY_DETAIL))
  },
})

/* ── 4. appUpdate：不可用（download / install / 验签 原生句柄未迁）──────────────── */

const APP_UPDATE_DETAIL =
  '应用内更新的原生句柄（下载、校验、交系统安装器、验签）尚未迁到 apps/mobile：更新相关动作一律报「未实现」，绝不假装装上'

/**
 * AppUpdatePort 的「不可用」实现。
 *
 * 为什么不是真实现：`createNativeAppUpdatePort()` 的门禁（渠道白名单 / https / sha256 / 禁降级 /
 * runtimeVersion / 验签）都已就位，缺的是原生句柄：`download()`、`install()` 与验签实现。
 * 那部分不在本切片范围（`src/**` 的实现不动），且没有句柄时谈「更新可用」就是假话。
 *
 * 旧 Fake 的 `apply()` 会真的把「已安装版本」改成候选版本并回 `{ installed: true }`：界面于是
 * 显示「已更新到 x.y.z」，而手机上一个字节都没变。
 *
 * 上游影响（已核对，不是新缺口）：设置页的更新卡片先读 `capability()`，blocked 时显示
 * 「更新已停用 + 原因」；启动闸门走 `createReleaseManifestPort()`，与这里无关。
 *
 * 谁补：Phase 6（原生插件迁移 + 验签公钥注入）。届时应同时补 `downloadProgress` / `cancel()`
 * 的语义（见 `native/README.md`「已知缺口」），而不是顺手塞一个「字节收齐了就算 100%」。
 */
export const createUnavailableAppUpdatePort = (): PlatformPorts['appUpdate'] => ({
  capability: () => blockedCapability(APP_UPDATE_DETAIL),
  async installed() {
    return blockPort(UNAVAILABLE_PORT_NAMES.appUpdate, blockedCapability(APP_UPDATE_DETAIL))
  },
  async check() {
    return blockPort(UNAVAILABLE_PORT_NAMES.appUpdate, blockedCapability(APP_UPDATE_DETAIL))
  },
  async apply() {
    return blockPort(UNAVAILABLE_PORT_NAMES.appUpdate, blockedCapability(APP_UPDATE_DETAIL))
  },
})

/* ── 5. lifecycle：接真实现（RN AppState），连通性如实报「不知道」────────────────── */

/**
 * LifecyclePort 的生产实现：宿主是 RN `AppState`。
 *
 * 为什么这个端口不该降级成 unavailable：它是**真的有实现**的端口 —— `createNativeLifecyclePort()`
 * 已把 `AppState` 宿主接成端口的三个方法（快照 / 立即回调一次 / 退订后不再打扰），语义与 Web 实现
 * 同一份（`lifecyclePortWeb.ts`），没有第二套要各自漂移的行为。
 *
 * 唯一做不到的是**连通性**：本仓没有 `@react-native-community/netinfo`（未安装，且禁止新增原生
 * 依赖），所以不传 `connectivity()`，端口回 `'unknown'` 并自报 `degraded/not-implemented`。
 * 这是如实降级 —— 猜一个「在线」会让上层跳过重连（`lifecyclePort.ts` 的两条硬约束）。
 *
 * `appState` 传 `null`（宿主没有 AppState）时端口自己 blocked，不返回「前台 + 在线」。
 * 谁补 NetInfo：Phase 6（装 `netinfo` 后给这里传 `connectivity`，其余不动）。
 */
export const createProductionLifecyclePort = (
  appState: AppStateHandle | null
): PlatformPorts['lifecycle'] => createNativeLifecyclePort({ appState })

/**
 * 生产装配的唯一入口：`_layout.tsx` 只调这一个函数，不再认识任何具体实现。
 *
 * 加端口时的义务：`PlatformPorts` 加一项 → 这里必须同时加上，并且**只允许**两种落点
 * （真实现 / 明确 unavailable）。第三条「先挂个 Fake 让它跑起来」已经不允许了。
 */
export const createProductionPlatformPorts = (input: {
  readonly appState: AppStateHandle | null
  /** 剪贴板模块的取用方式；省略时动态 `import('expo-clipboard')`（用例注入替身，见 p6d） */
  readonly loadClipboard?: ClipboardModuleLoader
}): PlatformPorts => ({
  lifecycle: createProductionLifecyclePort(input.appState),
  clipboardAudio: createProductionClipboardAudioPort(
    input.loadClipboard === undefined ? {} : { loadClipboard: input.loadClipboard }
  ),
  checkout: createUnavailableCheckoutPort(),
  deviceIdentity: createUnavailableDeviceIdentityPort(),
  appUpdate: createUnavailableAppUpdatePort(),
})

/* ── 6. 复制动作的失败反馈：不许再 `.catch(() => undefined)` ──────────────────────────── */

/**
 * 一次复制动作的失败口径：**失败必须变成一次可见提示**。
 *
 * 为什么这条单独抽出来、而不是留在 `app/index.tsx` 里：Phase 6 之前的写法是
 * `rich.copyText(payload).catch(() => undefined)` —— 用户点复制、端口抛错，界面**一点反应都没有**，
 * 看上去就像成功了（`10-recovery-safety.md §5.8` 的静默失败）。这段判定要能被 `node --test` 钉住，
 * 而 `app/index.tsx` 是 RN 组件、裸 node 拉不起来；所以把「失败 → 通知一次」放在这里，界面只负责
 * 传 `setState` 与现成文案（`translateUntrusted('copyFailed')`），不新造一套 UI。
 *
 * 返回 `true` = 复制真的成功；`false` = 已把失败交给 `notify`（调用方不必再判）。
 */
export const copyTextWithFeedback = async (
  copy: () => Promise<void>,
  notify: (message: string) => void,
  failureMessage: string
): Promise<boolean> => {
  try {
    await copy()
    return true
  } catch {
    notify(failureMessage)
    return false
  }
}
