/**
 * SettingsScreen 的 ViewModel：纯函数 `(state, event) -> state`。
 *
 * 只收「本包需要守住的那几条设置」：流式刷新节奏（必须被夹在 30–60ms）、外观主题、
 * 以及数据保护入口的跳转意图。其它设置项（模型、Key、诊断）属各自 feature 包，不在这里造第二份。
 *
 * 为什么把 `streamFlushMs` 的夹取放在 VM：这是**跨端性能契约**（11 §7.2 的 30–60ms），
 * 允许自由填就等于允许把聊天页拖到掉帧。越界不是"报错后不动"而是**夹取到最近的合法值**，
 * 因为这是本地偏好项，用户没有数据损失风险；但越界事实要留痕（clampedFrom）——
 * 静默夹取会让人以为设置生效了。
 *
 * 窗口常量从 chat 的 ViewModel 引进来（那里是唯一真源），不在本文件复制一份：
 * 两份常量迟早会分叉，而分叉之后"设置页显示 25ms、聊天页按 30ms 跑"这种问题无法当场发现。
 */

import { STREAM_FLUSH_MAX_MS, STREAM_FLUSH_MIN_MS } from '../chat/chatViewModel.js'

export const STREAM_FLUSH_DEFAULT_MS = 40

export type ThemePreference = 'system' | 'light' | 'dark'

export interface SettingsState {
  readonly theme: ThemePreference
  readonly streamFlushMs: number
  /** 上一次被夹取前的原始值；null = 没有发生夹取 */
  readonly clampedFrom: number | null
  readonly sections: readonly SettingsSectionId[]
  /** 数据保护入口的跳转意图（由 shell 消费；VM 不执行导航） */
  readonly navigationIntent: 'dataProtection' | null
}

export type SettingsSectionId = 'chat' | 'appearance' | 'dataProtection'

export type SettingsEvent =
  | { readonly type: 'setTheme'; readonly theme: ThemePreference }
  | { readonly type: 'setStreamFlushMs'; readonly value: number }
  | { readonly type: 'openDataProtection' }
  | { readonly type: 'navigationHandled' }
  | { readonly type: 'reset' }

export const createSettingsState = (overrides: Partial<SettingsState> = {}): SettingsState => ({
  theme: 'system',
  streamFlushMs: STREAM_FLUSH_DEFAULT_MS,
  clampedFrom: null,
  sections: ['chat', 'appearance', 'dataProtection'],
  navigationIntent: null,
  ...overrides,
})

/** 夹取到 [MIN, MAX]；NaN / 非整数也走这里（非整数按四舍五入，NaN 回落默认值） */
export const clampFlushMs = (value: number): number => {
  if (!Number.isFinite(value)) {
    return STREAM_FLUSH_DEFAULT_MS
  }
  const rounded = Math.round(value)
  if (rounded < STREAM_FLUSH_MIN_MS) {
    return STREAM_FLUSH_MIN_MS
  }
  if (rounded > STREAM_FLUSH_MAX_MS) {
    return STREAM_FLUSH_MAX_MS
  }
  return rounded
}

export const reduceSettings = (state: SettingsState, event: SettingsEvent): SettingsState => {
  switch (event.type) {
    case 'setTheme': {
      return { ...state, theme: event.theme }
    }

    case 'setStreamFlushMs': {
      const clamped = clampFlushMs(event.value)
      const requested = Number.isFinite(event.value) ? Math.round(event.value) : null
      return {
        ...state,
        streamFlushMs: clamped,
        // 只有"确实想设成另一个值"才提示夹取；NaN/垃圾输入不算（那是输入错误，不是夹取）
        clampedFrom: requested !== null && requested !== clamped ? event.value : null,
      }
    }

    case 'openDataProtection': {
      return { ...state, navigationIntent: 'dataProtection' }
    }

    case 'navigationHandled': {
      return { ...state, navigationIntent: null }
    }

    case 'reset': {
      return createSettingsState()
    }

    default:
      return state
  }
}

export interface SettingsRowView {
  readonly id: string
  readonly labelKey: string
  readonly valueKey: string
  readonly tone: 'danger' | 'warning' | 'ok'
}

export interface SettingsScreenView {
  readonly theme: ThemePreference
  readonly streamFlushMs: number
  readonly rows: readonly SettingsRowView[]
  /** 夹取提示：让用户知道"你要的值不是生效值" */
  readonly clampNoticeKey: string | null
}

export const selectSettingsScreen = (state: SettingsState): SettingsScreenView => ({
  theme: state.theme,
  streamFlushMs: state.streamFlushMs,
  rows: [
    { id: 'theme', labelKey: 'settings.row.theme', valueKey: `settings.theme.${state.theme}`, tone: 'ok' },
    {
      id: 'streamFlush',
      labelKey: 'settings.row.streamFlush',
      valueKey: 'settings.streamFlush.value',
      tone: 'ok',
    },
    { id: 'dataProtection', labelKey: 'settings.row.dataProtection', valueKey: 'settings.row.dataProtectionHint', tone: 'warning' },
  ],
  clampNoticeKey: state.clampedFrom === null ? null : 'settings.streamFlush.clamped',
})
