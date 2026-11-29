/**
 * 输入区（W11-06，WP-E 视觉对齐旧版 `chatInput/ChatInput.tsx`）。
 *
 * 外观**逐条照抄**旧版 `src/components/chatInput/ChatInput.module.css`（407 行，issue #47「无边设计」版），
 * 每个样式块上方都写了「对应旧版 <文件>:<行号> <选择器>」。要点：
 *   · 外层卡片 `.wrapper`（:1-23）：flex 纵向、圆角 24、**无描边**、`background: bg-skeleton`、
 *     `overflow: hidden`、`font-size: 16px / line-height: 24px`、`transition: background-color .18s ease`，
 *     `:focus-within` 底色换成 `interactive-bg-active`（不是描边）；
 *   · 两套阴影：`.session`（:25-32）`0 2px 10px rgba(0,0,0,.035)`、`.home`（:34-40）
 *     `0 8px 24px rgba(0,0,0,.04)`，暗色两支都是 `box-shadow: none`；
 *   · 附件区 `.attachments`（:42-49）在卡片内、`padding: 12px 12px 0`、`gap: 10px`、
 *     `align-items: flex-end`；
 *   · 输入区 `.textarea`（:211-242）：`padding: 12px 12px 0 16px`、min-height
 *     `24×2+12=60`（:216）/ 窄屏 `<440` 为 `24×1.25+12=42`（:249-254）、`max-height: 336`（:259）、
 *     placeholder 色 `label-caption`、`caret-color: brand-text`；
 *   · 工具条 `.functionRow`（:283-289）`padding: 12` / `gap: 8` / `margin-top: 4`，
 *     `.toggles`（:291-297）`flex: 1` / `gap: 10` / `min-width: 0`，
 *     `.right`（:353-359）`gap: 4` / `margin-left: auto`；
 *   · 胶囊 `.toggle`（:303-345）高 34 / `padding: 0 12` / 圆角 18 / `border: none` /
 *     未选中 `interactive-bg-hover`、hover→`interactive-bg-active`、选中 `ghost-active-fill` + 品牌蓝字、
 *     选中 hover→`ghost-active-hover`、`gap: 4`、13px/20px/500、`transition: background .2s`；
 *     溢出时 `.collapsedToggles .toggleLabel { display: none }`（:299-301，旧版靠 ResizeObserver，
 *     这里靠 `onLayout` 实测宽度 + 阈值）；
 *   · 发送键 `.sendButton`（:361-385）34×34 / `margin-left: 6` / 圆角 50% / 品牌蓝底 + bluish-00 图标，
 *     disabled `opacity: .4`，hover 底 `button-primary-hover`。
 *   · 圆形图标按钮走 `base/IconButton.module.css`（`.m` 34×34、圆角 50%、`:active` 底色
 *     `interactive-bg-hover` + `scale(.92)` 且 transform 过渡 110ms `motion-ease-ios`）
 *     与 `chatInput/VoiceButton.module.css`（`.button` 34×34、`color: label-primary`）。
 *
 * 为什么还自己写一层而不是用 ui-native 的 `Composer`：
 *   组件库里那个 Composer 只接 `onChangeDraft/onSubmit`，**没有组合态入口**
 *   （`onCompositionStart/End` 不在它的 props 里）。「组合期间回车不发送」必须有真实信号通路，
 *   判定仍在 `imeGuard.ts`（纯函数），本组件只负责把事件送进判定。
 *
 * 已知边界（别把注释当承诺）：RN 原生 `TextInput` 没有公开的 composition 事件，平台不给这两个
 * 事件时它们不会被回调 —— 那种情况下「组合中回车」由输入法自己吃掉，界面不会假发送，
 * 但也没有被拦下计数的证据（真机行为 NOT_RUN）。
 *
 * 兼容性：本组件的 props 只做了**可选**扩展（`thinkingOn` / `searchOn` / `notice` /
 * `voiceRecording` 等），现有调用方不传也照旧工作。
 */
