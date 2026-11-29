/**
 * 设置偏好的**进程级外部 store**（追踪线 A 主项）。
 *
 * 为什么必须抽出来：`useSettingsRouteModel()` 被主页（`/settings`）与 6 个子页
 * （`/settings/{general,account,appearance,voice,data,announce}`）各自调用，而它原先是
 * `useReducer(reduceSettings, undefined, () => createSettingsState())` —— 每一次调用都是一份
 * **独立的内存状态**。于是真机上出现过这样的事实：
 *   · 主页点「外观」→ 进 `/settings/appearance`，子页看到的是另一份 `theme`（还是 `system`）；
 *   · 在子页点「深色」→ 回主页，主页那份 `theme` 没变，于是界面上看起来「又变回去了」。
 * 这不是渲染 bug，是「装配被复制了 7 份」。偏好是**一台设备一份**的事实，承载它的东西也就
 * 只能是进程级单例，不能是某个路由页的局部 state。
 *
 * 承载方式：仓库的 `apps/mobile/package.json` 已经依赖 `zustand@^5.1.0`，所以用 zustand 的
 * `create`（自带 `useSyncExternalStore` 订阅，React 19 下无需额外胶水）。**reducer 语义一字未改**：
 * 状态迁移仍然只走 `settingsViewModel.reduceSettings`，夹取（30–60ms）、`clampedFrom` 留痕、
 * `navigationIntent` 全部照旧；本文件只把「谁持有 state」从 React 组件搬到模块作用域。
 *
 * 落盘：`apps/mobile/src/shell/adapters/settingsDeps.ts` 早就把 F13 的键值端口接到了真实介质
 * （`createSqlSettingsStore` → SQLite 的 `settings` 表；`createStorageSettingsStore` → 键值介质），
 * 装配后从容器 `ports.features.settings.store` 拿得到。所以这里接上「写入落盘 + 冷启动读回」：
 *   · `attachSettingsPersistence(port)` —— 订阅 store，`theme` / `streamFlushMs` 一变就写；
 *   · 同一次调用里读回上次的值（只在端口第一次成功读到东西时做一次，读不到就保持缺省）；
 *   · `resetSettingsToDefault()` —— 恢复默认时**删键**而不是把缺省值写回（F10 的口径：
 *     写回缺省等于「用户显式选了缺省」，键集合只会越滚越大）。
 * 没有端口（容器还没装配完 / 独立挂载页面）时退化为纯进程内单例：跨路由共享仍然成立，
 * 跨冷启动则在报告里如实标注「未落盘」。
 */
import { create } from 'zustand'

import { setThemePreference } from '../../../../../packages/ui-native/src/theme/themePreference.js'

import type { SettingsEvent, SettingsState, ThemePreference } from './settingsViewModel.js'
import { createSettingsState, reduceSettings } from './settingsViewModel.js'

/**
 * 两个键名。`SettingKey` 在 F13 里就是 `string`（`src/features/settings/domain/settingRecord.ts`），
 * 所以这里不需要往内核里加类型；键名带 `settings.` 前缀，与其它模块的键不撞。
 */
export const SETTINGS_THEME_KEY = 'settings.preference.theme'
export const SETTINGS_STREAM_FLUSH_KEY = 'settings.preference.streamFlushMs'

/**
 * 落盘端口的**结构**形状，与 `src/features/settings/ports` 的 `SettingsStorePort`
 * （`read` / `write` / `erase`）逐项兼容。写成结构类型而不是 import 内核类型：
 * presentation 侧只认识「我要什么」，`erase` 故意留成可选（只做读写的介质也能用）。
 */
export interface SettingsPreferencePort {
  read(key: string): Promise<string | null>
  write(key: string, raw: string): Promise<void>
  erase?(key: string): Promise<void>
}

interface SettingsStoreShape {
  readonly state: SettingsState
  readonly dispatch: (event: SettingsEvent) => void
}

/** 唯一的进程级实例：主页与 6 个子页订阅的都是这一份。 */
export const useSettingsStore = create<SettingsStoreShape>((set) => ({
  state: createSettingsState(),
  dispatch: (event) => {
    set((prev) => ({ state: reduceSettings(prev.state, event) }))
  },
}))

/**
 * 偏好 → 主题：`theme`（跟随系统 / 浅色 / 深色）一变（用户点选、冷启动读回、恢复默认）就同步给
 * `ui-native` 的主题偏好 store，`useTokens()` 因此真的换色板。此前 `useTokens` 只读系统方案，
 * 外观页的三选卡只改了这里的状态，界面不变。模块级订阅 + 立即同步一次当前值。
 */
setThemePreference(useSettingsStore.getState().state.theme)
useSettingsStore.subscribe((next, prev) => {
  if (next.state.theme !== prev.state.theme) {
    setThemePreference(next.state.theme)
  }
})

/** 非 hook 取值（持久化 / 自检用）：拿到的是当前快照，不是副本。 */
export const settingsStateNow = (): SettingsState => useSettingsStore.getState().state

/** 非 hook 派发（危险动作回调、持久化读回都走它）。 */
export const dispatchSettings = (event: SettingsEvent): void => {
  useSettingsStore.getState().dispatch(event)
}

/* ── 落盘（可选）───────────────────────────────────────────────────────────── */

