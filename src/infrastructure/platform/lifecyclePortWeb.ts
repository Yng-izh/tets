/**
 * LifecyclePort 的 Web 实现：包住 `document.visibilityState` + `window` 的 online/offline 事件。
 *
 * 为什么宿主对象要**注入**而不是在模块里直接读全局：
 *   1. 单测（纯 Node）里没有 document，模块一 import 就炸；
 *   2. 一个页面只该有一份订阅源，组合根注入它可以保证「谁订阅、订阅了几份」可数；
 *   3. 宿主没有 document（例如被嵌进 Worker / 服务端预渲染）时，`host: null` 让端口**明确阻断**，
 *      而不是返回「前台在线」这种猜出来的默认值。
 */
import {
  CapabilityError,
  capabilityAvailable,
  capabilityBlocked,
  capabilityDegraded,
  requireCapability,
  type Capability,
} from './capability.js'
import {
  LIFECYCLE_PORT,
  lifecycleSnapshot,
  type AppVisibility,
  type ConnectivityHint,
  type LifecycleListener,
  type LifecyclePort,
  type LifecycleSnapshot,
} from './lifecyclePort.js'

/**
 * 宿主的最小表面（document / window / AppState 都收敛成这三件事）。
 * `subscribe` 只负责「有变化了叫我一下」，具体变的是什么由端口重新读一次 —— 这样原生宿主
 * （AppState 的 nextState、NetInfo 的 isConnected）也能塞进同一个形状，不必为平台改端口。
 */
export type LifecycleHost = {
  visibility(): AppVisibility
  connectivity(): ConnectivityHint
  /** 返回退订函数 */
  subscribe(onChange: () => void): () => void
}

export type WebLifecycleOptions = {
  /** 缺省（undefined）= 用 `browserLifecycleHost()`；显式 `null` = 宿主没有这个能力（阻断） */
  host?: LifecycleHost | null
}

type VisibilityDocument = {
  visibilityState?: string
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

type ConnectivityWindow = {
  addEventListener?: (type: string, listener: () => void) => void
  removeEventListener?: (type: string, listener: () => void) => void
}

/**
 * 浏览器 / WebView 的默认宿主。**没有 document 就返回 null**（明确阻断）。
 *
 * 注意这里不把 `navigator.onLine === true` 当「服务可用」：它只填 `connectivity` 提示字段，
 * 快照里的 `connectivityProvesService` 永远是 false（见 lifecyclePort.ts）。
 */
export const browserLifecycleHost = (): LifecycleHost | null => {
  const doc = (globalThis as { document?: VisibilityDocument }).document
  if (doc === undefined || typeof doc.addEventListener !== 'function') {
    return null
  }
  const win = (globalThis as { window?: ConnectivityWindow }).window
  const nav = (globalThis as { navigator?: { onLine?: boolean } }).navigator
  return {
    visibility: () => (doc.visibilityState === 'visible' ? 'foreground' : 'background'),
    connectivity: () => {
      const onLine = nav?.onLine
      if (typeof onLine !== 'boolean') {
        return 'unknown'
      }
      return onLine ? 'online' : 'offline'
    },
    subscribe: (onChange) => {
      const onVisibility = (): void => onChange()
      doc.addEventListener?.('visibilitychange', onVisibility)
      win?.addEventListener?.('online', onVisibility)
      win?.addEventListener?.('offline', onVisibility)
      return () => {
        doc.removeEventListener?.('visibilitychange', onVisibility)
        win?.removeEventListener?.('online', onVisibility)
        win?.removeEventListener?.('offline', onVisibility)
      }
    },
  }
}

export const createWebLifecyclePort = (options: WebLifecycleOptions = {}): LifecyclePort => {
  const host = options.host === undefined ? browserLifecycleHost() : options.host
  /** 每次现算：宿主的连通性可能在运行中从 unknown 变成有值（原生 NetInfo 首帧） */
  const capability = (): Capability => {
    if (host === null) {
      return capabilityBlocked('missing-bridge', '当前宿主没有 document / AppState，读不到生命周期')
    }
    return host.connectivity() === 'unknown'
      ? capabilityDegraded('not-implemented', '宿主不提供连通性信息，只有前后台可用')
      : capabilityAvailable()
  }
  const read = (target: LifecycleHost): LifecycleSnapshot =>
    lifecycleSnapshot(target.visibility(), target.connectivity())
  /**
   * 取宿主：null 一律抛（不写「有 document 才有值，否则猜一个」的兜底）。
   * 用函数而不是非空断言 `host!`：oxlint 的 typescript/no-non-null-assertion 是 error，
   * 而这里「null 就是不能继续」这件事本身就该由编译器一次说清。
   */
  const requireHost = (): LifecycleHost => {
    if (host === null) {
      throw new CapabilityError(LIFECYCLE_PORT, capability())
    }
    return host
  }
  return {
    capability,
    snapshot() {
      requireCapability(LIFECYCLE_PORT, capability())
      return read(requireHost())
    },
    subscribe(listener: LifecycleListener) {
      requireCapability(LIFECYCLE_PORT, capability())
      const target = requireHost()
      let active = true
      const emit = (): void => {
        // 退订之后宿主仍可能已排队的回调进来；这个开关保证不再打扰订阅方（合同测试覆盖）
        if (active) {
          listener(read(target))
        }
      }
      const unsubscribeHost = target.subscribe(emit)
      // 立即回调一次当前值：订阅方不必自己先 snapshot() 再订阅（两步之间会丢一次变化）
      listener(read(target))
      return () => {
        if (!active) {
          return
        }
        active = false
        unsubscribeHost()
      }
    },
  }
}
