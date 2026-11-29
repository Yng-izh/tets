/**
 * 自定义提示词「底部抽屉」（RN 复刻）。
 *
 * 旧 Web 版真源：
 *   · 外观 `src/components/session/PersonaDrawer.module.css`（364 行）
 *   · 结构 `src/components/session/PersonaDrawer.tsx`（158 行）
 *   · 外壳动效 `src/components/base/Modal.module.css:74-98` / `Modal.tsx`（旧版抽屉本身没有独立动效，
 *     滑入位移与时长全部来自 Modal 的 `.content` 过渡）
 *
 * 逐属性搬运，每个样式块都标了「对应旧版 <文件>:<行号> <选择器>」。要点：
 *   · 抽屉贴底（`margin: auto auto 0`，`:21`）、定宽上限 520（`:19`）、
 *     `max-height: calc(100% - 28px)`（`:20`）、**只有顶部两角** 20px 圆角（`:24`）；
 *   · 遮罩 `rgba(0,0,0,var(--overlay-opacity))` 浅 0.36 / 暗 0.6（`Modal.module.css:2`、`:11-12`），
 *     进出场 240ms + `--motion-ease-drawer`（`motion.css:26`、`:30`），关闭态
 *     `translateY(8px) scale(0.97)` + `opacity: 0`（`Modal.module.css:94-98`）；
 *   · 头部：拖拽把手 36×4（`:66-73`）→ 图标块 56×56 / 圆角 16 / 浅蓝底（`:85-96`，
 *     深色换 blue-900 底 + blue-400 图标（`:99-102`））→ 标题 20/28/600 + 副标题 13/18（`:110-122`）；
 *     右上角 X 是 36×36 点击区、图标 16px（`:51-63`）；
 *   · 输入卡片：高 252 / 圆角 14 / `padding: 14px 14px 10px` / 1px 描边（`:141-151`），
 *     焦点态描边变品牌蓝并叠 1px 光环（`:154-157`），计数 13/18 tabular-nums（`:194-200`）；
 *   · 底部一行：左 ⓘ + 作用范围、右「取消 / 保存」两枚胶囊（`:236-287`）；
 *   · 窄屏 ≤360 有一整套降档（`:291-308`）。
 *
 * **受控组件**：字数上限、脏检查、超长禁保存、丢弃确认的判定全在父层；这里只收 `draft` /
 * 各种 `*Label` / 各回调，一个数字都不自己算。这样 RN 侧不会出现「组件算一遍、父层另算一遍」。
 *
 * 已知表达不了的地方（RN 没有对应能力，不做假动作，逐条记在交付的 gaps 里）：
 * `backdrop-filter: blur(2px)`（`Modal.module.css:25`）、`inset` 内阴影（`:27`）、
 * 多层 `box-shadow` 叠加（`:26-28` / `:156`）、`:hover`（`:280-282`）、`position: sticky`、
 * `filter: drop-shadow`（`:322`，用等值 RN 阴影代替）与 flex-gap 降级补丁（`:329-364`）。
 */
import type { ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Modal as RNModal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  useWindowDimensions,
  View,
} from 'react-native'
import { G, Path, Svg } from 'react-native-svg'
import { Button, normalizeScheme, testId, useTokens } from '@jingluo/ui-native'
import { IconCloseOutline16, IconHelpOutline16 } from '@jingluo/ui-native/icons'

/** 抽屉内各元素 testID。全表经 ui-native 的 `testId()` 生成（形状 `w8.persona.<element>` 由它校验）。 */
export const PERSONA_DRAWER_IDS = Object.freeze({
  drawer: testId('persona', 'drawer'),
  close: testId('persona', 'close'),
  input: testId('persona', 'input'),
  count: testId('persona', 'count'),
  tooLong: testId('persona', 'tooLong'),
  failed: testId('persona', 'failed'),
  cancel: testId('persona', 'cancel'),
  save: testId('persona', 'save'),
  confirmSave: testId('persona', 'confirmSave'),
  confirmDiscard: testId('persona', 'confirmDiscard'),
  confirmCancel: testId('persona', 'confirmCancel'),
})

/* ───────────────────────────── 旧版字面尺寸（CSS 里没有令牌，逐字抄） ───────────────────────────── */

