/**
 * design tokens（RN 侧唯一真源）。
 *
 * 为什么不用 CSS 变量：RN 没有级联，`var(--x)` 不存在；跨端要"同一套语义"只能在 token 层保证
 * 名字与含义一致（03-architecture §2.1 把 `design-tokens` 列成独立包）。本阶段 `packages/design-tokens`
 * 还没落地（不是本工作包 scope），所以这里先落一份**零依赖的纯数据**版本：
 *   · 不 import react-native → 纯函数、node:test 可直接测（见 w8-18 用例「tokens 是纯数据」）；
 *   · 与 Web 的 `--ds-*` / `--mode-switch-*` 取值对齐（主色 #4d6bfe 取自 src/components/session/Welcome.module.css），
 *     后续 packages/design-tokens 落地时把这里换成 import，组件层不需要改。
 *
 * 为什么不写死数字在组件里：字号/间距散在 8 个组件里之后，深色模式与系统字体放大就没法统一调。
 */

export type ColorScheme = 'light' | 'dark'

export interface ColorTokens {
  /** 页面底色 */
  readonly bg: string
  /** 卡片 / 气泡等浮起面 */
  readonly bgElevated: string
  /** 输入框等下沉面 */
  readonly bgSunken: string
  /** 按压态底色 */
  readonly bgPressed: string
  readonly border: string
  readonly borderStrong: string
  readonly text: string
  readonly textSecondary: string
  readonly textMuted: string
  readonly accent: string
  readonly onAccent: string
  readonly danger: string
  readonly dangerBg: string
  readonly warning: string
  readonly warningBg: string
  readonly ok: string
  readonly okBg: string
  /** 遮罩层（Modal 背景） */
  readonly overlay: string
  readonly toastBg: string
  readonly toastText: string
  /** 流式光标 */
  readonly cursor: string
}

export interface SpaceTokens {
  readonly xxs: number
  readonly xs: number
  readonly sm: number
  readonly md: number
  readonly lg: number
  readonly xl: number
  readonly xxl: number
}

export interface RadiusTokens {
  readonly sm: number
  readonly md: number
  readonly lg: number
  /** 胶囊（按钮 / 输入框），与 Web 的 border-radius: 4096px 同形 */
  readonly pill: number
}

export interface TypeToken {
  readonly fontSize: number
  readonly lineHeight: number
  readonly fontWeight: '400' | '500' | '600'
}

export interface TypographyTokens {
  readonly caption: TypeToken
  readonly body: TypeToken
  readonly bodyStrong: TypeToken
  readonly title: TypeToken
  readonly mono: TypeToken
  /** RN 的字体族按平台分开声明；不给就回落系统字体（不许在组件里写平台判断） */
  readonly fontFamily: { readonly mono: { readonly ios: string; readonly android: string } }
}

export interface ControlTokens {
  /** 触控目标最小高度：iOS HIG 44 / Android 48，取 44 为下界，组件不许更小 */
  readonly minTouchTarget: number
  readonly inputMinHeight: number
  readonly hitSlop: number
  readonly hairlineFallback: number
}

export interface MotionTokens {
  readonly pressDurationMs: number
  /** 流式光标呼吸周期；组件只接收该值，不自带定时器 */
  readonly cursorPulseMs: number
  /** Toast 自动消失时长由 ViewModel 计时，组件只读这个值 */
  readonly toastVisibleMs: number
}

export interface Tokens {
  readonly scheme: ColorScheme
  readonly color: ColorTokens
  readonly space: SpaceTokens
  readonly radius: RadiusTokens
  readonly type: TypographyTokens
  readonly control: ControlTokens
  readonly motion: MotionTokens
}

const space: SpaceTokens = Object.freeze({ xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 })

const radius: RadiusTokens = Object.freeze({ sm: 6, md: 10, lg: 16, pill: 4096 })

const type: TypographyTokens = Object.freeze({
  caption: Object.freeze({ fontSize: 12, lineHeight: 18, fontWeight: '400' as const }),
  body: Object.freeze({ fontSize: 15, lineHeight: 22, fontWeight: '400' as const }),
  bodyStrong: Object.freeze({ fontSize: 15, lineHeight: 22, fontWeight: '600' as const }),
  title: Object.freeze({ fontSize: 17, lineHeight: 24, fontWeight: '600' as const }),
  mono: Object.freeze({ fontSize: 13, lineHeight: 20, fontWeight: '400' as const }),
  fontFamily: Object.freeze({
    mono: Object.freeze({ ios: 'Menlo', android: 'monospace' }),
  }),
})

const control: ControlTokens = Object.freeze({
  minTouchTarget: 44,
  inputMinHeight: 44,
  hitSlop: 8,
  hairlineFallback: 1,
})

const motion: MotionTokens = Object.freeze({
  pressDurationMs: 110,
  cursorPulseMs: 900,
  toastVisibleMs: 2400,
})

const lightColor: ColorTokens = Object.freeze({
  bg: '#ffffff',
  bgElevated: '#f7f8fa',
  bgSunken: '#f0f1f4',
  bgPressed: '#e6e8ee',
  border: '#e4e6eb',
  borderStrong: '#c9cdd6',
  text: '#0f1115',
  textSecondary: '#4b5162',
  textMuted: '#7a8092',
  accent: '#4d6bfe',
  onAccent: '#ffffff',
  danger: '#d93a3a',
  dangerBg: '#fdecec',
  warning: '#a35c00',
  warningBg: '#fdf3e2',
  ok: '#1f8a4c',
  okBg: '#e8f6ee',
  overlay: 'rgba(15, 17, 21, 0.45)',
  toastBg: '#1f2430',
  toastText: '#ffffff',
  cursor: '#4d6bfe',
})

const darkColor: ColorTokens = Object.freeze({
  bg: '#141518',
  bgElevated: '#1c1e23',
  bgSunken: '#101114',
  bgPressed: '#2b2f36',
  border: '#2a2d34',
  borderStrong: '#3a3f49',
  text: '#f2f3f5',
  textSecondary: '#c2c6cf',
  textMuted: '#8b909c',
  accent: '#6f86ff',
  onAccent: '#0b0c0f',
  danger: '#ff6b6b',
  dangerBg: '#3a1f21',
  warning: '#f0b350',
  warningBg: '#3a2f1c',
  ok: '#4ec98a',
  okBg: '#1b3226',
  overlay: 'rgba(0, 0, 0, 0.6)',
  toastBg: '#2a2f3a',
  toastText: '#f2f3f5',
  cursor: '#6f86ff',
})

const LIGHT: Tokens = Object.freeze({ scheme: 'light' as const, color: lightColor, space, radius, type, control, motion })
const DARK: Tokens = Object.freeze({ scheme: 'dark' as const, color: darkColor, space, radius, type, control, motion })

/**
 * 方案 → token。纯函数：同一入参永远同一对象（对象被 freeze，误改会抛 TypeError 而不是静默漂移）。
 * `useTokens()` 只是它的一层 `useColorScheme()` 包装，逻辑全在这里，所以能被 node:test 直接覆盖。
 */
export const pickTokens = (scheme: ColorScheme): Tokens => (scheme === 'dark' ? DARK : LIGHT)

/** 系统 `useColorScheme()` 可能返回 null；null 必须按浅色处理（与系统默认外观一致，不许崩） */
export const normalizeScheme = (scheme: ColorScheme | null | undefined): ColorScheme =>
  scheme === 'dark' ? 'dark' : 'light'