const isThemePreference = (raw: string): raw is ThemePreference =>
  raw === 'system' || raw === 'light' || raw === 'dark'

/** 已经订阅的端口：容器每次启动是同一个对象，换端口（独立挂载 / 测试）时重订一次。 */
let boundPort: SettingsPreferencePort | null = null
/** 已经成功读回过的端口：同一个端口只读回一次，避免每次路由挂载都覆盖用户刚改的值。 */
let hydratedPort: SettingsPreferencePort | null = null
let unsubscribePersistence: (() => void) | null = null
/**
 * 「这次状态变化不是用户改的」——读回事实、恢复默认都在这面旗子下跑。
 * 不设它的话，冷启动读回会立刻把读到的值再写一遍（无意义写入），
 * 「恢复默认」会立刻把缺省值写回存储（正好是 F10 明令禁止的那件事）。
 */
let suppressPersistence = false
/** 最近一次写/删失败的原因；null = 没失败过。失败不打断界面，但留痕供报告与诊断读。 */
let lastPersistenceError: string | null = null

/** 落盘失败的原因（`null` = 没失败过）。 */
export const settingsPersistenceError = (): string | null => lastPersistenceError

const describeError = (error: unknown): string =>
  error instanceof Error && error.message.trim() !== '' ? error.message.trim() : String(error)

const writeQuietly = (port: SettingsPreferencePort, key: string, raw: string): void => {
  void port.write(key, raw).catch((error: unknown) => {
    lastPersistenceError = describeError(error)
  })
}

const subscribePersistence = (port: SettingsPreferencePort): (() => void) =>
  useSettingsStore.subscribe((next, prev) => {
    if (suppressPersistence || boundPort !== port) {
      return
    }
    if (next.state.theme !== prev.state.theme) {
      writeQuietly(port, SETTINGS_THEME_KEY, next.state.theme)
    }
    if (next.state.streamFlushMs !== prev.state.streamFlushMs) {
      writeQuietly(port, SETTINGS_STREAM_FLUSH_KEY, String(next.state.streamFlushMs))
    }
  })

/**
 * 冷启动读回。三种失败都必须**保持缺省**，绝不编值：
 *   · 端口读抛错 → 不认这次读回，下次挂载重试；
 *   · 值为空 → 用户没设过，保持缺省（缺省 ≠ 显式值，F10 的第一条纪律）；
 *   · 值解不出来（主题不是三档之一 / 毫秒数不是有限数）→ 同样保持缺省，不猜。
 */
const hydrateOnce = async (port: SettingsPreferencePort): Promise<void> => {
  if (hydratedPort === port) {
    return
  }
  let themeRaw: string | null
  let streamRaw: string | null
  try {
    ;[themeRaw, streamRaw] = await Promise.all([
      port.read(SETTINGS_THEME_KEY),
      port.read(SETTINGS_STREAM_FLUSH_KEY),
    ])
  } catch (error: unknown) {
    lastPersistenceError = describeError(error)
    return
  }
  hydratedPort = port
  suppressPersistence = true
  try {
    if (themeRaw !== null && isThemePreference(themeRaw)) {
      dispatchSettings({ type: 'setTheme', theme: themeRaw })
    }
    if (streamRaw !== null) {
      const value = Number(streamRaw)
      if (Number.isFinite(value)) {
        // 夹取交给 reducer：落盘里存的是历史值（比如手改过存储），越界也要按 30–60ms 收口
        dispatchSettings({ type: 'setStreamFlushMs', value })
      }
    }
  } finally {
    suppressPersistence = false
  }
}

/**
 * 接上落盘端口：订阅变更 + 读回上次的值。
 *
 * 幂等：同一个端口重复调用只订一次、只读回一次（路由每次挂载都会调一遍，不能因此多写一轮）。
 * `port` 为空 = 没有可用的键值端口（容器未装配），此时只保留进程内状态。
 */
export const attachSettingsPersistence = async (
  port: SettingsPreferencePort | null | undefined,
): Promise<void> => {
  if (port === null || port === undefined) {
    return
  }
  if (boundPort !== port) {
    if (unsubscribePersistence !== null) {
      unsubscribePersistence()
    }
    boundPort = port
    unsubscribePersistence = subscribePersistence(port)
  }
  await hydrateOnce(port)
}

/**
 * 恢复默认：状态回缺省 + **删掉落盘的键**。
 *
 * 顺序有意义：先删键再回状态的话，回状态那一步会在订阅者里把缺省值又写回去。
 * 所以这里把「回状态」放在 `suppressPersistence` 里，再从存储里 delete 两个键。
 */
export const resetSettingsToDefault = async (): Promise<void> => {
  const port = boundPort
  suppressPersistence = true
  try {
    dispatchSettings({ type: 'reset' })
  } finally {
    suppressPersistence = false
  }
  if (port === null || typeof port.erase !== 'function') {
    return
  }
  try {
    await port.erase(SETTINGS_THEME_KEY)
    await port.erase(SETTINGS_STREAM_FLUSH_KEY)
  } catch (error: unknown) {
    // 删键失败要留痕：否则「恢复默认」看起来成功，下次冷启动偏好又回来了
    lastPersistenceError = describeError(error)
  }
}
