/**
 * LifecyclePort —— 应用生命周期与连通性提示的统一端口（11 §6「Lifecycle / Connectivity」）。
 *
 * 为什么单开一个端口：旧代码里「页面是否可见 / 有没有网」散在各处各写一套
 * `document.visibilityState` 与 `navigator.onLine`。换成原生宿主（AppState / NetInfo）时，
 * 每个调用点都要再改一次，而且没人能回答「现在到底订阅了几份」。
 *
 * 两条硬约束，本文件用**类型**而不是注释钉住：
 * 1. **网络标志不是服务可用**（11 §6）：`connectivity` 只是提示，`connectivityProvesService`
 *    是恒为 `false` 的字面量类型；探活只能走 `src/services/net/probe.ts` 的 NetProbe。
 *    本端口不提供 `isServerReachable()` 之类的方法 —— 合同测试会枚举端口的方法名，多一个就红。
 * 2. **能力缺失即阻断**：宿主没有 document（非浏览器 / WebView，或组合根没注入）时，
 *    `snapshot()` 与 `subscribe()` 抛 `CapabilityError`，绝不返回「前台 + 在线」这种猜出来的默认值。
 */
import type { Capability } from './capability.js'

/** 可见性只分两档：前台 + 后台。原生 AppState 的 `inactive`（来电、控制中心）按后台处理 */
export type AppVisibility = 'foreground' | 'background'

/** 连通性提示。`unknown` 表示宿主没给这个信息（不是「离线」） */
export type ConnectivityHint = 'online' | 'offline' | 'unknown'

export type LifecycleSnapshot = {
  readonly visibility: AppVisibility
  readonly connectivity: ConnectivityHint
  /**
   * 恒为 false：本端口的连通性**不能**用来断言服务可用。
   * 写成字面量类型而不是 boolean，是为了让 `if (snapshot.connectivityProvesService)` 直接类型报错。
   */
  readonly connectivityProvesService: false
}

export type LifecycleListener = (snapshot: LifecycleSnapshot) => void

export interface LifecyclePort {
  capability(): Capability
  /** 能力 blocked 时抛 CapabilityError（不返回默认值） */
  snapshot(): LifecycleSnapshot
  /** 订阅：**立即**回调一次当前快照，之后每次变化再回调。返回退订函数，退订后不再回调任何一次 */
  subscribe(listener: LifecycleListener): () => void
}

/** 端口名：错误与诊断里用它，不要在各处写字符串字面量 */
export const LIFECYCLE_PORT = 'lifecyclePort'

/**
 * 构造快照的唯一入口。
 *
 * 为什么不让适配器各自拼对象：`connectivityProvesService` 必须恒为 false。只要有一处适配器忘了
 * 写或写了 true，上层就可能把「有网」当「服务通」。收口到这一个构造函数，忘不了。
 */
export const lifecycleSnapshot = (
  visibility: AppVisibility,
  connectivity: ConnectivityHint
): LifecycleSnapshot => ({ visibility, connectivity, connectivityProvesService: false })

/** 端口对象上允许出现的方法名（合同测试据此拒绝「凭网络标志断言服务可用」的新方法） */
export const LIFECYCLE_PORT_METHODS: readonly string[] = ['capability', 'snapshot', 'subscribe']