/** `PersonaDrawer.module.css:19` `max-width: 520px` */
const DRAWER_MAX_WIDTH = 520
/** `PersonaDrawer.module.css:20` `max-height: calc(100% - 28px)` */
const DRAWER_TOP_GAP = 28
/** `PersonaDrawer.module.css:22` `padding: 0 0 max(12px, env(safe-area-inset-bottom))` */
const DRAWER_MIN_BOTTOM_PADDING = 12
/** `PersonaDrawer.module.css:24` `border-radius: 20px 20px 0 0` */
const DRAWER_TOP_RADIUS = 20
/** `PersonaDrawer.module.css:51-58` 右上角 X：`top: 12px; right: 10px; width/height: 36px` */
const CLOSE_INSET_TOP = 12
const CLOSE_INSET_RIGHT = 10
const CLOSE_SIZE = 36
/** `PersonaDrawer.module.css:60-63` `button svg { width: 16px; height: 16px }` */
const CLOSE_GLYPH = 16
/** `PersonaDrawer.module.css:66-73` `.grabber` 36×4 / 圆角 2 / `margin: 8px auto 0` */
const GRABBER_WIDTH = 36
const GRABBER_HEIGHT = 4
const GRABBER_RADIUS = 2
const GRABBER_MARGIN_TOP = 8
/** `PersonaDrawer.module.css:85-96` `.iconBlock` 56×56 / `border-radius: 16px` */
const ICON_BLOCK_SIZE = 56
const ICON_BLOCK_RADIUS = 16
/** `PersonaDrawer.tsx:25` 图标自绘 SVG 的 `width/height = 28` */
const ICON_BLOCK_GLYPH = 28
/** `PersonaDrawer.module.css:110-115` `.heading` `font-size: 20px; line-height: 28px; font-weight: 600` */
const HEADING_FONT_SIZE = 20
const HEADING_LINE_HEIGHT = 28
/** `PersonaDrawer.module.css:301-303` 窄屏 `.heading { font-size: 18px }` */
const HEADING_FONT_SIZE_NARROW = 18
/** 13/18 这一档（`.subtitle :117-122`、`.count :194-200`、`.tooLong :212-217`、`.failed :219-224`、`.scope :246-256`） */
const AUX_FONT_SIZE = 13
const AUX_LINE_HEIGHT = 18
/** `PersonaDrawer.module.css:141-151` `.card`：高 252 / 圆角 14 / `padding: 14px 14px 10px` */
const CARD_HEIGHT = 252
const CARD_RADIUS = 14
const CARD_PADDING_TOP = 14
const CARD_PADDING_HORIZONTAL = 14
const CARD_PADDING_BOTTOM = 10
/** `PersonaDrawer.module.css:171-172` `.input` `font-size: 16px; line-height: 1.7` → 16×1.7 = 27.2 */
const INPUT_FONT_SIZE = 16
const INPUT_LINE_HEIGHT = INPUT_FONT_SIZE * 1.7
/** `PersonaDrawer.module.css:284-287` `.buttons button { min-width: 84px }`；窄屏 72（`:305-307`） */
const BUTTON_MIN_WIDTH = 84
const BUTTON_MIN_WIDTH_NARROW = 72
/** `PersonaDrawer.module.css:291` `@media (max-width: 360px)` */
const NARROW_MAX_WIDTH = 360
/** `PersonaDrawer.module.css:312-318` `.sheet`：`width: 440px` / `border-radius: 18px 18px 0 0` / `padding-bottom: max(22px, …)` */
const SHEET_WIDTH = 440
const SHEET_MIN_BOTTOM_PADDING = 22
/** `PersonaDrawer.module.css:322` `filter: drop-shadow(0 2px 2px rgba(0, 0, 0, 0.16))`（模糊 2 → RN radius 1） */
const SHEET_BUTTON_SHADOW_OFFSET = 2
const SHEET_BUTTON_SHADOW_RADIUS = 1
const SHEET_BUTTON_SHADOW_OPACITY = 0.16
/** `PersonaDrawer.module.css:325-327` `.sheet button + button { margin-top: 8px }` */
const SHEET_BUTTON_GAP = 8
/** `PersonaDrawer.module.css:28` 抽屉外层阴影 `0 -8px 32px rgba(0, 0, 0, 0.16)`：y −8 / 模糊 32 → RN radius 16 / alpha 0.16 */
const DRAWER_SHADOW_OFFSET_Y = -8
const DRAWER_SHADOW_RADIUS = 16
const DRAWER_SHADOW_OPACITY = 0.16
/** `Modal.module.css:96-97` 关闭态 `opacity: 0; transform: translateY(8px) scale(0.97)` */
const SLIDE_DISTANCE = 8
const CLOSED_SCALE = 0.97
/** `PersonaDrawer.module.css:184-192` `.cardFooter` `min-height: 18px` */
const CARD_FOOTER_MIN_HEIGHT = 18

/**
 * 标题区那个圆角方块里的图标（旧版 `PersonaDrawer.tsx:24-35` 的内联 SVG「铅笔 + 星光」）。
 *
 * 为什么就地重画而不用图标集：`@jingluo/ui-native/src/icons` 的 51 个图标里没有这一枚，
 * 旧版它就是本文件的私有内联 SVG。所以这里把旧版三条 path 逐字搬过来（`react-native-svg`
 * 已在依赖里，没新增包）；旧版靠 `currentColor` 上色，这里按 RN 规矩显式传 `color`（来自 tokens）。
 */
function PencilSparkIcon(props: { readonly color: string }): ReactNode {
  return (
    <Svg width={ICON_BLOCK_GLYPH} height={ICON_BLOCK_GLYPH} viewBox="0 0 24 24" fill="none">
      {/* 旧版 `<g stroke="currentColor" strokeWidth="1.7" strokeLinecap/Linejoin="round">` */}
      <G stroke={props.color} strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
        <Path d="M3.2 20.8 4 17.4 13 8.4l2.6 2.6L6.6 20l-3.4.8Z" fill="none" />
        <Path d="m12.2 9.2 2.6 2.6" fill="none" />
      </G>
      {/* 星光：旧版 `fill="currentColor"` */}
      <Path d="M19.2 2.3l1 2.3 2.3 1-2.3 1-1 2.3-1-2.3-2.3-1 2.3-1 1-2.3Z" fill={props.color} />
    </Svg>
  )
}

/**
 * 进出场进度（0 = 旧版 `data-motion-state="closed"`，1 = open）。
 *
 * 旧版是 CSS `transition` + `@keyframes`，RN 没有 CSS 过渡：必须自己留一条 `Animated.Value`，
 * 并且**保留挂载**到退场动画播完（否则面板瞬间消失，看不到淡出）。
 * 时长 / 曲线取 `tokens.motion.drawerMs`（240ms，`motion.css:30`）与
 * `easeDrawerBezier`（`cubic-bezier(0.25, 0.46, 0.15, 1)`，`motion.css:26`），与旧版同源。
 */
