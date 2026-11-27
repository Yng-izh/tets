/**
 * LifecyclePort + 渲染进程崩溃守卫上报口的 Android 原生适配器（W11-04）。
 *
 * 两件事，合在一个文件里是因为它们回答的是同一个问题：**渲染进程死了 / 睡着了，谁还记得**。
 *
 * ## 1. AppState 前后台
 *
 * 端口实现**复用** `lifecyclePortWeb.ts` 的 `createWebLifecyclePort`，只把宿主（document）
 * 换成 `AppState`。这不是「原生也用 Web 实现」的偷懒：`lifecyclePort.ts` 的合同里
 * 快照、立即回调一次、退订后不再打扰、`connectivityProvesService` 恒 false 这些语义
 * **只该有一份**，平台差异只在「怎么读当前值 / 怎么订阅」。为此在原生侧重写一遍，唯一的产出
 * 就是两份会各自漂移的行为。
 *
 * 连通性：本仓**没有** NetInfo（`@react-native-community/netinfo` 未安装，也不许新装），
 * 所以缺省 `connectivity()` 回 `'unknown'` → 端口如实报 `degraded/not-implemented`
 * （前后台可用、连通性不知道）。**不猜 online**：猜出来的「在线」会让上层跳过重连。
 *
 * ## 2. 渲染进程崩溃守卫的上报口
 *
 * 旧实现分两半：`RenderProcessGoneGuard.java`（决策：无论发生什么都必须 `return true`，
 * 否则系统直接杀掉宿主进程）+ `RenderProcessEventStore.java`（落盘到 SharedPreferences），
 * JS 侧 `diagnostics/collector.ts` 再读回来补记一条诊断（进程一死，渲染进程里的日志缓冲就没了）。
 *
 * 这里迁的是**上报口**：`renderProcessEvents()` → 一批结构化事件 + 一条时间水位线判重。
 * 守卫的决策逻辑（必须 return true、重入不重复重建）留在原生侧 —— 它没有 JS 能做的部分，
 * 搬过来只会在崩溃路径上多一次跨语言跳转（那正是最不该出岔子的路径）。
 *
 * 水位线**注入**而不是读 localStorage：`collector.ts` 现在用的是 localStorage 的
 * `chat-demo:render-process-events-seen-at`，那是 Web 存储；端口层不该假设宿主有它。
 */
import {
  capabilityAvailable,
  capabilityBlocked,
  requireCapability,
  type Capability,
} from '../capability.js'
import type { AppVisibility, ConnectivityHint, LifecyclePort } from '../lifecyclePort.js'
import { createWebLifecyclePort, type LifecycleHost } from '../lifecyclePortWeb.js'

/** 崩溃上报口在能力错误里的端口名（不是 `LifecyclePort`，别混用同一个字符串） */
export const RENDER_PROCESS_REPORT_PORT = 'renderProcessGuard'

/** React Native `AppState` 的最小形状（`currentState` + `change` 事件） */
export type AppStateHandle = {
  currentState?(): unknown
  addListener?(event: 'change', listener: (state: unknown) => void): unknown
}

/**
 * `AppState` 状态 → 端口可见性。
 *
 * `active` 才是前台；`background` / `inactive` / 认不出来的值**一律按后台**。
 * 方向是刻意选的：把「不知道」当后台，最多是少跑一次前台重活（可恢复）；
 * 当后台才是保守值，而当「前台」会让后台的 WebView 去抢网络 / 抢定时器。
 */
const toVisibility = (state: unknown): AppVisibility => (state === 'active' ? 'foreground' : 'background')

/** 退订：RN 新版本回 `{ remove() }`，老版本回函数，两种都接 */
const removeSubscription = (subscription: unknown): void => {
  if (typeof subscription === 'function') {
    subscription()
    return
  }
  if (subscription !== null && typeof subscription === 'object') {
    const remove = (subscription as { remove?: unknown }).remove
    if (typeof remove === 'function') {
      remove.call(subscription)
    }
  }
}

/**
 * 把 `AppState` 包成端口的宿主。
 *
 * 返回 null 的条件只有一条：句柄不给 `currentState()` —— 那意味着「读不到当前前后台」，
 * 端口据此 blocked，而不是返回一个猜出来的「前台在线」。
 */
export const appStateLifecycleHost = (
  appState: AppStateHandle | null,
  connectivity: () => ConnectivityHint = () => 'unknown'
): LifecycleHost | null => {
  if (appState === null || typeof appState.currentState !== 'function') {
    return null
  }
  return {
    visibility: () => toVisibility(appState.currentState?.()),
    connectivity,
    subscribe: (onChange) => {
      const addListener = appState.addListener
      if (addListener === undefined) {
        // 只读宿主（能读当前值、没有事件）：订阅立即返回一个空退订，快照仍可用。
        return () => {}
      }
      const subscription = addListener.call(appState, 'change', () => {
        onChange()
      })
      return () => {
        removeSubscription(subscription)
      }
    },
  }
}