import type { ComponentProps, ComponentRef, ComponentType, ReactNode } from 'react'
import { useCallback, useEffect, useRef } from 'react'
import type { LayoutChangeEvent } from 'react-native'
import {
  Animated,
  Easing,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native'

import {
  AppText,
  DragMask,
  Spectrum,
  TEST_IDS,
  VoiceButton,
  testId,
  useComposerVisualState,
  useTokens,
} from '@jingluo/ui-native'
import type { VoiceInputStatus } from '@jingluo/ui-native'
import {
  IconGlobeLanguageOutline14,
  IconPaperclipOutline16,
  IconSendOutline16,
  IconStopFill16,
  IconThinkOutline14,
} from '@jingluo/ui-native/icons'

import { isSubmitKey } from './imeGuard.js'
import { AttachmentTray, type AttachmentTrayProps } from './AttachmentTray.js'
import type { ComposerBlockedReason } from './chatScreenModel.js'

/**
 * 组合态输入框的 props 面：取官方全量类型，只 ADD 两个组合事件。
 * （官方 `TextInputProps` 里没有 `onCompositionStart/onCompositionEnd`，只能靠一次受控断言透传；
 * 不手抄一份 props —— 手抄面会漂，见 W11-09 的订正。）
 */
type CompositionTextInputProps = ComponentProps<typeof TextInput> & {
  readonly onCompositionStart: () => void
  readonly onCompositionEnd: () => void
}

const CompositionTextInput = TextInput as unknown as ComponentType<CompositionTextInputProps>

/** 工具条里三颗新按钮的 testID（由 `testId()` 派生，不内联字面量） */
const THINKING_CHIP_ID = testId('chat', 'composerThinking')
const SEARCH_CHIP_ID = testId('chat', 'composerSearch')
const ATTACH_BUTTON_ID = testId('chat', 'composerAttach')
const VOICE_BUTTON_ID = testId('chat', 'composerVoice')
/** 父层送下来的「能力未接入」轻提示行（与 composerBlocked 分号，避免同屏出现两条同 ID） */
const NOTICE_ID = testId('chat', 'composerNotice')

/* ══════════════════════════════════════════════════════════════════════════
 * 旧版真源里的写死数值（CSS 变量值，逐条抄，不取近似）
 * ══════════════════════════════════════════════════════════════════════════ */

/** `--line-height: 24px`（`ChatInput.module.css:2`）：输入区行高，也是 min-height 的计算基数 */
const LINE_HEIGHT_INPUT = 24
/** `--input-padding-top: 12px`（`ChatInput.module.css:3`） */
const INPUT_PADDING_TOP = 12
/** `.textarea` min-height = `calc(24 × 2 + 12)` = 60（`ChatInput.module.css:216`） */
const TEXTAREA_MIN_HEIGHT = LINE_HEIGHT_INPUT * 2 + INPUT_PADDING_TOP
/** 窄屏（`@media not all and (min-width: 440px)`）min-height = `calc(24 × 1.25 + 12)` = 42（`:249-254`） */
const TEXTAREA_MIN_HEIGHT_NARROW = LINE_HEIGHT_INPUT * 1.25 + INPUT_PADDING_TOP
/** 窄屏断点原值 440（`ChatInput.module.css:249`） */
const NARROW_BREAKPOINT = 440
/** 移动端断点原值 768（`ChatInput.module.css:262`） */
const MOBILE_BREAKPOINT = 768
/** 移动端卡片最大高度 = `calc(100vh - 120px)`（`ChatInput.module.css:267`） */
const MOBILE_MAX_HEIGHT_INSET = 120
/** `.mirror` 的 `max-height: 336px`（`ChatInput.module.css:259`）：输入区最多长到 336 就内部滚动 */
const TEXTAREA_MAX_HEIGHT = 336
/** `.toggle` 高度 34（`ChatInput.module.css:309`）/ `.sendButton` 与 `IconButton .m` 同为 34（`:366` / `IconButton.module.css:57-60`） */
const CONTROL_SIZE_34 = 34
/** 圆形按钮半径 = 宽高 50%（`:371` `border-radius: 50%` / `IconButton.module.css:8`） */
const RADIUS_HALF_34 = CONTROL_SIZE_34 / 2
/** `.right` gap 4 之外，发送键还多 `margin-left: 6`（`ChatInput.module.css:368`） */
const SEND_MARGIN_LEFT = 6
/** `:active` 缩放（`IconButton.module.css:20` `transform: scale(0.92)`） */
const PRESS_SCALE = 0.92

/** CSS `ease` 的四个控制点（过渡默认 timing-function，`ChatInput.module.css:16` 用的就是 `ease`） */
const EASE_CSS_DEFAULT: readonly [number, number, number, number] = [0.25, 0.1, 0.25, 1]

export interface ChatComposerProps {
  readonly draft: string
  readonly composing: boolean
  /** 有一轮在飞：发送键切成停止键 */
  readonly streaming: boolean
  readonly blockedReason: ComposerBlockedReason | null
  readonly blockedLabel: string | undefined
  readonly placeholder: string
  readonly sendLabel: string
  readonly stopLabel: string
  readonly maxLength: number
  readonly insetsBottom: number
  readonly onSubmit: () => void
  readonly onStop: () => void
  readonly onChangeDraft: (text: string) => void
  readonly onCompositionStart: () => void
  readonly onCompositionEnd: () => void
  /** W15-04：可选的输入区文档附件托盘配置（未提供时不渲染托盘，完全向后兼容） */
  readonly attachmentTray?: AttachmentTrayProps
  /** 「深度思考」胶囊的开关状态（由父层持有，与欢迎页的快速/专家共用一份真源） */
  readonly thinkingOn?: boolean
  readonly onToggleThinking?: (on: boolean) => void
  /** 「智能搜索」胶囊的开关状态 */
  readonly searchOn?: boolean
  readonly onToggleSearch?: (on: boolean) => void
  readonly thinkingLabel?: string
  readonly searchLabel?: string
  readonly attachLabel?: string
  readonly voiceLabel?: string
  /** 附件入口不可用时的如实说明（点一下就给一行提示，不做「点了没反应」） */
  readonly attachUnavailableHint?: string
  /** 语音入口不可用时的如实说明 */
  readonly voiceUnavailableHint?: string
  /**
   * 是否渲染语音键。
   *
   * 旧版 `ChatInput.tsx:507-518` 把 `VoiceButton` 放进 `.right`，但只在语音能力可用时才放
   * （`VoiceButton.tsx:30` 的 `voiceInputRequiresHttps` 一档 —— 非安全上下文直接不渲染，
   * 连禁用态都没有）。旧版基准输出卡的右端只有「附件 + 发送」两颗，本组件默认跟随该行为。
   */
  readonly voiceEnabled?: boolean
  /** 父层的一行轻提示（例如上面两条「不可用」说明被点出来的结果） */
  readonly notice?: string | null
  /** 把提示送进父层（父层持有展示状态，本组件不持有任何 status） */
  readonly onNotice?: (text: string) => void
  readonly onDismissNotice?: () => void
  /**
   * 是否「首页态」（还没有会话 / 空会话，旧版 `.home`）。只影响输入卡阴影：
   * 旧版 `ChatInput.module.css:34-40`（home，`0 8px 24px rgba(0,0,0,.04)` + 暗色 none）与
   * `:25-32`（session，`0 2px 10px rgba(0,0,0,.035)` + 暗色 none）是两套值。
   * **拿不到就按 session 处理** —— 现有 props 里没有能可靠区分二者的字段
   * （`blockedReason === 'session-missing'` 只表示"会话没读出来"，不是首页；
   * `insetsBottom === 0` 只是调用方的实现细节）。调用方应传 `view.empty`，见移交项。
   */
  readonly homeMode?: boolean
  /**
   * 录音中（可选）：旧版 `ChatInput.tsx:300-301` 的 `recording`，
   * 打开后正文 `.textareaHidden { visibility: hidden }`（`ChatInput.module.css:244-247`，只藏不塌高度），
   * 语音键切到 `VoiceButton.module.css:68-109` 的录音态（品牌色内核 + 反白图标）。
   * 不传 = 恒为常态，与旧版非录音时一致。
   *
   * 模块复刻 6 起这只是 `voiceStatus` 的**兼容入口**：真源改由 `voiceStatus` 给（它多一档
   * `transcribing`），两个都传时以 `voiceStatus` 为准。
   */
  readonly voiceRecording?: boolean
  /**
   * 语音输入三态（旧版 `chatInput/useVoiceInput.ts` 的 `VoiceInputStatus`）：
   * `idle` 描边麦克风 / `recording` 双层品牌色光圈 + 读秒 / `transcribing` 14px 环形 spinner。
   * 不传时由 `voiceRecording` 推导（`true` → `recording`，否则 `idle`）。
   */
  readonly voiceStatus?: VoiceInputStatus
  /** 本次录音已录秒数（旧版 `VoiceButton.tsx:24` `seconds`），录音中显示在语音键左侧 */
  readonly voiceSeconds?: number
  /** 「录音中 Ns」已格式化文案（旧版 i18n key `voiceInputTimer`）；不给回落 `录音中 Ns` */
  readonly voiceTimerLabel?: string
  /** 录音中语音键的无障碍名称（旧版 `voiceInputStop`）；不给沿用 `voiceLabel` */
  readonly voiceStopLabel?: string
  /** 转写中语音键的无障碍名称（旧版 `voiceInputCancel`）；不给沿用 `voiceLabel` */
  readonly voiceTranscribingLabel?: string
  /** 语音键按下（旧版 `VoiceButton.tsx:25` `onClick` → `voice.toggle()`；状态由父层持有） */
  readonly onVoiceToggle?: () => void
  /**
   * 录音电平读数 `0..1`（频谱数据源）。旧版是 `voice.getAnalyser()` 返回 `AnalyserNode`，
   * RN 没有 Web Audio；不给则频谱柱停在 5px 基线（不抖，但位置/尺寸/透明度仍与旧版一致）。
   */
  readonly getVoiceLevel?: () => number
  /**
   * 拖拽遮罩是否显示（旧版 `ChatInput.tsx:258` `const dragging = useFileDrop(acceptFiles)`，
   * `:627` `{dragging ? <DragMask /> : null}`）。RN 没有 DOM 拖放事件，**信号只能由调用方给**。
   */
  readonly dragActive?: boolean
  /** 拖拽遮罩标题（旧版 i18n key `dragFileToUpload`） */
  readonly dragMaskTitle?: string
  /** 拖拽遮罩说明（旧版 i18n key `dragFileDesc`，带件数上限与单件大小） */
  readonly dragMaskDescription?: string
}

/**
 * 工具条左侧胶囊开关：未选中 = `interactive-bg-hover` 中性填充，选中 = `ghost-active-fill` 浅蓝底 +
 * 品牌蓝字（旧版 `ChatInput.module.css:303-345` `.toggle` / `.toggle.selected`）。
 */
function ToggleChip(props: {
  readonly label: string
  readonly icon: ReactNode
  readonly selected: boolean
  /** `.collapsedToggles .toggleLabel { display: none }`（`:299-301`）：溢出时只留图标 */
  readonly labelHidden: boolean
  readonly onPress: () => void
  readonly onMeasure: (width: number) => void
  readonly testID?: string
}): ReactNode {
  const tokens = useTokens()
  /**
   * `transition-property: background; transition-duration: 0.2s;`（`ChatInput.module.css:325-326`）。
   * RN 里没有 CSS 过渡，颜色只能用 Animated 插值；两个端点随状态换：
   *   未选中 → hover/按压：`interactive-bg-hover` → `interactive-bg-active`（`:316` / `:328-330`）
   *   选中   → hover/按压：`ghost-active-fill` → `ghost-active-hover`（`:337-343`）
   */
  const press = useRef(new Animated.Value(0)).current
  const idleColor = props.selected ? tokens.color.ghostActiveFill : tokens.color.interactiveHover
  const activeColor = props.selected ? tokens.color.ghostActiveHover : tokens.color.bgPressed
  const backgroundColor = press.interpolate({
    inputRange: [0, 1],
    outputRange: [idleColor, activeColor],
    extrapolate: 'clamp',
  })
  const animateTo = useCallback(
    (toValue: number) => {
      Animated.timing(press, {
        toValue,
        // theme.css:24 `--ds-transition-duration: 0.2s` = CSS 的 0.2s
        duration: tokens.motion.transitionMs,
        easing: Easing.bezier(...EASE_CSS_DEFAULT),
        useNativeDriver: false,
      }).start()
    },
    [press, tokens.motion.transitionMs],
  )
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="switch"
      accessibilityState={{ checked: props.selected }}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      onPressIn={() => animateTo(1)}
      onPressOut={() => animateTo(0)}
    >
      <Animated.View
        onLayout={(event: LayoutChangeEvent) => props.onMeasure(event.nativeEvent.layout.width)}
        style={[
          styles.chip,
          {
            backgroundColor,
            // `.toggle` border-radius 18（`:311`）
            borderRadius: tokens.radius.capsule,
            // `.toggle` gap 4（`:308`）
            gap: tokens.space.xs,
            // `.toggle` padding: 0 12（`:310`）
            paddingHorizontal: tokens.space.md,
          },
        ]}
      >
        {/* 图标色 = `currentColor`：旧版 `.toggle` 只设 `color`（`:317` 未选中 label-primary /
            `:339` 选中 brand-text），SVG 继承它 → 这里逐条对上 */}
        {props.icon}
        {props.labelHidden ? null : (
          <Text
            style={[
              // 13px/20px/500（`:319-321` font-size 13 / line-height 20 / font-weight 500）；
              // 15px 档的 `theme.css:268 --dsw-font-xs-13` 就是 13px/20px
              tokens.type.chipStrong,
              { color: props.selected ? tokens.color.brandText : tokens.color.text },
            ]}
          >
            {props.label}
          </Text>
        )}
      </Animated.View>
    </Pressable>
  )
}

