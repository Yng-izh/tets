/**
 * 平台能力端口（D03 / W8-03）：应用版本、平台名、是否原生壳，以及「用 App 内嵌浏览器打开链接」。
 * 末尾另有一节 `AttachmentReaderPort`（为什么第二个端口也在这里，见那一节的注释）。
 *
 * 为什么要有这个文件：`src/components/**` 不许直接 import `@capacitor/core`（ARCH-UI-NO-INFRA）。
 * 改前有两处破坏：`FeedbackDialog` 直接 `Capacitor.isNativePlatform()` 决定导出文案，
 * `AppUpdateField` 直接 `registerPlugin('Browser')` 打开「手动下载」页 —— 组件一旦握住原生桥，
 * 换宿主（纯 Web / Electron）就要改组件，测试也必须整包 mock 原生插件。
 *
 * 现在的分层：组件只认端口（`getRuntimeInfo()`），原生桥只在本文件出现一次；
 * 测试用 `createFakeRuntimeInfo()`，不再关心 `@capacitor/core` 的形状。
 *
 * 探测语义要说清（别读成「静默降级」）：这是**能力探测**，不是数据读写。
 * 宿主里没有 Capacitor（单元测试、纯 Web 构建）时，正确结论就是「不是原生壳」，
 * 于是 `isNative()` 返回 false、`platformName()` 返回 'web' —— 这不是把错误吞掉，
 * 而是这条探测的答案本身。需要失败关闭的是数据传输（见 `AttachmentReaderPort` 的注释）。
 */
import * as capacitor from '@capacitor/core'
import { loadFile } from '../chat/db.js'

/** 平台名：只关心「是不是原生壳、是哪一个」，其余一律归到 other，不编造平台 */
export type PlatformName = 'web' | 'android' | 'ios' | 'other'

export type RuntimeInfoErrorKind = 'unavailable'

export class RuntimeInfoError extends Error {
  readonly kind: RuntimeInfoErrorKind

  constructor(kind: RuntimeInfoErrorKind, message: string, cause?: unknown) {
    // 与 SecureStoreError / FilePortError 同：`super(message, { cause })` 是较新引擎的写法，老 WebView 会丢 cause
    super(message)
    if (cause !== undefined) {
      ;(this as { cause?: unknown }).cause = cause
    }
    this.name = 'RuntimeInfoError'
    this.kind = kind
  }
}

export interface RuntimeInfoPort {
  /** 应用版本号（构建期注入；没注入就空串，绝不编一个 0.0.0 给用户看） */
  appVersion(): string
  platformName(): PlatformName
  /** 是否跑在原生壳里（WebView + Capacitor 桥） */
  isNative(): boolean
  /**
   * 用 App 内嵌浏览器打开链接；宿主打不开就抛 `RuntimeInfoError('unavailable')`。
   * **不**在这里退化成 `location` 跳转：那会把设置界面整页换掉（#331 / #412 的老问题）。
   */
  openInAppBrowser(url: string): Promise<void>
}

/** 构建期注入的版本号（vite define）。未注入时返回空串 */
export const buildAppVersion = (): string =>
  typeof __APP_VERSION__ === 'undefined' ? '' : __APP_VERSION__

const toPlatformName = (platform: string): PlatformName =>
  platform === 'android' || platform === 'ios' ? platform : platform === 'web' ? 'web' : 'other'

/**
 * 只声明本文件真正调用的两个探测方法，并按「可能不存在」处理：
 * 测试替身（如 `tests/fixtures/url-import-stubs/capacitor.mjs`）只导出 `Capacitor` + `CapacitorHttp`，
 * 少一个 `registerPlugin` 就让整包构建报 `export … was not found` 是不划算的 ——
 * 所以这里用命名空间导入 + 运行时判空，而不是具名导入后直接用。
 */
type CapacitorProbe = {
  Capacitor?: {
    isNativePlatform?: () => boolean
    getPlatform?: () => string
  }
  registerPlugin?: (name: string) => unknown
}

const coreOf = (): CapacitorProbe => capacitor as unknown as CapacitorProbe