function useSlideFade(
  visible: boolean,
  durationMs: number,
  bezier: readonly [number, number, number, number]
): { readonly mounted: boolean; readonly progress: Animated.Value } {
  const progress = useRef(new Animated.Value(0)).current
  const [mounted, setMounted] = useState(visible)
  useEffect(() => {
    const easing = Easing.bezier(bezier[0], bezier[1], bezier[2], bezier[3])
    if (visible) {
      if (!mounted) {
        setMounted(true)
        return
      }
      let cancelled = false
      const play = (duration: number): void => {
        Animated.timing(progress, { toValue: 1, duration, easing, useNativeDriver: true }).start()
      }
      // 旧版 `@media (prefers-reduced-motion: reduce)`（`motion.css:50-56` 把时长压到 0.01ms）：
      // RN 侧读系统开关，直接到终态（`tokens.motion.reducedMs` 是 1ms，不是 0 —— 0 会让部分动画不回调）。
      AccessibilityInfo.isReduceMotionEnabled()
        .then((reduced) => {
          if (!cancelled) play(reduced ? 1 : durationMs)
        })
        .catch(() => {
          if (!cancelled) play(durationMs)
        })
      return () => {
        cancelled = true
        progress.stopAnimation()
      }
    }
    if (!mounted) {
      return undefined
    }
    const animation = Animated.timing(progress, {
      toValue: 0,
      duration: durationMs,
      easing,
      useNativeDriver: true,
    })
    animation.start(({ finished }) => {
      if (finished) setMounted(false)
    })
    return () => animation.stop()
  }, [visible, mounted, progress, durationMs, bezier])
  return { mounted, progress }
}

/** 关闭态 → 打开态的位移 / 缩放（`Modal.module.css:96-97`），遮罩与面板共用同一条进度。 */
function slideFadeStyle(progress: Animated.Value): {
  readonly opacity: Animated.Value
  readonly transform: readonly [
    { readonly translateY: Animated.AnimatedInterpolation<number> },
    { readonly scale: Animated.AnimatedInterpolation<number> },
  ]
} {
  return {
    opacity: progress,
    transform: [
      { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [SLIDE_DISTANCE, 0] }) },
      { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [CLOSED_SCALE, 1] }) },
    ],
  }
}

/** 丢弃修改确认弹层（旧版 `PersonaDrawer.module.css:310-327` `.sheet`）的受控配置。 */
export interface PersonaDrawerDiscardConfirm {
  readonly title: string
  readonly saveLabel: string
  readonly discardLabel: string
  readonly cancelLabel: string
  /** 旧版三枚按钮都 `disabled={busy || !prompt.canSave}` 之类，判定在父层，这里只收结果 */
  readonly saveDisabled?: boolean
  readonly busy?: boolean
  readonly onSave: () => void
  readonly onDiscard: () => void
  readonly onCancel: () => void
}

export interface PersonaDrawerProps {
  readonly visible: boolean
  /** 输入正文（受控）。上限 / 截断在父层（旧版 `truncatePromptChars`），组件不改写内容 */
  readonly draft: string
  readonly onDraftChange: (text: string) => void
  /** 原生上限（UTF-16 单元口径，旧版 `PROMPT_MAX_UTF16_UNITS`）；不给就不限 */
  readonly maxLength?: number
  readonly title: string
  readonly subtitle: string
  readonly placeholder: string
  /** 右上角 X 的无障碍标签（旧版 `t('close')`） */
  readonly closeLabel: string
  /** 计数文案（父层算好的 `0 / 1000`） */
  readonly countLabel: string
  /**
   * 计数语气（旧版 `PersonaDrawer.tsx:76` 的 `countTone`）：
   * `warn` = 接近上限（琥珀，`:203-205`）/ `over` = 已超长（红，`:207-209`）。
   */
  readonly countTone?: 'normal' | 'warn' | 'over'
  /** 存量超长的行内提示；不给就不渲染那一行（旧版 `prompt.oversized &&`） */
  readonly tooLongLabel?: string
  /** 保存失败说明；不给就不渲染（旧版 `failed &&`） */
  readonly failedLabel?: string
  /** ⓘ 后面那句作用范围 */
  readonly scopeLabel: string
  readonly cancelLabel: string
  readonly saveLabel: string
  /** 一轮保存在飞：输入框与按钮全禁用（旧版 `busy`） */
  readonly busy?: boolean
  /** 保存按钮是否禁用（旧版 `!dirty || busy || !prompt.canSave`，判定在父层） */
  readonly saveDisabled?: boolean
  /** 关闭意图：右上角 X / 遮罩点击 / 系统返回键（旧版 `requestClose`：脏了就弹确认） */
  readonly onRequestClose: () => void
  readonly onCancel: () => void
  readonly onSave: () => void
  /** 底部安全区（旧版 `env(safe-area-inset-bottom)`）；不传按 0 处理 */
  readonly insetsBottom?: number
  readonly testID?: string
  /** 丢弃确认弹层；不给就完全不渲染第二个弹层 */
  readonly discardConfirm?: PersonaDrawerDiscardConfirm
}