/**
 * 工具条右侧的圆形图标按钮（附件 / 语音）。
 *
 * 对应旧版 `base/IconButton.module.css`：`.button` + `.m`（34×34、圆角 50%、padding 0、透明底、
 * `color: label-primary`），`:active` 底色 `interactive-bg-hover` 且 `transform: scale(0.92)`
 * （transform 过渡 110ms `--motion-ease-ios`，`IconButton.module.css:12-21`）；
 * 不可用时旧版是 `.unavailableEntry { opacity: .4 }`（`ChatInput.module.css:348-351`）。
 */
function CircleIconButton(props: {
  readonly icon: ReactNode
  readonly testID?: string
  readonly accessibilityLabel: string
  readonly accessibilityHint?: string
  readonly muted?: boolean
  readonly onPress: () => void
}): ReactNode {
  const tokens = useTokens()
  const scale = useRef(new Animated.Value(1)).current
  const animateScale = useCallback(
    (toValue: number) => {
      Animated.timing(scale, {
        toValue,
        // motion.css:27 `--motion-duration-press: 110ms`
        duration: tokens.motion.pressMs,
        // motion.css:15 `--motion-ease-ios` 的四点值（tokens 已展开）
        easing: Easing.bezier(...tokens.motion.easeIosBezier),
        useNativeDriver: true,
      }).start()
    },
    [scale, tokens.motion.pressMs, tokens.motion.easeIosBezier],
  )
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel}
      accessibilityHint={props.accessibilityHint}
      accessibilityState={{ disabled: props.muted === true }}
      onPress={props.onPress}
      onPressIn={() => animateScale(PRESS_SCALE)}
      onPressOut={() => animateScale(1)}
      hitSlop={tokens.control.hitSlop}
    >
      {({ pressed }) => (
        <Animated.View
          style={[
            styles.circleButton,
            {
              // `:active:not(:disabled) { background-color: interactive-bg-hover }`（IconButton.module.css:17-21）
              backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent',
              opacity: props.muted === true ? 0.4 : 1,
              transform: [{ scale }],
            },
          ]}
        >
          {props.icon}
        </Animated.View>
      )}
    </Pressable>
  )
}