/** 只在原生壳里用到的 `@capacitor/browser` 形态（`presentationStyle` 见 #331 的弹层约定） */
interface NativeBrowserPlugin {
  open(options: { url: string; presentationStyle?: string }): Promise<void>
}

/** 插件句柄只取一次：`registerPlugin` 每次调用都会新建代理，没必要在每次点击时重建 */
let browserPlugin: NativeBrowserPlugin | undefined

const browserPluginOf = (): NativeBrowserPlugin => {
  if (browserPlugin) {
    return browserPlugin
  }
  const register = coreOf().registerPlugin
  if (typeof register !== 'function') {
    throw new RuntimeInfoError('unavailable', '@capacitor/core 没有 registerPlugin：宿主没有原生桥')
  }
  browserPlugin = register('Browser') as NativeBrowserPlugin
  return browserPlugin
}

const assertUrl = (url: unknown): string => {
  if (typeof url !== 'string' || url === '') {
    throw new RuntimeInfoError('unavailable', 'in-app browser: url 必须是非空字符串')
  }
  return url
}

/**
 * 原生壳实现。
 *
 * 为什么仍是 `registerPlugin('Browser')` 而不是 `import('@capacitor/browser')`：
 * 那个包的 web 实现 `extends WebPlugin`，会把 `WebPlugin`（`@capacitor/core` 的导出）拉进打包图，
 * 而域10 / #373 的 harness 用 `tests/fixtures/<域>/capacitor-mock.ts` 顶替 `@capacitor/core`
 * （只给 Capacitor / registerPlugin / CapacitorHttp），一旦进图就是构建期
 * `export 'WebPlugin' was not found`，整批集成用例红。`registerPlugin('Browser')` 与官方 wrapper
 * 内部做的事一样（`android/capacitor.settings.gradle` 已 include `:capacitor-browser`），
 * 但不需要把 web 实现打进产物；网页预览下这个入口根本不会渲染（组件按 `isNative()` 分支）。
 */
export const createNativeRuntimeInfo = (options: { appVersion?: string } = {}): RuntimeInfoPort => {
  const version = options.appVersion ?? buildAppVersion()
  return {
    appVersion: () => version,
    platformName: () => {
      const getPlatform = coreOf().Capacitor?.getPlatform
      return typeof getPlatform === 'function' ? toPlatformName(getPlatform()) : 'other'
    },
    isNative: () => true,
    openInAppBrowser: async (rawUrl) => {
      const url = assertUrl(rawUrl)
      try {
        await browserPluginOf().open({ url, presentationStyle: 'popover' })
      } catch (error) {
        throw new RuntimeInfoError('unavailable', 'in-app browser 打不开', error)
      }
    },
  }
}

/** 宿主是否还有 `window.open`：没有就返回 false，由调用方决定报错（不在端口里假装成功） */
const openInNewTab = (url: string): boolean => {
  const host = (globalThis as { open?: (url: string, target?: string, features?: string) => unknown })
    .open
  if (typeof host !== 'function') {
    return false
  }
  host.call(globalThis, url, '_blank', 'noreferrer')
  return true
}

/**
 * 网页实现。手动下载入口在网页分支渲染成 `<a href>`（组件自己分流），
 * 走到这里只说明有人把原生分支的调用搬到网页上了 —— 那就明确报 unavailable，而不是当没发生。
 */
export const createWebRuntimeInfo = (options: { appVersion?: string } = {}): RuntimeInfoPort => {
  const version = options.appVersion ?? buildAppVersion()
  return {
    appVersion: () => version,
    platformName: () => 'web',
    isNative: () => false,
    openInAppBrowser: async (rawUrl) => {
      const url = assertUrl(rawUrl)
      if (!openInNewTab(url)) {
        throw new RuntimeInfoError('unavailable', '当前宿主没有 window.open')
      }
    },
  }
}