export function PersonaDrawer(props: PersonaDrawerProps): ReactNode {
  const tokens = useTokens()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  // 深色分支：旧版靠 `:global(body[data-ds-dark-theme]) .iconBlock`（`PersonaDrawer.module.css:99-102`），
  // RN 没有选择器级主题钩子，方案由 `normalizeScheme(useColorScheme())` 给（null 按浅色，与 tokens 一致）。
  const dark = normalizeScheme(useColorScheme()) === 'dark'
  const narrow = windowWidth <= NARROW_MAX_WIDTH
  const insetsBottom = props.insetsBottom ?? 0
  const [focused, setFocused] = useState(false)

  const { mounted, progress } = useSlideFade(props.visible, tokens.motion.drawerMs, tokens.motion.easeDrawerBezier)
  const confirm = props.discardConfirm
  const confirmMotion = useSlideFade(
    confirm !== undefined,
    tokens.motion.drawerMs,
    tokens.motion.easeDrawerBezier
  )

  // 旧版 `.body` 是 `padding: 0 16px`（`:133`），窄屏 `0 12px`（`:297-299`）
  const bodyPadding = narrow ? tokens.space.md : tokens.space.lg
  // 旧版 `.head` `padding: 14px 16px 16px; gap: 12px`（`:80-81`），窄屏 `12px 12px 14px; gap: 10px`（`:292-295`）
  const headStyle = narrow
    ? { paddingTop: 12, paddingHorizontal: 12, paddingBottom: 14, columnGap: tokens.space.gap }
    : { paddingTop: 14, paddingHorizontal: tokens.space.lg, paddingBottom: tokens.space.lg, columnGap: tokens.space.md }
  // 旧版 `.heading` 20px（窄屏 18px，`:301-303`）/ `.subtitle` 13px + `margin-top: 2px`（`:117-122`）
  const headingStyle = {
    color: tokens.color.text,
    fontSize: narrow ? HEADING_FONT_SIZE_NARROW : HEADING_FONT_SIZE,
    lineHeight: HEADING_LINE_HEIGHT,
    fontWeight: '600' as const,
  }
  // 旧版 `.count` / `.countWarn` / `.countOver`（`:194-209`）
  const countColor =
    props.countTone === 'over'
      ? tokens.color.danger
      : props.countTone === 'warn'
        ? tokens.palette.amber500
        : tokens.color.textMuted

  return (
    <>
      <RNModal
        visible={mounted}
        transparent
        // 旧版进出场是自己算的（240ms drawer 曲线 + 8px 下移 / 0.97 缩放），RN 自带动画改不了时长也改不了曲线
        animationType="none"
        statusBarTranslucent
        onRequestClose={props.onRequestClose}
        testID={props.testID ?? PERSONA_DRAWER_IDS.drawer}
      >
        {/*
          对应旧版 `Modal.module.css:1-13` `.overlay`（position fixed / inset 0 / display flex /
          align-items center / justify-content center）+ `PersonaDrawer.module.css:21`
          `.drawer { margin: auto auto 0 }`：底部对齐靠的就是那个 `margin-top: auto`，
          RN 里直接写 `justifyContent: 'flex-end'`，等价且不依赖高度计算。
        */}
        <View style={styles.overlay}>
          {/* 对应旧版 `Modal.module.css:19-29` `.overlay::before`：背景色 `rgba(0,0,0,var(--overlay-opacity))`
              （浅 0.36 `:2` / 暗 0.6 `:11-12`，已由 token 承载）+ 240ms 淡入淡出（`:28`）。
              `backdrop-filter: blur(2px)`（`:25`）RN 无对应能力 —— 见 gaps。 */}
          <Animated.View
            pointerEvents="none"
            style={[StyleSheet.absoluteFill, { backgroundColor: tokens.color.overlay, opacity: progress }]}
          />
          {/* 旧版靠 `onMouseDown` 判 `event.target === event.currentTarget`（`Modal.tsx:121`）实现
              「点遮罩关闭、点面板不关闭」。RN 用铺满的 Pressable 垫底 + 面板盖在上面，效果等价。
              旧版 `dismissDisabled`（busy / confirm 在飞时不许关）→ 这里 `disabled={props.busy}`。 */}
          <Pressable
            style={StyleSheet.absoluteFill}
            disabled={props.busy === true}
            accessibilityRole="button"
            accessibilityLabel={props.closeLabel}
            onPress={props.onRequestClose}
          />

          {/*
            对应旧版 `PersonaDrawer.module.css:16-29` `.drawer[role='dialog']`：
            `box-sizing: border-box; width: 100%; max-width: 520px; max-height: calc(100% - 28px);
            margin: auto auto 0; padding: 0 0 max(12px, env(safe-area-inset-bottom));
            overflow: hidden; border-radius: 20px 20px 0 0;
            background: var(--dsw-alias-bg-layer-2); box-shadow: inset 0 1px 0 var(--dsw-alias-border-l1),
            0 -8px 32px rgba(0, 0, 0, 0.16)`。
            RN 的 `box-sizing` 恒为 border-box，故不写。
          */}
          <Animated.View
            style={[
              styles.panel,
              {
                // `max-width: 520px`（`:19`）；`width: 100%` 由 styles.panel 的 alignSelf: 'stretch' 表达
                maxWidth: DRAWER_MAX_WIDTH,
                // `max-height: calc(100% - 28px)`（`:20`）：RN 的百分比是按父容器算的，
                // 这里父容器就是整屏，所以直接减 28 更稳（等价于旧版的 calc）
                maxHeight: windowHeight - DRAWER_TOP_GAP,
                // `padding: 0 0 max(12px, env(safe-area-inset-bottom))`（`:22`）
                paddingBottom: Math.max(DRAWER_MIN_BOTTOM_PADDING, insetsBottom),
                // `border-radius: 20px 20px 0 0`（`:24`）：只有上两角
                borderTopLeftRadius: DRAWER_TOP_RADIUS,
                borderTopRightRadius: DRAWER_TOP_RADIUS,
                borderBottomLeftRadius: 0,
                borderBottomRightRadius: 0,
                // `background: var(--dsw-alias-bg-layer-2)`（`:25`）
                backgroundColor: tokens.color.bgElevated,
                // `box-shadow` 第 2 层 `0 -8px 32px rgba(0, 0, 0, 0.16)`（`:28`）：RN 只能表达一层，
                // 取外层那一层，shadowColor 沿用 tokens 的阴影色；模糊 32 → radius 16。
                // 第 1 层 `inset 0 1px 0 var(--dsw-alias-border-l1)`（`:27`）RN 无法表达 —— 见 gaps。
                ...tokens.shadow.popover,
                shadowOffset: { width: 0, height: DRAWER_SHADOW_OFFSET_Y },
                shadowOpacity: DRAWER_SHADOW_OPACITY,
                shadowRadius: DRAWER_SHADOW_RADIUS,
              },
              slideFadeStyle(progress),
            ]}
          >
            {/*
              对应旧版 `PersonaDrawer.module.css:51-63`
              `.drawer[role='dialog'] > div:first-child button`（右上角 X：`position: absolute;
              top: 12px; right: 10px; width: 36px; height: 36px`，`svg { width/height: 16px }`）。
              旧版这枚是 Modal header 里的 IconButton（`Modal.tsx:132-140`）；RN 侧直接写一枚 36×36 的
              Pressable：IconButton 的三档直径是 28/34/44，没有 36，这个抽屉明确要 36 的点击区。
            */}
            <Pressable
              testID={PERSONA_DRAWER_IDS.close}
              accessibilityRole="button"
              accessibilityLabel={props.closeLabel}
              disabled={props.busy === true}
              onPress={props.onRequestClose}
              style={({ pressed }) => [
                styles.close,
                {
                  // 旧版 IconButton `:active` 底色 `interactive-bg-hover` + `scale(0.92)`
                  // （`IconButton.module.css:17-21`；缩放 RN 侧不接，见 gaps）
                  backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent',
                },
              ]}
            >
              {/* 图标取自 ui-native 图标集（旧版 `icons.tsx:37` IconCloseOutline16），尺寸按本模块 CSS 压到 16 */}
              <IconCloseOutline16 size={CLOSE_GLYPH} color={tokens.color.text} />
            </Pressable>

            {/* 对应旧版 `PersonaDrawer.module.css:66-73` `.grabber`：36×4、圆角 2、`margin: 8px auto 0`、
                底色 `--dsw-alias-label-dimmed`；`aria-hidden` → RN `accessibilityElementsHidden` + `importantForAccessibility` */}
            <View
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              style={[styles.grabber, { backgroundColor: tokens.color.labelDimmed }]}
            />

            {/* 对应旧版 `PersonaDrawer.module.css:77-82` `.head`：`display: flex; align-items: center; gap: 12px` */}
            <View style={[styles.head, headStyle]}>
              {/* 对应旧版 `PersonaDrawer.module.css:85-96` `.iconBlock`：56×56 / 圆角 16 / 居中 /
                  `background: var(--dsw-static-blue-50)` + `color: var(--dsw-alias-brand-primary)`；
                  深色覆盖（`:99-102`）换成 `--dsw-static-blue-900` 底 + `--dsw-static-blue-400` 图标。
                  调色板 alias 里没有这两个深色梯级，故按 token 规则取 `palette.blue900` / `palette.blue400`。 */}
              <View
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={[
                  styles.iconBlock,
                  { backgroundColor: dark ? tokens.palette.blue900 : tokens.palette.blue50 },
                ]}
              >
                <PencilSparkIcon color={dark ? tokens.palette.blue400 : tokens.color.accent} />
              </View>
              {/* 对应旧版 `PersonaDrawer.module.css:104-108` `.headText`：`display: flex; flex-direction: column;
                  min-width: 0`（RN 默认就是 column；`minWidth: 0` 用 flexShrink 表达，免得长标题把图标块挤走） */}
              <View style={styles.headText}>
                <Text accessibilityRole="header" style={headingStyle}>
                  {props.title}
                </Text>
                {/* 对应旧版 `PersonaDrawer.module.css:117-122` `.subtitle`：`margin-top: 2px`、
                    `color: var(--dsw-alias-label-secondary)`、`font-size: 13px; line-height: 18px` */}
                <Text
                  style={{
                    marginTop: tokens.space.xxs,
                    color: tokens.color.textSecondary,
                    fontSize: AUX_FONT_SIZE,
                    lineHeight: AUX_LINE_HEIGHT,
                  }}
                >
                  {props.subtitle}
                </Text>
              </View>
            </View>

            {/*
              对应旧版 `PersonaDrawer.module.css:126-135` `.body`：`display: flex; flex-direction: column;
              flex: 1; min-height: 0; gap: 12px; padding: 0 16px; overflow-y: auto`。
              `overflow-y: auto` 在 RN 只能是 ScrollView（View 不支持滚动）——
              内容超高时滚动的是这一层，卡片本身保持 252 高（`:146`）。
            */}
            <ScrollView
              style={styles.body}
              contentContainerStyle={{ gap: tokens.space.md, paddingHorizontal: bodyPadding }}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              {/*
                对应旧版 `PersonaDrawer.module.css:141-151` `.card`：`display: flex; flex-direction: column;
                gap: 8px; height: 252px; padding: 14px 14px 10px; border: 1px solid var(--dsw-alias-border-l2);
                border-radius: 14px; background: var(--dsw-specific-input-major)`。
                焦点态（`:154-157` `.card:focus-within`）描边换 `--dsw-alias-brand-primary` 并叠
                `box-shadow: 0 0 0 1px var(--dsw-alias-brand-primary)`；RN 的 `boxShadow` 支持同形字符串，
                所以这 1px 光环能真做出来，不是靠近似。
              */}
              <View
                style={[
                  styles.card,
                  {
                    paddingTop: CARD_PADDING_TOP,
                    paddingHorizontal: CARD_PADDING_HORIZONTAL,
                    paddingBottom: CARD_PADDING_BOTTOM,
                    gap: tokens.space.sm,
                    borderColor: focused ? tokens.color.accent : tokens.color.border,
                    backgroundColor: tokens.color.inputBg,
                    boxShadow: focused ? `0 0 0 1px ${tokens.color.accent}` : undefined,
                  },
                ]}
              >
                {/*
                  对应旧版 `PersonaDrawer.module.css:159-178` `.input`：`flex: 1; min-height: 0; width: 100%;
                  padding: 0; border: 0; background: transparent; color: var(--dsw-alias-label-primary);
                  font-size: 16px; line-height: 1.7; overflow-y: auto; resize: none`（`:166` 的 `resize`
                  与 `:177` 的 `outline: none` RN 无对应概念）。
                  placeholder 色 `--dsw-alias-label-tertiary`（`:180-182`）。
                */}
                <TextInput
                  testID={PERSONA_DRAWER_IDS.input}
                  value={props.draft}
                  onChangeText={props.onDraftChange}
                  onFocus={() => setFocused(true)}
                  onBlur={() => setFocused(false)}
                  editable={props.busy !== true}
                  multiline
                  maxLength={props.maxLength}
                  placeholder={props.placeholder}
                  placeholderTextColor={tokens.color.textMuted}
                  accessibilityLabel={props.title}
                  style={[styles.input, { color: tokens.color.text }]}
                />

                {/* 对应旧版 `PersonaDrawer.module.css:185-192` `.cardFooter`：`display: flex; flex-shrink: 0;
                    align-items: center; justify-content: space-between; gap: 8px; min-height: 18px` */}
                <View style={[styles.cardFooter, { gap: tokens.space.sm }]}>
                  {/* 对应 `.count`（`:194-200`）：13/18 + `font-variant-numeric: tabular-nums` + `white-space: nowrap`；
                      语气色见 `.countWarn :203-205`（amber-500）/ `.countOver :207-209`（state-error-primary） */}
                  <Text
                    testID={PERSONA_DRAWER_IDS.count}
                    numberOfLines={1}
                    style={{
                      color: countColor,
                      fontSize: AUX_FONT_SIZE,
                      lineHeight: AUX_LINE_HEIGHT,
                      fontVariant: ['tabular-nums'],
                    }}
                  >
                    {props.countLabel}
                  </Text>
                  {props.tooLongLabel === undefined ? null : (
                    // 对应 `.tooLong`（`:212-217`）：`text-align: right` + state-error-primary，13/18
                    <Text
                      testID={PERSONA_DRAWER_IDS.tooLong}
                      accessibilityRole="alert"
                      style={{
                        color: tokens.color.danger,
                        fontSize: AUX_FONT_SIZE,
                        lineHeight: AUX_LINE_HEIGHT,
                        textAlign: 'right',
                      }}
                    >
                      {props.tooLongLabel}
                    </Text>
                  )}
                </View>
              </View>

              {props.failedLabel === undefined ? null : (
                // 对应旧版 `PersonaDrawer.module.css:219-224` `.failed`：`margin: 0`、state-error-primary、13/18
                <Text
                  testID={PERSONA_DRAWER_IDS.failed}
                  accessibilityRole="alert"
                  style={{
                    color: tokens.color.danger,
                    fontSize: AUX_FONT_SIZE,
                    lineHeight: AUX_LINE_HEIGHT,
                  }}
                >
                  {props.failedLabel}
                </Text>
              )}

              {/*
                对应旧版 `PersonaDrawer.module.css:236-243` `.actions`：`display: flex; flex-wrap: wrap;
                align-items: center; justify-content: space-between; gap: 10px 12px; padding-bottom: 16px`。
                手机上放不下就整组换行、仍右对齐（旧版注释 :228-235 说得清楚：说明文字不参与压缩）。
              */}
              <View
                style={[
                  styles.actions,
                  {
                    rowGap: tokens.space.gap,
                    columnGap: tokens.space.md,
                    paddingBottom: tokens.space.lg,
                  },
                ]}
              >
                {/* 对应 `.scope`（`:246-256`）：`flex: 0 0 auto; align-items: flex-start; gap: 4px;
                    max-width: 100%; color: var(--dsw-alias-label-tertiary); 13/18` */}
                <View style={[styles.scope, { columnGap: tokens.space.xs }]}>
                  {/* 对应 `.scopeIcon`（`:258-261`）：`flex-shrink: 0; margin-top: 2px`；
                      旧版是 14×14 的 ⓘ 内联 SVG（`PersonaDrawer.tsx:38-44`），图标集里最接近的一枚是
                      IconHelpOutline16（16 视框），按旧版 width/height=14 缩到 14。 */}
                  <View style={{ marginTop: tokens.space.xxs }}>
                    <IconHelpOutline16 size={14} color={tokens.color.textMuted} />
                  </View>
                  <Text
                    style={{
                      color: tokens.color.textMuted,
                      fontSize: AUX_FONT_SIZE,
                      lineHeight: AUX_LINE_HEIGHT,
                    }}
                  >
                    {props.scopeLabel}
                  </Text>
                </View>

                {/* 对应 `.buttons`（`:264-269`）：`display: flex; flex-shrink: 0; margin-left: auto; gap: 8px` */}
                <View style={[styles.buttons, { columnGap: tokens.space.sm }]}>
                  {/*
                    取消＝白底描边胶囊（`:275-278` `.cancel { border-color: var(--dsw-alias-border-l2);
                    background-color: var(--dsw-alias-bg-layer-2) }`，hover 换 `interactive-bg-hover` `:280-282`）。
                    为什么这里不用共享 Button：Button 是 `secondary`（`:88` 底 = interactive-bg-hover、无可见描边），
                    本处旧版把底改成白、描边改成 border-l2 —— Button 没有 style 出口，改皮肤只能自绘。
                    尺寸照旧版胶囊：高 40（`Button.module.css:51-54` = `--ds-control-height-l`）、
                    `padding: 0 14px`（`:7`）、圆角 4096（`:8`）、14/22/400（`:10-13`、`:89`）。
                  */}
                  <View style={{ minWidth: narrow ? BUTTON_MIN_WIDTH_NARROW : BUTTON_MIN_WIDTH }}>
                    <Pressable
                      testID={PERSONA_DRAWER_IDS.cancel}
                      accessibilityRole="button"
                      accessibilityLabel={props.cancelLabel}
                      disabled={props.busy === true}
                      onPress={props.onCancel}
                      style={({ pressed }) => [
                        styles.cancel,
                        {
                          borderRadius: tokens.radius.pill,
                          borderColor: tokens.color.border,
                          backgroundColor: pressed ? tokens.color.interactiveHover : tokens.color.bgElevated,
                          opacity: props.busy === true ? 0.45 : 1,
                        },
                      ]}
                    >
                      <Text
                        numberOfLines={1}
                        style={{ color: tokens.color.text, fontSize: tokens.type.ui.fontSize, lineHeight: tokens.type.ui.lineHeight, fontWeight: '400' }}
                      >
                        {props.cancelLabel}
                      </Text>
                    </Pressable>
                  </View>
                  {/*
                    保存＝蓝色实心胶囊：旧版直接用 Button 的 `primary`（`PersonaDrawer.tsx:140`），
                    这里同样用共享 Button（`variant="primary"` = `Button.module.css:74-81`），
                    `min-width: 84px`（窄屏 72，`:284-287` / `:305-307`）由外层 View 撑。
                  */}
                  <View style={{ minWidth: narrow ? BUTTON_MIN_WIDTH_NARROW : BUTTON_MIN_WIDTH }}>
                    <Button
                      testID={PERSONA_DRAWER_IDS.save}
                      label={props.saveLabel}
                      variant="primary"
                      disabled={props.saveDisabled === true}
                      busy={props.busy === true}
                      onPress={props.onSave}
                    />
                  </View>
                </View>
              </View>
            </ScrollView>
          </Animated.View>
        </View>
      </RNModal>

      {confirm === undefined ? null : (
        /*
          丢弃修改确认（旧版 `PersonaDrawer.tsx:147-156` 的第二个 Modal + `PersonaDrawer.module.css:310-327`
          `.sheet`）：`margin-top: auto; width: 440px; max-width: 100%;
          padding-bottom: max(22px, env(safe-area-inset-bottom)); border-radius: 18px 18px 0 0`，
          面板其余内边距/描边/阴影/标题档位沿用 `Modal.module.css:40-113`（`padding: 22px 24px`、24px 圆角这里被
          `.sheet` 覆盖成上两角 18、bg-layer-2、`box-shadow` 外层那一层）。
          `zIndex={1002}` 在 RN 里由「后渲染的 Modal 在上」保证，不需要写死层号。
        */
        <RNModal
          visible={confirmMotion.mounted}
          transparent
          animationType="none"
          statusBarTranslucent
          onRequestClose={confirm.onCancel}
        >
          <View style={styles.overlay}>
            <Animated.View
              pointerEvents="none"
              style={[StyleSheet.absoluteFill, { backgroundColor: tokens.color.overlay, opacity: confirmMotion.progress }]}
            />
            <Pressable
              style={StyleSheet.absoluteFill}
              disabled={confirm.busy === true}
              accessibilityRole="button"
              accessibilityLabel={confirm.cancelLabel}
              onPress={confirm.onCancel}
            />
            <Animated.View
              style={[
                styles.sheet,
                {
                  // `width: 440px; max-width: 100%`（`:314-315`）
                  width: SHEET_WIDTH,
                  maxWidth: windowWidth,
                  // `.sheet` 基线仍有 Modal 的 `padding: 22px 24px`（`Modal.module.css:48`），
                  // 底部被覆盖成 `max(22px, env(safe-area-inset-bottom))`（`:316`）
                  paddingTop: tokens.space.wide,
                  paddingHorizontal: tokens.space.xl,
                  paddingBottom: Math.max(SHEET_MIN_BOTTOM_PADDING, insetsBottom),
                  // `border-radius: 18px 18px 0 0`（`:317`）= tokens.radius.capsule
                  borderTopLeftRadius: tokens.radius.capsule,
                  borderTopRightRadius: tokens.radius.capsule,
                  borderBottomLeftRadius: 0,
                  borderBottomRightRadius: 0,
                  backgroundColor: tokens.color.bgElevated,
                  // 只取 Modal `box-shadow`（`Modal.module.css:54-58`）最外层 `0 12px 32px rgba(0,0,0,.08)`
                  ...tokens.shadow.popover,
                },
                slideFadeStyle(confirmMotion.progress),
              ]}
            >
              {/* 对应旧版 `Modal.module.css:109-113` `.title`（16/24/500）+ `:106` `margin-bottom: 12px` */}
              <Text
                accessibilityRole="header"
                style={{
                  color: tokens.color.text,
                  fontSize: 16,
                  lineHeight: 24,
                  fontWeight: '500',
                  marginBottom: tokens.space.md,
                }}
              >
                {confirm.title}
              </Text>
              {/*
                对应 `.sheet button`（`:320-323`）：三枚按钮统一 `background-color:
                var(--dsw-alias-interactive-bg-hover)` + `filter: drop-shadow(0 2px 2px rgba(0,0,0,.16))`；
                间距 `button + button { margin-top: 8px }`（`:325-327`）。
                外层 View 承担「统一底色 + drop-shadow」，内层仍是共享 Button —— 语义色（红字那枚）不打折。
              */}
              <View style={{ rowGap: SHEET_BUTTON_GAP }}>
                <SheetButton tone="secondary" disabled={confirm.saveDisabled === true || confirm.busy === true}>
                  <Button
                    testID={PERSONA_DRAWER_IDS.confirmSave}
                    label={confirm.saveLabel}
                    variant="secondary"
                    fullWidth
                    disabled={confirm.saveDisabled === true || confirm.busy === true}
                    onPress={confirm.onSave}
                  />
                </SheetButton>
                <SheetButton tone="secondary">
                  <Button
                    testID={PERSONA_DRAWER_IDS.confirmDiscard}
                    label={confirm.discardLabel}
                    variant="dangerOutlined"
                    fullWidth
                    disabled={confirm.busy === true}
                    onPress={confirm.onDiscard}
                  />
                </SheetButton>
                <SheetButton tone="secondary">
                  <Button
                    testID={PERSONA_DRAWER_IDS.confirmCancel}
                    label={confirm.cancelLabel}
                    variant="secondary"
                    fullWidth
                    disabled={confirm.busy === true}
                    onPress={confirm.onCancel}
                  />
                </SheetButton>
              </View>
            </Animated.View>
          </View>
        </RNModal>
      )}
    </>
  )
}