export type NativeLifecycleOptions = {
  /** null = 没有 AppState（端口 blocked） */
  appState: AppStateHandle | null
  /** 连通性来源（NetInfo 未安装时不要传，缺省就是 'unknown'） */
  connectivity?: () => ConnectivityHint
}

export const createNativeLifecyclePort = (options: NativeLifecycleOptions): LifecyclePort =>
  createWebLifecyclePort({ host: appStateLifecycleHost(options.appState, options.connectivity) })

/** 旧 `RenderProcessGoneGuard` 的四个事件名（诊断里按这几个名字解读） */
export const RENDER_PROCESS_EVENT_NAMES: readonly string[] = [
  'webview_render_process_crashed',
  'webview_render_process_killed',
  'webview_render_process_gone_ignored',
  'webview_render_process_rebuild_failed',
]

export type RenderProcessGuardModule = {
  /** 旧 `DiagnosticsDevice.renderProcessEvents`：`{ events: [...], source }` */
  renderProcessEvents?(): Promise<unknown>
  /** 清空已落盘事件（旧插件不暴露；有的话上报后可清） */
  clear?(): Promise<unknown>
}

/** 一条上报事件。`at` 是原生侧写盘的时间戳（毫秒），判重靠它 */
export type RenderProcessEvent = {
  readonly at: number
  readonly event: string
  readonly didCrash: boolean
  readonly detail: string
}

/** 水位线：已消费到的时间戳。注入而不是读 localStorage（见文件头） */
export type RenderProcessWatermark = {
  read(): number
  write(value: number): void
}

export type NativeRenderProcessReporterOptions = {
  module: RenderProcessGuardModule | null
  watermark?: RenderProcessWatermark | null
}

export type RenderProcessDrain = {
  /** 水位线之后的新事件（按原生给的顺序） */
  readonly events: readonly RenderProcessEvent[]
  /** 形状不合格被丢弃的条数：**要看得到**，否则「守卫记录了但一条都没上报」会静默 */
  readonly dropped: number
}

/** 上报口读到的东西无法解释（不是 `{ events: [...] }`）：这是故障，不是「没有事件」 */
export class RenderProcessReportError extends Error {
  readonly kind = 'unreadable' as const

  constructor(message: string) {
    super(message)
    this.name = 'RenderProcessReportError'
  }
}

/** 单条事件的形状校验：`at` 必须是正的有限数，否则无法参与水位线判重，只能丢 */
const eventOf = (raw: unknown): RenderProcessEvent | null => {
  if (raw === null || typeof raw !== 'object') {
    return null
  }
  const record = raw as Record<string, unknown>
  const at = typeof record.at === 'number' ? record.at : Number.NaN
  if (!Number.isFinite(at) || at <= 0) {
    return null
  }
  return {
    at,
    event: typeof record.event === 'string' && record.event !== '' ? record.event : 'unknown',
    didCrash: record.didCrash === true,
    detail: typeof record.detail === 'string' ? record.detail : '',
  }
}

export type NativeRenderProcessReporter = {
  capability(): Capability
  /** 拉一次新事件（水位线之后），并把水位线推到最新。形状整体不认识时**抛错** */
  drain(): Promise<RenderProcessDrain>
}

export const createNativeRenderProcessReporter = (
  options: NativeRenderProcessReporterOptions
): NativeRenderProcessReporter => {
  const module = options.module
  const watermark = options.watermark ?? null
  const capability = (): Capability =>
    module === null || typeof module.renderProcessEvents !== 'function'
      ? capabilityBlocked(
          'missing-bridge',
          '没有注入渲染进程事件读取口（renderProcessEvents）：守卫在原生侧照常接管，但 JS 侧看不到记录'
        )
      : capabilityAvailable('渲染进程事件来自原生落盘（RenderProcessEventStore）')
  return {
    capability,
    async drain(): Promise<RenderProcessDrain> {
      requireCapability(RENDER_PROCESS_REPORT_PORT, capability())
      if (module === null || module.renderProcessEvents === undefined) {
        // 走不到（capability 已挡）
        throw new RenderProcessReportError('没有注入渲染进程事件读取口')
      }
      const raw = await module.renderProcessEvents()
      const eventsField = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>).events : undefined
      if (!Array.isArray(eventsField)) {
        // 「读回来不是那个形状」不等于「没有事件」：前者是接线坏了，必须报出来
        throw new RenderProcessReportError('原生 renderProcessEvents() 没有回 { events: [...] }：无法解读')
      }
      let dropped = 0
      const parsed: RenderProcessEvent[] = []
      for (const item of eventsField) {
        const event = eventOf(item)
        if (event === null) {
          dropped += 1
          continue
        }
        parsed.push(event)
      }
      const seen = watermark === null ? 0 : watermark.read()
      const events = parsed.filter((event) => event.at > seen)
      if (events.length > 0) {
        const latest = events.reduce((max, event) => Math.max(max, event.at), seen)
        if (watermark !== null && latest > seen) {
          watermark.write(latest)
        }
      }
      return { events, dropped }
    },
  }
}