/** 按宿主自动选实现：有原生桥走原生，否则网页（见文件头「探测语义」） */
export const createRuntimeInfo = (): RuntimeInfoPort => {
  const probe = coreOf().Capacitor
  const native =
    typeof probe?.isNativePlatform === 'function' && probe.isNativePlatform() === true
  return native ? createNativeRuntimeInfo() : createWebRuntimeInfo()
}

export type FakeRuntimeInfoOptions = {
  appVersion?: string
  platformName?: PlatformName
  native?: boolean
  /** 记录到的 url 之外还想做的事（例如模拟打不开） */
  open?: (url: string) => Promise<void>
}

export type FakeRuntimeInfo = RuntimeInfoPort & {
  /** 假实现记下来的「打开过哪些链接」，用例据此断言入口真的被点到了 */
  opened: string[]
}

/**
 * 测试/其它宿主的替身：`isNative` 由 `native` 或平台名推导 —— 平台名是 android/ios 却说不是原生壳，
 * 在真实实现里根本不可能出现，替身也不允许造出这种自相矛盾的状态。
 */
export const createFakeRuntimeInfo = (options: FakeRuntimeInfoOptions = {}): FakeRuntimeInfo => {
  const opened: string[] = []
  const platformName = options.platformName ?? (options.native ? 'android' : 'web')
  // 平台名是 android/ios 就一定是原生壳：这里用「或」而不是取 options.native，
  // 免得替身造出「iOS 上的网页版」这种真实实现里不存在的状态，把用例骗绿
  const native = options.native === true || platformName === 'android' || platformName === 'ios'
  return {
    opened,
    appVersion: () => options.appVersion ?? '',
    platformName: () => platformName,
    isNative: () => native,
    openInAppBrowser: async (rawUrl) => {
      const url = assertUrl(rawUrl)
      opened.push(url)
      await options.open?.(url)
    },
  }
}

/**
 * 当前生效的端口。**首次调用时才探测宿主**：模块加载阶段碰原生桥会让
 * 「只想引一个类型」的文件也被迫 mock 插件（`appUpdate.ts` 在模块顶层 registerPlugin 的历史坑）。
 */
let runtimeInfo: RuntimeInfoPort | undefined

export const getRuntimeInfo = (): RuntimeInfoPort => (runtimeInfo ??= createRuntimeInfo())

/** 换实现；传 `undefined` 恢复自动探测（测试收尾用，避免跨文件串味） */
export const configureRuntimeInfo = (next?: RuntimeInfoPort): void => {
  runtimeInfo = next
}

// ───────────────────────── AttachmentReaderPort ─────────────────────────
/**
 * 附件原件读取端口（W8-03 第二步）：`MessageFile` 以前直接 `loadFile` 读 IndexedDB
 * （`src/services/chat/db.ts`），于是「UI 直连 DB 仓库」的豁免条目只能挂着。
 *
 * 为什么这个端口也放在本文件：本工作包的 write scope 只批了这一个新文件（见 `.wp-task.md`），
 * 另开 `attachmentReaderPort.ts` 会越过包边界。分组已经按「将来可整段搬走」写好 ——
 * 搬走时只改 import 路径，不动实现与导出名。
 *
 * 失败语义与探测端口相反：这里读的是用户数据，实现层**不允许**把异常吞成「没有原件」
 * （`read` 只在「确实没有原件」时给 undefined，例如导入的文档附件只有元数据）；
 * 存储层真出错时让 Promise 拒绝，由调用方决定怎么展示，绝不伪成功。
 */
export interface AttachmentReaderPort {
  read(id: string): Promise<Blob | undefined>
}

/** 默认实现：包一层 `chat/db.ts` 的 `loadFile`（与 `store.ts` 持有 repository 的现状一致） */
export const createDbAttachmentReader = (
  load: (id: string) => Promise<Blob | undefined> = loadFile
): AttachmentReaderPort => ({ read: (id) => load(id) })

let attachmentReader: AttachmentReaderPort | undefined

export const getAttachmentReader = (): AttachmentReaderPort =>
  (attachmentReader ??= createDbAttachmentReader())

export const configureAttachmentReader = (next?: AttachmentReaderPort): void => {
  attachmentReader = next
}