/**
 * `.sheet button` 的统一底色 + `drop-shadow`（`PersonaDrawer.module.css:320-323`）。
 *
 * RN 的 `filter: drop-shadow` 没有对应写法，用等值外阴影（偏移 2/2、模糊 1、alpha 0.16）代替 ——
 * 差别在「按 alpha 通道描边」这一点，见 gaps。按钮自身保持透明/中性底，颜色仍由共享 Button 的语义档给出。
 */
function SheetButton(props: { readonly tone: 'secondary'; readonly disabled?: boolean; readonly children: ReactNode }): ReactNode {
  const tokens = useTokens()
  return (
    <View
      style={{
        borderRadius: tokens.radius.pill,
        backgroundColor: tokens.color.interactiveHover,
        opacity: props.disabled === true ? 0.6 : 1,
        ...tokens.shadow.popover,
        shadowOffset: { width: 0, height: SHEET_BUTTON_SHADOW_OFFSET },
        shadowOpacity: SHEET_BUTTON_SHADOW_OPACITY,
        shadowRadius: SHEET_BUTTON_SHADOW_RADIUS,
      }}
    >
      {props.children}
    </View>
  )
}

const styles = StyleSheet.create({
  /**
   * 对应 `Modal.module.css:1-8` `.overlay`：`position: fixed; inset: 0; display: flex;
   * align-items: center; justify-content: center`；
   * 底部对齐来自 `PersonaDrawer.module.css:21` `.drawer { margin: auto auto 0 }`。
   */
  overlay: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  /** 对应 `PersonaDrawer.module.css:16-29` `.drawer`：纵向排列 + 撑满可用宽度（配 maxWidth 520）+ 裁掉溢出。 */
  panel: {
    alignSelf: 'stretch',
    flexDirection: 'column',
    // `overflow: hidden`（`:23`）
    overflow: 'hidden',
  },
  /** 对应 `PersonaDrawer.module.css:51-58`：36×36 点击区，绝对定位在右上角（`top: 12px; right: 10px`），圆形热区。 */
  close: {
    position: 'absolute',
    top: CLOSE_INSET_TOP,
    right: CLOSE_INSET_RIGHT,
    width: CLOSE_SIZE,
    height: CLOSE_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
    // 旧版 IconButton 是圆形（`IconButton.module.css:8` `border-radius: 50%`）
    borderRadius: CLOSE_SIZE / 2,
    padding: 0,
    borderWidth: 0,
    zIndex: 1,
  },
  /** 对应 `PersonaDrawer.module.css:66-73` `.grabber`：`width: 36px; height: 4px; margin: 8px auto 0; border-radius: 2px`。 */
  grabber: {
    width: GRABBER_WIDTH,
    height: GRABBER_HEIGHT,
    marginTop: GRABBER_MARGIN_TOP,
    marginLeft: 'auto',
    marginRight: 'auto',
    borderRadius: GRABBER_RADIUS,
  },
  /** 对应 `PersonaDrawer.module.css:77-82` `.head`：`display: flex; align-items: center`（gap / padding 见渲染处，窄屏降档）。 */
  head: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  /** 对应 `PersonaDrawer.module.css:85-96` `.iconBlock`：56×56 / 圆角 16 / 居中 / 不参与压缩（`flex-shrink: 0`）。 */
  iconBlock: {
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: ICON_BLOCK_SIZE,
    height: ICON_BLOCK_SIZE,
    borderRadius: ICON_BLOCK_RADIUS,
  },
  /** 对应 `PersonaDrawer.module.css:104-108` `.headText`：纵向排列 + `min-width: 0`（RN 用 flexShrink 表达）。 */
  headText: {
    flexDirection: 'column',
    flexShrink: 1,
    minWidth: 0,
  },
  /** 对应 `PersonaDrawer.module.css:126-135` `.body`：`flex: 1; min-height: 0`（RN 的 ScrollView 自带滚动容器）。 */
  body: {
    flex: 1,
  },
  /** 对应 `PersonaDrawer.module.css:141-151` `.card`：高 252 / 圆角 14 / 1px 描边（`border: 1px solid`）。 */
  card: {
    flexShrink: 0,
    flexDirection: 'column',
    height: CARD_HEIGHT,
    borderWidth: 1,
    borderRadius: CARD_RADIUS,
  },
  /** 对应 `PersonaDrawer.module.css:159-174` `.input`：`flex: 1; min-height: 0; width: 100%; padding: 0;
   *  border: 0; background: transparent; font-size: 16px; line-height: 1.7`（`resize: none` / `outline: none` RN 无对应）。 */
  input: {
    flex: 1,
    minHeight: 0,
    width: '100%',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontSize: INPUT_FONT_SIZE,
    lineHeight: INPUT_LINE_HEIGHT,
    textAlignVertical: 'top',
  },
  /** 对应 `PersonaDrawer.module.css:185-192` `.cardFooter`：`flex-shrink: 0; align-items: center;
   *  justify-content: space-between; min-height: 18px`（gap 见渲染处）。 */
  cardFooter: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: CARD_FOOTER_MIN_HEIGHT,
  },
  /** 对应 `PersonaDrawer.module.css:236-243` `.actions`：`display: flex; flex-wrap: wrap; align-items: center;
   *  justify-content: space-between`（gap / padding-bottom 见渲染处）。 */
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  /** 对应 `PersonaDrawer.module.css:246-256` `.scope`：`flex: 0 0 auto; align-items: flex-start; max-width: 100%`。 */
  scope: {
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: 'auto',
    flexDirection: 'row',
    alignItems: 'flex-start',
    maxWidth: '100%',
  },
  /** 对应 `PersonaDrawer.module.css:264-269` `.buttons`：`flex-shrink: 0; margin-left: auto`。 */
  buttons: {
    flexShrink: 0,
    flexDirection: 'row',
    marginLeft: 'auto',
  },
  /** 对应 `PersonaDrawer.module.css:275-278` `.cancel` + `Button.module.css:6-13` 的胶囊尺寸：
   *  高 40（`--ds-control-height-l`）、`padding: 0 14px`、`border: 1px solid`、居中。 */
  cancel: {
    height: 40,
    paddingHorizontal: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 对应 `PersonaDrawer.module.css:312-318` `.sheet`：`margin-top: auto; width: 440px; max-width: 100%`。 */
  sheet: {
    alignSelf: 'center',
    flexDirection: 'column',
  },
})