export function ChatComposer(props: ChatComposerProps): ReactNode {
  const tokens = useTokens()
  const blocked = props.blockedReason
  const sendDisabled =
    props.streaming || blocked === 'empty' || blocked === 'assembly-missing' || blocked === 'session-missing'
  /**
   * 「为什么发不出去」只在用户**看不出来**的时候说：
   *   · `empty` —— 发送键灰着就很清楚，不再常驻一行「还没有内容」（旧版也没有这行）；
   *   · 其余（组合态 / 正在回答 / 装配未完成 / 会话没读出来）必须给一行轻提示。
   */
  const showBlockedHint =
    blocked !== null && blocked !== 'empty' && props.blockedLabel !== undefined && props.blockedLabel !== ''
  const notice = props.notice ?? null
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()

  /* ── 语音三态（模块复刻 6）───────────────────────────────────────────────────────────────
   * 旧版 `VoiceButton.tsx:28` `const recording = status === 'recording'`，
   * 三档分别渲染 `.active` 双层光圈 / `.loading` spinner / 描边麦克风（`:58-73`）。
   * `voiceRecording` 是兼容入口，`voiceStatus` 优先（多一档 `transcribing`）。 */
  const voiceStatus: VoiceInputStatus =
    props.voiceStatus ?? (props.voiceRecording === true ? 'recording' : 'idle')
  const voiceRecordingActive = voiceStatus === 'recording'
  /** 旧版 `VoiceButton.tsx:30-36` 四档 aria-label（`voiceInputRequiresHttps` / `voiceInputStop` /
   *  `voiceInputCancel` / `voiceInput`）；文案由调用方过 i18n，这里只做「哪一档」的挑拣 */
  const voiceButtonLabel =
    voiceStatus === 'recording'
      ? props.voiceStopLabel ?? props.voiceLabel ?? '语音'
      : voiceStatus === 'transcribing'
        ? props.voiceTranscribingLabel ?? props.voiceLabel ?? '语音'
        : props.voiceLabel ?? '语音'

  /* ── 输入卡阴影：`.session` / `.home`，暗色两支都是 `box-shadow: none` ───────────────────────
   * 浅色 `.session`（`ChatInput.module.css:25-32`）：`0 2px 10px rgba(0,0,0,.035)`；
   * 浅色 `.home`（`:34-40`）：`0 8px 24px rgba(0,0,0,.04)`；
   * 暗色（`:29-31` / `:37-39`）：`box-shadow: none` → `tokens.shadow.none`。
   * 颜色取 `tokens.shadow.*.shadowColor`（= `#000000`，与旧版 `rgba(0,0,0,α)` 同源），
   * blur 半径按仓库既有换算（CSS blur → RN `shadowRadius` 折半，见 tokens.ts 的 `popover` 注释）：
   * 10 → 5、24 → 12。`elevation` 沿用 tokens 里同名阴影那一档（Android 只认 elevation）。 */
  const cardShadow =
    tokens.scheme === 'dark'
      ? tokens.shadow.none
      : props.homeMode === true
        ? {
            shadowColor: tokens.shadow.inputSession.shadowColor,
            shadowOffset: { width: 0, height: 8 },
            shadowOpacity: 0.04,
            shadowRadius: 12,
            elevation: tokens.shadow.inputHome.elevation,
          }
        : {
            shadowColor: tokens.shadow.inputSession.shadowColor,
            shadowOffset: { width: 0, height: 2 },
            shadowOpacity: 0.035,
            shadowRadius: 5,
            elevation: tokens.shadow.inputSession.elevation,
          }

  /**
   * `.wrapper`（`ChatInput.module.css:1-23`）：底色 `--dsw-alias-bg-skeleton`，
   * `&:focus-within { background: --dsw-alias-interactive-bg-active }`（`:20-22`），
   * `transition: background-color 0.18s ease`（`:16`）。
   * RN 用 Animated 插值复刻：时长取 `tokens.motion.fadeMs`（180ms = `motion.css:28`），
   * 缓动取 CSS `ease` 的四点值；颜色插值不支持原生驱动，只能 `useNativeDriver: false`。
   */
  const { focused, setFocused, labelHidden, setLabelHidden } = useComposerVisualState()
  const focusProgress = useRef(new Animated.Value(0)).current
  useEffect(() => {
    Animated.timing(focusProgress, {
      toValue: focused ? 1 : 0,
      duration: tokens.motion.fadeMs,
      easing: Easing.bezier(...EASE_CSS_DEFAULT),
      useNativeDriver: false,
    }).start()
  }, [focusProgress, focused, tokens.motion.fadeMs])
  const cardBackgroundColor = focusProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [tokens.color.inputFill, tokens.color.bgPressed],
    extrapolate: 'clamp',
  })

  /* ── 窄屏两档（RN 没有媒体查询，按窗口宽度自己切） ─────────────────────────────────────── */
  /** `:249-254`：`<440px` 时 min-height 24×1.25+12 = 42；宽屏 `:216` 是 24×2+12 = 60 */
  const textareaMinHeight =
    windowWidth < NARROW_BREAKPOINT ? TEXTAREA_MIN_HEIGHT_NARROW : TEXTAREA_MIN_HEIGHT
  /** `:262-271`：`<768px` 时 `.wrapper { max-height: calc(100vh - 120px) }` */
  const cardMaxHeight = windowWidth < MOBILE_BREAKPOINT ? windowHeight - MOBILE_MAX_HEIGHT_INSET : undefined

  /* ── `.collapsedToggles`（`:299-301`）：溢出时隐藏 `.toggleLabel`，只留图标 ────────────────
   * 旧版用 `ResizeObserver` 量 `toggles.scrollWidth > toggles.clientWidth`（`ChatInput.tsx:188-203`）；
   * RN 没有 scrollWidth，改用 onLayout：容器宽度 + 各胶囊**展开态**实测宽度（折叠期不回写，
   * 否则量到的是折叠后的窄宽度，会自我强化）。宽度变回来时用记住的展开宽度重新判定，可自动展开。 */
  const togglesWidthRef = useRef(0)
  const chipWidthRef = useRef<{ think?: number; search?: number }>({})
  const evaluateCollapse = useCallback(() => {
    const think = chipWidthRef.current.think
    const search = chipWidthRef.current.search
    const available = togglesWidthRef.current
    if (think === undefined || search === undefined || available <= 0) {
      return
    }
    // `.toggles` gap 10（`ChatInput.module.css:295`）= tokens.space.gap
    setLabelHidden(think + search + tokens.space.gap > available)
  }, [setLabelHidden, tokens.space.gap])
  const measureChip = useCallback(
    (key: 'think' | 'search') => (width: number) => {
      if (labelHidden) {
        return
      }
      chipWidthRef.current[key] = width
      evaluateCollapse()
    },
    [evaluateCollapse, labelHidden],
  )
  const onTogglesLayout = useCallback(
    (event: LayoutChangeEvent) => {
      togglesWidthRef.current = event.nativeEvent.layout.width
      evaluateCollapse()
    },
    [evaluateCollapse],
  )

  const inputRef = useRef<ComponentRef<typeof TextInput>>(null)
  /** `.wrapper { cursor: text }` + `ChatInput.tsx:407-411` 点空白处聚焦输入框 */
  const focusInput = useCallback(() => {
    inputRef.current?.focus()
  }, [])

  return (
    <View
      testID={TEST_IDS.chat.composer}
      style={[
        styles.bar,
        {
          backgroundColor: tokens.color.bg,
          /*
           * 左右各 16dp 的视口留白**只能有一层，且不在本节点**：
           *   · 旧版 `.inputContainer { max-width: calc(100% - 32px) }`（`SessionView.module.css:48`）
           *     是**父层**的留白，`ChatWorkbench` 的 `styles.inputGutter`
           *     （`paddingHorizontal: INPUT_COLUMN_VIEWPORT_GUTTER`）才是它的落点；
           *   · 这里原先又写了一条 `paddingHorizontal: tokens.space.lg`(16)，两层叠成 32dp。
           *     真机 1080 宽实测（`new-02-home.png`，行 y=1900 扫描）：卡片填充区 x=96..983
           *     = dp 32.0..327.7、宽 296dp，而旧版基准是 px 48..1031 = dp 16.0..343.7、宽 328dp。
           *   · 卡内留白本来就是对的：chips 起于 px 132 = 卡左 96 + 36（12dp = `.functionRow` 的
           *     padding 12），发送键右边界 px 947 = 卡右 983 − 36。所以「卡内 28dp 留白」是这层
           *     多出来的 16dp 造成的错觉 —— 删掉本条后卡片回到 16..344、chips 起点回到 84、
           *     发送键右边界回到 996，与旧版基准逐像素一致。
           *   · 不能改成「留父层、删这里」以外的方案：删 `inputGutter` 那层会让
           *     `ScrollToBottomButton`（absolutely 定位在 `composerAnchor` 上）整体右移 16dp。
           */
          paddingTop: tokens.space.sm,
          // 旧版基准实测：卡片底边 px 2123，免责小字墨迹起 px 2147，中间只有 caveat 自己的 6dp。
          // 原先这里还叠了 space.sm(8)，把卡底顶到 dp 700（旧版 707.7）。
          paddingBottom: props.insetsBottom,
        },
      ]}
    >
      {/* 阴影在外层、`overflow: hidden` 在内层：RN 里两者同节点会让 iOS 把阴影裁掉 */}
      <Pressable onPress={focusInput} style={[styles.cardShadow, cardShadow]}>
        <Animated.View
          style={[
            styles.card,
            {
              // `.wrapper` border-radius 24（`:11`）/ background `--dsw-alias-bg-skeleton`（`:14`）
              borderRadius: tokens.radius.card,
              backgroundColor: cardBackgroundColor,
              // `:15` `overflow: hidden`
              overflow: 'hidden',
              // `:267` 窄屏 max-height = 100vh - 120
              maxHeight: cardMaxHeight,
            },
          ]}
        >
          {props.attachmentTray === undefined ? null : (
            /* `.attachments`（`:42-49`）：在卡片内、`padding: 12px 12px 0`、`gap: 10px`、
               `align-items: flex-end`、`overflow-x: auto`（RN 侧托盘自身按内容换行，见 gaps） */
            <View
              style={{
                flexDirection: 'row',
                alignItems: 'flex-end',
                gap: tokens.space.gap,
                // 空托盘不占位：旧版 `.attachments` 只在有附件时才出现
                paddingTop: props.attachmentTray.drafts.length === 0 ? 0 : tokens.space.md,
                paddingRight: tokens.space.md,
                paddingBottom: 0,
                paddingLeft: tokens.space.md,
              }}
            >
              <AttachmentTray {...props.attachmentTray} hideAttachButton />
            </View>
          )}
          {/* `.textareaWrapper`（`ChatInput.module.css:206-209`）：`position: relative; width: 100%` ——
              频谱要绝对定位盖在输入框第一行上，所以输入框必须有一个定位父层（RN 里 `position: relative`
              是默认值，只需给宽度） */}
          <View style={styles.textareaWrapper}>
          {/* `.textarea`（`:211-242` + `:228-242`） */}
          <CompositionTextInput
            ref={inputRef}
            testID={TEST_IDS.chat.composerInput}
            value={props.draft}
            onChangeText={props.onChangeDraft}
            onCompositionStart={props.onCompositionStart}
            onCompositionEnd={props.onCompositionEnd}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyPress={(event) => {
              // 硬键盘 / 输入法上报的回车：只认回车系按键（空格、Process、Unidentified 都不是发送意图）
              if (isSubmitKey(event.nativeEvent.key)) {
                props.onSubmit()
              }
            }}
            onSubmitEditing={props.onSubmit}
            placeholder={props.placeholder}
            /* `:238-241` `&::placeholder { color: var(--dsw-alias-label-caption) }` = bluish-400 */
            placeholderTextColor={tokens.color.labelCaption}
            /* `:236` `caret-color: var(--dsw-alias-brand-text)`；RN 的 `cursorColor` 就是它 */
            cursorColor={tokens.color.brandText}
            selectionColor={tokens.color.brandText}
            maxLength={props.maxLength}
            multiline
            submitBehavior="submit"
            editable={blocked !== 'assembly-missing'}
            /*
             * `:218` `padding: var(--input-padding-top) 12px 0 16px`（上 12 / 右 12 / 下 0 / 左 16）；
             * `:216` min-height 60（窄屏 `:252` 42）；`:259` 的 `.mirror` max-height 336 是输入区的上限；
             * `:9-10` 字号 16 / 行高 24 由 `.wrapper` 继承（`font: inherit`）。
             */
            style={[
              styles.input,
              {
                paddingTop: INPUT_PADDING_TOP,
                paddingRight: tokens.space.md,
                paddingBottom: 0,
                paddingLeft: tokens.space.lg,
                minHeight: textareaMinHeight,
                maxHeight: TEXTAREA_MAX_HEIGHT,
                fontSize: tokens.type.body.fontSize,
                lineHeight: LINE_HEIGHT_INPUT,
                // `:235` `color: var(--dsw-alias-label-primary)`
                color: tokens.color.text,
                // `:234` `background-color: transparent`
                backgroundColor: 'transparent',
                // `:244-247` `.textareaHidden { visibility: hidden }`：录音中藏正文但保留高度
                // （RN 没有 visibility，用 opacity 0 保住占位）
                opacity: voiceRecordingActive ? 0 : 1,
              },
            ]}
          />
            {/* 录音中由频谱接管第一行（旧版 `ChatInput.tsx:469` `{recording && isMobile ?
                <Spectrum getAnalyser={voice.getAnalyser} /> : null}`，`.spectrum` 绝对定位盖住输入区；
                RN 侧数据源是单一音量标量，见 `Spectrum` 文件头） */}
            {voiceRecordingActive ? <Spectrum getLevel={props.getVoiceLevel} /> : null}
          </View>
          {/* `.functionRow`（`:283-289`）：flex 行 / 居中 / `gap: 8` / `margin-top: 4` / `padding: 12` */}
          <View
            style={[
              styles.toolbar,
              {
                padding: tokens.space.md,
                marginTop: tokens.space.xs,
                gap: tokens.space.sm,
              },
            ]}
          >
            {/* `.toggles`（`:291-297`）：`flex: 1` / `align-items: center` / `gap: 10` / `min-width: 0` */}
            <View
              onLayout={onTogglesLayout}
              style={[styles.toggles, { gap: tokens.space.gap }]}
            >
              <ToggleChip
                testID={THINKING_CHIP_ID}
                label={props.thinkingLabel ?? '深度思考'}
                icon={
                  <IconThinkOutline14
                    size={14}
                    color={props.thinkingOn === true ? tokens.color.brandText : tokens.color.text}
                  />
                }
                selected={props.thinkingOn === true}
                labelHidden={labelHidden}
                onMeasure={measureChip('think')}
                onPress={() => props.onToggleThinking?.(props.thinkingOn !== true)}
              />
              <ToggleChip
                testID={SEARCH_CHIP_ID}
                label={props.searchLabel ?? '智能搜索'}
                icon={
                  <IconGlobeLanguageOutline14
                    size={14}
                    color={props.searchOn === true ? tokens.color.brandText : tokens.color.text}
                  />
                }
                selected={props.searchOn === true}
                labelHidden={labelHidden}
                onMeasure={measureChip('search')}
                onPress={() => props.onToggleSearch?.(props.searchOn !== true)}
              />
            </View>
            {/* `.right`（`:353-359`）：`gap: 4` / `margin-left: auto` / `flex-shrink: 0` */}
            <View style={[styles.right, { gap: tokens.space.xs }]}>
              {/* 附件：`IconButton .m` 34×34，`color: label-primary`（`:71-73`），不可用 opacity .4 */}
              <CircleIconButton
                testID={ATTACH_BUTTON_ID}
                icon={<IconPaperclipOutline16 size={16} color={tokens.color.text} />}
                accessibilityLabel={props.attachLabel ?? '附件'}
                accessibilityHint={props.attachUnavailableHint}
                muted={props.attachUnavailableHint !== undefined}
                onPress={() => {
                  // 有托盘 = 真的去选文件（托盘持有选择/解析状态）；没有才如实提示「不可用」
                  const pickFile = props.attachmentTray?.pickerRef?.current
                  if (pickFile !== undefined && pickFile !== null) {
                    pickFile()
                    return
                  }
                  if (props.attachUnavailableHint !== undefined) {
                    props.onNotice?.(props.attachUnavailableHint)
                  }
                }}
              />
              {/* 语音：旧版 `ChatInput.tsx:507-518` 直接把 `VoiceButton` 放在 `.right` 里
                  （`status` / `disabled` / `seconds` / `onClick` 四个入参）；三态与逐属性样式见
                  `chat/VoiceButton.tsx`（对应 `VoiceButton.module.css`(186) 全文） */}
              {props.voiceEnabled === true ? (
                <VoiceButton
                testID={VOICE_BUTTON_ID}
                status={voiceStatus}
                seconds={props.voiceSeconds ?? 0}
                disabled={props.voiceUnavailableHint !== undefined}
                accessibilityLabel={voiceButtonLabel}
                accessibilityHint={props.voiceUnavailableHint}
                timerLabel={props.voiceTimerLabel}
                onPress={() => props.onVoiceToggle?.()}
                onDisabledPress={() => {
                  // 旧版禁用态只靠 hover Tooltip 说原因（`VoiceButton.tsx:30` `voiceInputRequiresHttps`）；
                  // RN 没有 hover，所以把原因通过父层的轻提示行说出来（不触发录音）
                  if (props.voiceUnavailableHint !== undefined) {
                    props.onNotice?.(props.voiceUnavailableHint)
                  }
                }}
                />
              ) : null}
              {props.streaming ? (
                <Pressable
                  testID={TEST_IDS.chat.composerStop}
                  accessibilityRole="button"
                  accessibilityLabel={props.stopLabel}
                  onPress={props.onStop}
                  hitSlop={tokens.control.hitSlop}
                  style={({ pressed }) => [
                    styles.sendButton,
                    /*
                     * 旧版停止键与发送键**共用同一个 `.sendButton`**（`ChatInput.tsx:602-624` 两处都用
                     * `styles.sendButton`），底色恒为品牌蓝 `--dsw-alias-button-primary-fill`（`:372`），
                     * 只把图标换成 `IconStopFill16`；图标色走 `color: bluish-00`（`:373`）。
                     */
                    {
                      backgroundColor: pressed ? tokens.color.primaryHover : tokens.color.accent,
                    },
                  ]}
                >
                  <IconStopFill16 size={16} color={tokens.color.onAccent} />
                </Pressable>
              ) : (
                <Pressable
                  testID={TEST_IDS.chat.composerSend}
                  accessibilityRole="button"
                  accessibilityLabel={props.sendLabel}
                  accessibilityState={{ disabled: sendDisabled }}
                  disabled={sendDisabled}
                  onPress={props.onSubmit}
                  hitSlop={tokens.control.hitSlop}
                  style={({ pressed }) => [
                    styles.sendButton,
                    {
                      // `:372` `background: --dsw-alias-button-primary-fill`；
                      // `:377-379` hover → `--dsw-alias-button-primary-hover`（触摸上映射为按压态）；
                      // `:381-384` `&.disabled { opacity: .4 }`
                      backgroundColor: sendDisabled
                        ? tokens.color.accent
                        : pressed
                          ? tokens.color.primaryHover
                          : tokens.color.accent,
                      opacity: sendDisabled ? 0.4 : 1,
                    },
                  ]}
                >
                  {/* `:373` `color: var(--dsw-static-neutral-bluish-00)` = onAccent */}
                  <IconSendOutline16 size={16} color={tokens.color.onAccent} />
                </Pressable>
              )}
            </View>
          </View>
        </Animated.View>
      </Pressable>
      {notice === null ? null : (
        <Pressable onPress={props.onDismissNotice} accessibilityRole="button" accessibilityLabel={notice}>
          <AppText variant="caption" tone="muted" testID={NOTICE_ID}>
            {notice}
          </AppText>
        </Pressable>
      )}
      {showBlockedHint ? (
        <AppText variant="caption" tone="muted" testID={TEST_IDS.chat.composerBlocked}>
          {props.blockedLabel}
        </AppText>
      ) : null}
      {/* 拖拽遮罩（旧版 `ChatInput.tsx:627` `{dragging ? <DragMask /> : null}`）：旧版 portal 到
          `document.body`，RN 侧由 `DragMask` 自己用 `Modal` 盖满全屏（没有 createPortal） */}
      {props.dragActive === true ? (
        <DragMask
          title={props.dragMaskTitle ?? '拖入文件即可上传'}
          description={props.dragMaskDescription}
        />
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  // 父层纵向排列容器（提示行与卡片之间 6px），旧版没有对应选择器：提示行是 RN 侧新增的
  // `width: '100%'` 不能省：父级 `composerAnchor` 是 `alignItems: 'center'`（对旧版
  // `.inputContainer` 的忠实还原），交叉轴方向子元素尺寸会退化成内容宽，而卡片的
  // `width: '100%'` 又相对本节点 —— 不给宽度就形成循环依赖，卡会塌成内容宽（实测塌到 140dp）。
  bar: { gap: 6, width: '100%' },
  // 阴影承载层（不裁切），见组件里 cardShadow 的注释
  cardShadow: { width: '100%' },
  // `.wrapper`（`ChatInput.module.css:1-23`）：纵向 flex / 宽 100% / 圆角与底色由运行时给
  card: {
    width: '100%',
    flexDirection: 'column',
  },
  // 对应旧版 `.textareaWrapper`（`ChatInput.module.css:206-209`）：`position: relative; width: 100%`。
  // RN 的默认定位就是 relative，这里只需要宽度，好让录音频谱绝对定位盖住第一行
  textareaWrapper: { width: '100%' },
  // `.textarea`（`:211-242`）：块级、宽 100%、无边框、`font: inherit`（字号行高由运行时给）
  input: {
    width: '100%',
    textAlignVertical: 'top',
  },
  // `.functionRow`（`:283-289`）：flex 行 + 垂直居中（padding/gap/margin-top 由运行时给）
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  // `.toggles`（`:291-297`）：`flex: 1` / `min-width: 0`（旧版的 `min-width: 0` 是允许收缩的关键）
  toggles: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center' },
  // `.right`（`:353-359`）：`flex-shrink: 0` / `margin-left: auto`
  right: { flexDirection: 'row', alignItems: 'center', flexShrink: 0, marginLeft: 'auto' },
  // `.toggle`（`:303-321`）：inline-flex / 居中 / `height: 34` / `border: none`（不写 borderWidth）
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    height: CONTROL_SIZE_34,
  },
  // `IconButton .m`（`IconButton.module.css:57-60`）：34×34、`border-radius: 50%`、`padding: 0`、透明底
  circleButton: {
    width: CONTROL_SIZE_34,
    height: CONTROL_SIZE_34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: RADIUS_HALF_34,
  },
  // `.sendButton`（`:361-371`）：34×34 / `margin-left: 6` / `border-radius: 50%` / `padding: 0`
  sendButton: {
    width: CONTROL_SIZE_34,
    height: CONTROL_SIZE_34,
    marginLeft: SEND_MARGIN_LEFT,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: RADIUS_HALF_34,
    flexShrink: 0,
  },
})
