/**
 * 聊天设置底部抽屉（逐属性复刻旧版 Web）。
 *
 * 旧版真源（只读）：
 *   · `src/components/session/ChatSettings.module.css`（559 行）—— 抽屉外壳 / 两行功能列表 /
 *     底部「设置仅对当前聊天生效」/ 背景整页（预览卡、四宫格、上传、两根滑杆、页脚按钮）；
 *   · `src/components/session/PersonaDrawer.module.css`（364 行）—— 自定义提示词的脸：
 *     图标块标题区 / 卡片输入区 / 计数 / 取消·保存胶囊 / 窄屏档；
 *   · `src/components/session/ChatSettings.tsx` / `PersonaDrawer.tsx` / `ChatBackgroundPage.tsx` —— 结构文案与控件语义。
 *
 * 旧版是**两层抽屉栈**（聊天设置抽屉 → 提示词抽屉 / 背景整页）。RN 侧只有一份写域（本文件），
 * 所以按「一个底部抽屉 + 两层页面」落地，与旧版逐层对应：
 *   · 第一层 = 旧版 `ChatSettings` 抽屉本身：拖拽把手 + 「聊天设置」标题 + 关闭钮 +
 *     两行功能列表 + 底部「设置仅对当前聊天生效」说明（就是基准图那一屏，尺寸逐项对齐）；
 *   · 第二层 = 点行进入的「自定义提示词」页 / 「聊天背景」页（对应旧版 `PersonaDrawer` /
 *     `ChatBackgroundPage` 两个独立抽屉；RN 侧用页头返回钮 + 抽屉标题表示「push 了一层」）。
 * 旧版每一层**各自只有一个标题**：第一层是「聊天设置」，第二层是页名。所以列表行的标题与页内标题
 * 不会同时出现在一屏 —— 早先把两层压成一条滚动时「自定义提示词」重复出现两次，按旧版拆层后消失。
 *
 * 数据一律受控：新契约 `src/services/contracts/chat.ts:211` 的 `Session` 里**没有**
 * `customSystemPrompt` / `background` 字段（旧版 `services/chat/types.ts` 有），
 * 所以本组件不碰仓储、不自己发请求，草稿与落库都由调用方通过 props 给。
 * 调用方没给 `onSave` 时保存按钮**如实禁用**（不假装存成功）。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Image,
  KeyboardAvoidingView,
  Modal as RNModal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from 'react-native'

import {
  IconCheckOutline16,
  IconChevronLeftOutline14,
  IconChevronRightOutline14,
  IconCloseOutline16,
  IconUploadOutline14,
  itemTestId,
  testId,
  useKeyboardInset,
  useTokens,
} from '@jingluo/ui-native'

/* ------------------------------------------------------------------ 常量 */

/**
 * 提示词上限口径**照抄旧版** `src/services/chat/promptLimit.ts:24-34`：
 * 上限 1000 字（Unicode 码点）、计数进警示色的门槛 900、`textarea[ maxLength ]` 取 2 倍上限
 * （2000 UTF-16 单元，任何合法的 1000 字提示词都放得下，原生限制不会先于业务上限生效）。
 *
 * 这一份只用于**显示**（计数文案 / 计数颜色 / 行内超长提示），保存与否由调用方判定 ——
 * 旧版那个纯函数域还没移植到 RN 契约里，见 gaps。数字同值，不另立产品口径。
 */
const PROMPT_MAX_CHARS = 1000
const PROMPT_WARN_CHARS = 900
const PROMPT_MAX_UTF16_UNITS = PROMPT_MAX_CHARS * 2

/** 背景滑杆范围与默认值：`services/chat/sessionBackground.ts:41-46 / 95-100` */
const BACKGROUND_OPACITY_MIN = 0
const BACKGROUND_OPACITY_MAX = 100
export const DEFAULT_BACKGROUND_OPACITY = 20
const BACKGROUND_BLUR_MIN = 0
const BACKGROUND_BLUR_MAX = 20
export const DEFAULT_BACKGROUND_BLUR = 0

/** 旧版 `SessionBackgroundStyle`（`services/chat/sessionBackground.ts`）：四档预设 + 自定义 */
export const CHAT_BACKGROUND_STYLE_KEYS = ['default', 'mountain', 'sunset', 'forest'] as const
export type ChatBackgroundStyleKey = (typeof CHAT_BACKGROUND_STYLE_KEYS)[number] | 'custom'

/**
 * 抽屉的两层（旧版是两层抽屉栈：`ChatSettings` → `PersonaDrawer` / `ChatBackgroundPage`）。
 * 层内不做导航动画：旧版第二层是另一次抽屉出入场，RN 侧同一面板换内容，动画归 `Modal` 那条曲线管。
 */
const SHEET_PAGE = Object.freeze({ list: 'list', prompt: 'prompt', background: 'background' } as const)
type SheetPage = (typeof SHEET_PAGE)[keyof typeof SHEET_PAGE]

/** 旧版 `--motion-duration-drawer` 的口径在 tokens.motion 里（本文件从令牌取，不写字面量） */
const PANEL_MAX_WIDTH = 520
/** 旧版 `.drawer[role='dialog']` 的手机档：面板最高离顶 28px（`PersonaDrawer.module.css:20`） */
const PANEL_TOP_GUTTER = 28
/**
 * 第一层（列表页）面板的**显式高度**：旧版 APK 无障碍树实测 247dp（`[0,489][360,736]`）。
 *
 * 这 247 是老版本第一层的完整拆解，逐项与旧版 CSS 对得上：
 *
 * ```
 *   把手 12   = .grabber height 4 + margin-top 8                     (:58-66)
 *   页头 48   = .head margin-top 10 + 标题行高 24 + margin-bottom 14 (:68-85)
 *   两行 141  = 70（.row 14+22+2+18+14）+ 71（第二行多 1 的 border-top）(:96-145)
 *   说明 34   = .scope margin-top 12 + 行高 18 + margin-bottom 4      (:163-175)
 *   留白 12   = .drawer padding-bottom max(12, safe-area-inset-bottom) (:18-30)
 *   ─────────────────────────────────────────────────────────────────
 *   合计 247
 * ```
 *
 * 装机实测（旧版 / 新版）逐行对比如下，问题就出在最后一行的「留白 12」：
 *
 * | 元素 | 旧版 dp | 修复前新版 dp | 差 |
 * | --- | --- | --- | --- |
 * | 标题 | 511..535 | 523..547 | +12 |
 * | 行1 | 549..619 | 561..631 | +12 |
 * | 行2 | 619..690 | 631..702 | +12 |
 * | 面板底 | 736 | 736（压底，没动） | 0 |
 *
 * 四行的**行高/间距全是原值**（70 / 71 / 标题 24），底边也压着没动，只有整摞内容一律下移 12
 * → 面板盒子实测只有 235 = 247 − 12，缺的就是它自己那 12dp 底部留白（详见下面渲染处的注释）。
 *
 * **这里不再有任何面板高度常量。** 旧版那个 247 是某台 360dp 机的实测值：换字号、换屏宽、
 * 「设置仅对当前聊天生效」折成两行时都不成立。三轮按高度算式修（子层塞占位 → 父层 padding →
 * 硬编码 minHeight 247）装机全部零变化，方向已弃用。现在高度改为 `onLayout` 测量驱动，
 * 定位改为绝对贴底，见渲染处的两段注释。
 */
/** 底部留白下限：旧版 `.drawer` 的 `padding: 0 0 max(12px, env(safe-area-inset-bottom))` */
const PANEL_BOTTOM_INSET_MIN = 12
/** 滑杆拇指直径：`ChatSettings.module.css:496-500` `width/height: 22px` */
const SLIDER_THUMB = 22
/** 滑杆轨道高：`ChatSettings.module.css:490-492` `height: 4px` */
const SLIDER_TRACK = 4
/** 滑杆触控区高：`ChatSettings.module.css:481` `height: 32px` */
const SLIDER_HEIGHT = 32

/* ------------------------------------------------------------------ testID */

/**
 * 本单的 testID 表（全部经 `testId()` / `itemTestId()` 派生，不内联字面量）。
 *
 * 旧版是 `chat-settings-open` / `chat-settings-sheet` / `chat-background-*` 这套短横线 ID；
 * RN 侧的规范是 `w8.<area>.<element>`（`packages/ui-native/src/testIDs.ts` 的文件头三条约定），
 * 所以这里按**同一批动作**换成规范形状，动作名逐条保留（prompt / background / opacity / blur / reset / save）。
 */
export const CHAT_SETTINGS_IDS = Object.freeze({
  /** 顶栏「聊天设置」入口（旧版 `chat-settings-open`，挂在 `ChatSettingsButton` 上） */
  open: testId('chat', 'settingsOpen'),
  sheet: testId('chat', 'settingsSheet'),
  close: testId('chat', 'settingsClose'),
  /** 第二层的返回钮（旧版是关掉上层抽屉，没有同名元素；动作名按同一批导航动作取 back） */
  back: testId('chat', 'settingsBack'),
  promptRow: testId('chat', 'settingsPromptRow'),
  backgroundRow: testId('chat', 'settingsBackgroundRow'),
  promptInput: testId('chat', 'settingsPromptInput'),
  promptCount: testId('chat', 'settingsPromptCount'),
  promptTooLong: testId('chat', 'settingsPromptTooLong'),
  promptFailed: testId('chat', 'settingsPromptFailed'),
  promptSave: testId('chat', 'settingsPromptSave'),
  promptCancel: testId('chat', 'settingsPromptCancel'),
  preview: testId('chat', 'settingsBackgroundPreview'),
  upload: testId('chat', 'settingsBackgroundUpload'),
  opacity: testId('chat', 'settingsBackgroundOpacity'),
  blur: testId('chat', 'settingsBackgroundBlur'),
  reset: testId('chat', 'settingsBackgroundReset'),
  save: testId('chat', 'settingsBackgroundSave'),
  status: testId('chat', 'settingsBackgroundStatus'),
  /** 抽屉底部「设置仅对当前聊天生效」那行字（旧版没有同名 testID；按元素角色取名 scopeNote） */
  scopeNote: testId('chat', 'settingsScopeNote'),
})

/** 四宫格里某一格的 testID：旧版 `chat-background-style-<key>` */
export const chatBackgroundStyleTestId = (style: ChatBackgroundStyleKey): string =>
  itemTestId('chat', 'settingsBackgroundStyle', style)

/* ------------------------------------------------------------------ 文案 */

/**
 * 本单文案的**本地双语表**。
 *
 * 为什么不走主词典：`src/i18n/zh.ts` 目前没有 `chatSettings*` / `prompt*` / `chatBackground*` 这一批
 * （旧版是 `src/i18n/zh.ts:9-19` 与 `:727-760`）。本包的写域不含 i18n 文件，所以先把**旧版原文**
 * 逐字搬进来；键名与旧版 key 同名（`chatSettingsPrompt` 等），等 i18n 合并步搬进主词典时可以直接对表删除，
 * 不改任何公开 key。主词典已有的词（`cancel` / `back` 这类）仍然走 `translateUntrusted`。
 */
const LABELS = {
  zh: {
    sheetTitle: '聊天设置',
    close: '关闭',
    back: '返回',
    chatSettingsPrompt: '自定义提示词',
    chatSettingsPromptSubtitle: '设置人物、世界观及创作规则',
    chatSettingsBackground: '聊天背景',
    chatSettingsBackgroundSubtitle: '自定义当前会话的背景样式',
    chatSettingsBackgroundNeedsSession: '发出第一条消息后可用',
    chatSettingsScope: '设置仅对当前聊天生效',
    promptTitle: '自定义提示词',
    promptDescription: '在这里设置人物、世界观、创作规则或其他要求。',
    promptPlaceholder: '请输入你的自定义提示词……',
    promptScope: '仅对当前聊天生效，AI 不会改动。',
    promptTooLong: '当前内容超过 {max} 字，请删减后保存。',
    promptSaved: '已保存',
    personaSave: '保存',
    personaDiscard: '不保存',
    personaSaveFailed: '保存失败，请重试。',
    chatBackgroundPageTitle: '聊天背景',
    chatBackgroundPreview: '背景预览',
    chatBackgroundPreviewEmpty: '未设置背景（跟随设置里的默认背景）',
    chatBackgroundChoose: '选择背景',
    chatBackgroundStyleDefault: '默认',
    chatBackgroundStyleMountain: '远山',
    chatBackgroundStyleSunset: '渐变',
    chatBackgroundStyleForest: '森林',
    chatBackgroundStyleCustom: '自定义',
    chatBackgroundUpload: '上传自定义图片',
    chatBackgroundUploadHint: '只保存在本机，最长边压缩到 1600px',
    chatBackgroundFade: '背景淡化',
    chatBackgroundBlur: '背景模糊',
    chatBackgroundReset: '恢复默认',
    chatBackgroundSave: '保存设置',
    contentCaveat: '内容由 AI 生成，请仔细甄别',
  },
  en: {
    sheetTitle: 'Chat settings',
    close: 'Close',
    back: 'Back',
    chatSettingsPrompt: 'Custom prompt',
    chatSettingsPromptSubtitle: 'Set the persona, world view and writing rules',
    chatSettingsBackground: 'Chat background',
    chatSettingsBackgroundSubtitle: 'Customise this conversation’s background',
    chatSettingsBackgroundNeedsSession: 'Available after the first message',
    chatSettingsScope: 'Settings apply to this chat only',
    promptTitle: 'Custom prompt',
    promptDescription: 'Set the persona, world view, writing rules or any other requirement here.',
    promptPlaceholder: 'Enter your custom prompt…',
    promptScope: 'Applies to this chat only; the AI never edits it.',
    promptTooLong: 'Content exceeds {max} characters. Trim it before saving.',
    promptSaved: 'Saved',
    personaSave: 'Save',
    personaDiscard: 'Discard',
    personaSaveFailed: 'Save failed. Please retry.',
    chatBackgroundPageTitle: 'Chat background',
    chatBackgroundPreview: 'Background preview',
    chatBackgroundPreviewEmpty: 'No background set (follows the default in settings)',
    chatBackgroundChoose: 'Choose a background',
    chatBackgroundStyleDefault: 'Default',
    chatBackgroundStyleMountain: 'Mountain',
    chatBackgroundStyleSunset: 'Gradient',
    chatBackgroundStyleForest: 'Forest',
    chatBackgroundStyleCustom: 'Custom',
    chatBackgroundUpload: 'Upload a custom image',
    chatBackgroundUploadHint: 'Stored on this device only; longest edge compressed to 1600px',
    chatBackgroundFade: 'Background fade',
    chatBackgroundBlur: 'Background blur',
    chatBackgroundReset: 'Reset to default',
    chatBackgroundSave: 'Save settings',
    contentCaveat: 'AI-generated content. Please verify before relying on it.',
  },
} as const

const I18N = LABELS.zh

/** 背景样式的文案（旧版 `ChatSettings.tsx:21-30` `backgroundStyleLabelKey`：按样式取字面量 key） */
const backgroundStyleLabel = (style: ChatBackgroundStyleKey): string => {
  switch (style) {
    case 'mountain':
      return I18N.chatBackgroundStyleMountain
    case 'sunset':
      return I18N.chatBackgroundStyleSunset
    case 'forest':
      return I18N.chatBackgroundStyleForest
    case 'custom':
      return I18N.chatBackgroundStyleCustom
    default:
      return I18N.chatBackgroundStyleDefault
  }
}

/* ------------------------------------------------------------------ props */

/** 人设 / 提示词一格的受控状态（草稿与已保存值都由调用方持有） */
export interface ChatSettingsPromptState {
  /** 输入框里的草稿（旧版 `draft`） */
  readonly draft: string
  /** 库里的已保存值（旧版 `saved`），用于脏判定与「已保存」文案 */
  readonly saved: string
  readonly busy?: boolean
  /** 上一次保存失败（旧版 `failed`：行内红字 `personaSaveFailed`） */
  readonly failed?: boolean
  readonly onChange: (next: string) => void
  /** 不给 = 还没有可落库的端口 → 保存按钮如实禁用 */
  readonly onSave?: () => void
  /** 不给 = 直接关抽屉（旧版脏检查后的确认弹层属于调用方的流程） */
  readonly onCancel?: () => void
}

/** 聊天背景一格的受控状态 */
export interface ChatSettingsBackgroundState {
  readonly style: ChatBackgroundStyleKey
  /** 背景淡化 0..100（旧版显示 `${opacity}%`） */
  readonly opacity: number
  /** 背景模糊 0..20 px（旧版显示 `${blur} px`） */
  readonly blur: number
  /** 已选的自定义图（本地 URI）；`null` = 没有图 */
  readonly imageUri: string | null
  readonly busy?: boolean
  /** 一行状态文案（旧版 `status`；已本地化后的成品文案） */
  readonly status?: string | null
  readonly statusError?: boolean
  readonly onSelectStyle: (style: ChatBackgroundStyleKey) => void
  readonly onOpacityChange: (value: number) => void
  readonly onBlurChange: (value: number) => void
  /** 不给 = 设备上没有选图端口（RN 侧没有 `<input type=file>`），上传行禁用 */
  readonly onUpload?: () => void
  /** 不给 = 没有可落库的端口 → 「保存设置」如实禁用 */
  readonly onSave?: () => void
  /** 不给 = 「恢复默认」如实禁用 */
  readonly onReset?: () => void
}

export interface ChatSettingsSheetProps {
  readonly visible: boolean
  /** 旧版 `session !== undefined` 的等价物：新建会话还没有 id 时「聊天背景」禁用 */
  readonly hasSession: boolean
  readonly onClose: () => void
  /** 底部安全区（旧版 `padding: 0 0 max(12px, env(safe-area-inset-bottom))`） */
  readonly bottomInset?: number
  readonly prompt: ChatSettingsPromptState
  readonly background: ChatSettingsBackgroundState
}

/* ------------------------------------------------------------------ 小组件 */

/**
 * 底部胶囊按钮：旧版两种 Button 档的**逐值**搬法。
 *
 *   · 取消 = `Button variant="outlined"` + `PersonaDrawer.module.css:275-278` 的抽屉内覆盖
 *     （描边 `--dsw-alias-border-l2`、底 `--dsw-alias-bg-layer-2`），hover 换
 *     `--dsw-alias-interactive-bg-hover`（`:280-282`），字重 400（`Button.module.css:89`）；
 *   · 保存 = `Button variant="primary"`：底 `--dsw-alias-button-primary-fill`、字
 *     `--dsw-alias-label-primary-foreground`、字重 500（`Button.module.css:74-81`）。
 *
 * 几何取 `Button.module.css:6-9 / :51-68`：`min-width` 由调用方按旧版覆盖给（提示词行 84 / 页面页脚 72）、
 * `padding: 0 14px`、`border-radius: 4096px`、`border: 1px solid`、高度 l=40 / m=36；
 * 按下 `transform: scale(0.96)`（`:24-26`）、禁用 `opacity: .45`（`:45-48`）。
 */
function SheetButton(props: {
  readonly testID: string
  readonly label: string
  readonly tone: 'cancel' | 'primary'
  readonly height: number
  readonly minWidth: number
  readonly disabled: boolean
  readonly onPress: () => void
}) {
  const tokens = useTokens()
  const isPrimary = props.tone === 'primary'
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      hitSlop={tokens.control.hitSlop}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.sheetButton,
        {
          height: props.height,
          minWidth: props.minWidth,
          // `Button.module.css:7` `padding: 0 14px`
          paddingHorizontal: tokens.space.tight,
          // `Button.module.css:8` `border-radius: 4096px`
          borderRadius: tokens.radius.pill,
          backgroundColor: isPrimary
            ? pressed
              ? tokens.color.primaryHover
              : tokens.color.accent
            : pressed
              ? tokens.color.interactiveHover
              : tokens.color.bgElevated,
          // `Button.module.css:9` `border: 1px solid`；取消档描边 border-l2，主档全透明
          borderColor: isPrimary ? 'transparent' : tokens.color.border,
          opacity: props.disabled ? 0.45 : 1,
          transform: [{ scale: pressed && !props.disabled ? 0.96 : 1 }],
        },
      ]}
    >
      <Text
        numberOfLines={1}
        style={[
          // 字 14px/22px（`Button.module.css:10-13`）；主档 500、取消档 400
          isPrimary ? tokens.type.uiStrong : tokens.type.ui,
          { color: isPrimary ? tokens.color.onAccent : tokens.color.text },
        ]}
      >
        {props.label}
      </Text>
    </Pressable>
  )
}

/**
 * 滑杆：旧版是原生 `input[type=range]`（`ChatSettings.module.css:476-520`），RN 没有内置滑杆
 * 且不许新增依赖 —— 所以按同一组数值自己画：触控区 32 高、轨道 4 高圆角 2、
 * 拇指 22×22 白底 + 1px 描边 + 一层阴影。
 *
 * 交互：整条轨道接受按下与拖动（`locationX` 按轨道宽度折算成值），这与原生 range 的点击跳转一致；
 * 读屏用 `accessibilityRole="adjustable"` + 增减动作。
 */
function SettingsSlider(props: {
  readonly testID: string
  readonly label: string
  readonly valueText: string
  readonly labelStyle: object
  readonly valueStyle: object
  readonly min: number
  readonly max: number
  readonly value: number
  readonly disabled: boolean
  readonly onChange: (value: number) => void
}) {
  const tokens = useTokens()
  const [trackWidth, setTrackWidth] = useState(0)
  const ratio = props.max === props.min ? 0 : (props.value - props.min) / (props.max - props.min)
  const emit = (locationX: number): void => {
    if (trackWidth <= 0) {
      return
    }
    const clamped = Math.min(Math.max(locationX / trackWidth, 0), 1)
    props.onChange(Math.round(props.min + clamped * (props.max - props.min)))
  }
  const onResponder = (event: GestureResponderEvent): void => {
    emit(event.nativeEvent.locationX)
  }
  const onLayout = (event: LayoutChangeEvent): void => {
    setTrackWidth(event.nativeEvent.layout.width)
  }
  const step = (delta: number): void => {
    props.onChange(Math.min(Math.max(props.value + delta, props.min), props.max))
  }
  return (
    <View style={styles.slider}>
      {/* `.sliderHead`（`:452-456`）：`display: flex; align-items: center; margin-bottom: 2px` */}
      <View style={styles.sliderHead}>
        <Text style={[props.labelStyle, { color: tokens.color.text }]} numberOfLines={1}>
          {props.label}
        </Text>
        <Text style={[props.valueStyle, { color: tokens.color.textMuted }]}>{props.valueText}</Text>
      </View>
      <View
        testID={props.testID}
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={props.label}
        accessibilityValue={{ min: props.min, max: props.max, now: props.value, text: props.valueText }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        accessibilityState={{ disabled: props.disabled }}
        // 读屏的增减动作（原生 range 的键盘行为同义项）：每步 1
        onAccessibilityAction={(event) => {
          if (event.nativeEvent.actionName === 'increment') {
            step(1)
          } else if (event.nativeEvent.actionName === 'decrement') {
            step(-1)
          }
        }}
        onLayout={onLayout}
        onStartShouldSetResponder={() => !props.disabled}
        onMoveShouldSetResponder={() => !props.disabled}
        onResponderGrant={onResponder}
        onResponderMove={onResponder}
        style={[styles.sliderTouch, props.disabled ? styles.disabled : null]}
      >
        {/* `::-webkit-slider-runnable-track`（`:490-494`）：`height: 4px; border-radius: 2px;
            background: --dsw-alias-interactive-bg-hover` */}
        <View style={[styles.sliderTrack, { backgroundColor: tokens.color.interactiveHover }]} />
        {/* `::-webkit-slider-thumb`（`:496-505`）：22×22 圆、白底、`border: 1px solid rgba(0,0,0,.12)`、
            `box-shadow: 0 2px 6px rgba(0,0,0,.18)`；`margin-top: -9px` 让它压住轨道中线 */}
        <View
          style={[
            styles.sliderThumb,
            {
              left: Math.max(0, ratio * trackWidth - SLIDER_THUMB / 2),
              backgroundColor: tokens.palette.bluish00,
              borderColor: tokens.color.borderThin,
              shadowColor: tokens.palette.bluish1000,
            },
          ]}
        />
      </View>
    </View>
  )
}

/**
 * 底部说明前面那枚 ⓘ：基准图实测 16×16 描边圆（描边 1.3）、与文字间隔 4dp。
 * 图标集里没有同形状（`IconHelpOutline16` 是问号，不是 i），所以用三个 View 按实测尺寸画。
 */
function InfoDot(props: { readonly color: string }) {
  return (
    <View style={styles.infoDotBox}>
      <View style={[styles.infoDot, { borderColor: props.color }]}>
        <View style={[styles.infoDotBar, { backgroundColor: props.color }]} />
        <View style={[styles.infoDotTip, { backgroundColor: props.color }]} />
      </View>
    </View>
  )
}

/* ------------------------------------------------------------------ 主页 */

export function ChatSettingsSheet(props: ChatSettingsSheetProps): ReactNode {
  const tokens = useTokens()
  const { width: windowWidth, height: windowHeight } = useWindowDimensions()
  const narrow = windowWidth <= 360

  // 面板与滚动：两处在同一份尺寸计算上，免得「面板宽 520、宫格按屏宽排」
  const panelWidth = Math.min(windowWidth, PANEL_MAX_WIDTH)
  // 页面主体左右内边距 16（`ChatSettings.module.css:221` `padding: 12px 16px …`），窄屏 12
  const bodyPadding = narrow ? tokens.space.md : tokens.space.lg
  // `.grid`（`:313-317`）`margin: -5px` + `.tile`（`:319-323`）`width: calc(50% - 10px); margin: 5px`
  // → 每格宽 = (网格宽 + 10) / 2 − 10；网格宽 = 主体宽 + 10。这里按同一算式算成绝对值。
  const gridWidth = panelWidth - bodyPadding * 2 + 10
  const tileWidth = gridWidth / 2 - 10

  // 面板高度的两条硬边界（都在渲染处直接用，避免两处各算一份）：
  //   · 上限：离屏幕顶至少留 28（旧版 `PersonaDrawer.module.css:20`）；
  //   · 底部留白：旧版 `.drawer` 的 `padding-bottom: max(12px, env(safe-area-inset-bottom))`。
  // 软键盘高度（Android 事件给的真值；无键盘 / iOS = 0，此时下面三处与无键盘时的几何完全一致）：
  // edge-to-edge 窗口里 `adjustResize` 对 Modal 无效、`KeyboardAvoidingView` 在 Android 上无 behavior，
  // 所以面板自己把底部偏移加上键盘高度，「不保存 / 保存」始终贴在键盘上沿之上；键盘收起即恢复。
  const keyboardInset = useKeyboardInset()
  const keyboardOpen = keyboardInset > 0
  const panelMaxHeight = windowHeight - PANEL_TOP_GUTTER - keyboardInset
  /**
   * 面板底部内边距 = 旧版下限 12 + 系统导航栏高度（`bottomInset`）。
   *
   * 为什么是「相加」而不是旧版 CSS 的 `max(12, env(safe-area-inset-bottom))`：
   *   · 旧 APK 的 WebView 窗口止于导航栏之上（736dp），`env(safe-area-inset-bottom)` 恒为 0，
   *     所以旧版实际是 `padding-bottom: 12`，白底面板底边 = 736，导航栏是系统自己的米白色条。
   *   · 新版 Activity 是 edge-to-edge（`dumpsys window`：MainActivity `frame=[0,0][1080,2280]`，
   *     `LAYOUT_IN_SCREEN | DRAWS_SYSTEM_BAR_BACKGROUNDS`），整窗 760dp，导航栏叠在窗口里。
   *   · 要让内容几何与旧版逐点一致（顶边 489、标题 511..535、行 549 / 619），
   *     内容底边必须离导航栏上沿 12dp：内边距 = 12 + inset。面板白底顺势铺到 760，
   *     手势条落在白底上，与旧版「白底 + 米白导航条」观感一致，没有遮罩色接缝。
   *   · `bottomInset` 由页面经 `useScreenInsets()` 灌入（实测 24；`SettingsDialogShell`
   *     的 648 = 760 − 88 − 24 同源可证）。手势条 / 三键导航 / 横屏各自的值都自动成立。
   *
   * 没有任何面板高度常量、没有 `onLayout` 回报、没有绝对定位：面板仍是 `justifyContent:
   * 'flex-end'` 压底的普通流内盒子，高度由内容撑出（窄屏说明折两行、字体放大都自适应）。
   * 踩过的坑记在这里，免得下一个人重来：绝对定位子项**不吃**父级 padding（Yoga 与 CSS 同），
   * 给 `keyboardArea` 加 `paddingBottom` 对绝对定位的面板零作用；`onLayout` 回报高度再回灌
   * 固定 `height` 会把内容层反压，量一次缩一次（235 → 211）。
   */
  // 键盘在场时它已经盖住了导航栏：只留 12 的下限，不再重复加 `bottomInset`（否则导航栏高度算两次）
  const panelBottomPadding = keyboardOpen
    ? PANEL_BOTTOM_INSET_MIN
    : PANEL_BOTTOM_INSET_MIN + Math.max(0, props.bottomInset ?? 0)

  /* ---- 进 / 出场：旧版 Modal 的 240ms drawer 曲线（`Modal.module.css:74-98`），
     面板 `translateY(8px) scale(0.97)` → 恒等，遮罩 opacity 0 → 1。 */
  const progress = useRef(new Animated.Value(0)).current
  const [mounted, setMounted] = useState(props.visible)
  const drawerMs = tokens.motion.drawerMs
  const drawerEase = tokens.motion.easeDrawerBezier
  useEffect(() => {
    const easing = Easing.bezier(drawerEase[0], drawerEase[1], drawerEase[2], drawerEase[3])
    if (props.visible) {
      if (!mounted) {
        setMounted(true)
        return
      }
      let cancelled = false
      const play = (duration: number): void => {
        Animated.timing(progress, { toValue: 1, duration, easing, useNativeDriver: true }).start()
      }
      // `prefers-reduced-motion: reduce` → 直接到终态（`Modal.module.css:88-92`）
      AccessibilityInfo.isReduceMotionEnabled()
        .then((reduced) => {
          if (!cancelled) {
            play(reduced ? tokens.motion.reducedMs : drawerMs)
          }
        })
        .catch(() => {
          if (!cancelled) {
            play(drawerMs)
          }
        })
      return () => {
        cancelled = true
        progress.stopAnimation()
      }
    }
    if (!mounted) {
      return
    }
    const animation = Animated.timing(progress, { toValue: 0, duration: drawerMs, easing, useNativeDriver: true })
    animation.start(({ finished }) => {
      if (finished) {
        setMounted(false)
      }
    })
    return () => animation.stop()
  }, [props.visible, mounted, progress, drawerMs, drawerEase, tokens.motion.reducedMs])

  const panelMotion = {
    opacity: progress,
    transform: [
      { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [8, 0] }) },
      { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [0.97, 1] }) },
    ],
  }

  /* ---- 两层页面：旧版点一行是 push 一层新抽屉（`PersonaDrawer` / `ChatBackgroundPage`），
     RN 侧在同一份面板里换内容 —— 第一层是列表首屏，第二层是提示词页 / 背景页。 */
  const [page, setPage] = useState<SheetPage>(SHEET_PAGE.list)
  // 关掉就退回第一层：下次打开仍旧是旧版的列表首屏
  useEffect(() => {
    if (!props.visible) {
      setPage(SHEET_PAGE.list)
    }
  }, [props.visible])

  /* ---- 提示词：计数与脏判定都按 trim 后的正文算（`promptLimit.ts:69-107` 的同一口径）。
     只驱动显示：能不能存由调用方的 `onSave` 是否存在 + 是否超长决定。 */
  const promptText = props.prompt.draft.trim()
  const promptCount = [...promptText].length
  const promptOversized = promptCount > PROMPT_MAX_CHARS
  const promptWarn = !promptOversized && promptCount >= PROMPT_WARN_CHARS
  const promptDirty = promptText !== props.prompt.saved.trim()
  const promptBusy = props.prompt.busy === true
  const promptCanSave = promptDirty && !promptBusy && !promptOversized && props.prompt.onSave !== undefined
  const [cardFocused, setCardFocused] = useState(false)

  const background = props.background
  const backgroundBusy = background.busy === true
  const backgroundEnabled = props.hasSession && !backgroundBusy
  const hasImage = background.imageUri !== null
  // 预览层只有「有图 + 选了自定义」时才有内容；预设渐变是 CSS linear-gradient，RN 画不出来（见 gaps）
  const previewHasLayer = background.style === 'custom' && hasImage
  // `.previewMask`（`:251-260`）`background-color: #fff; opacity: var(--chat-background-mask)`；
  // 蒙版透明度 = 1 − 淡化值 / 100（`sessionBackground.ts:205` `maskAlphaOf`）
  const previewMaskOpacity = Math.round((1 - background.opacity / 100) * 1000) / 1000
  const previewCaption = previewHasLayer
    ? backgroundStyleLabel(background.style)
    : background.style === 'default'
      ? I18N.chatBackgroundPreviewEmpty
      : backgroundStyleLabel(background.style)

  const close = (): void => {
    if (promptBusy || backgroundBusy) {
      return
    }
    props.onClose()
  }

  /** 第二层的返回：退回第一层（旧版是关掉上层抽屉）。忙碌中同样不响应 */
  const back = (): void => {
    if (promptBusy || backgroundBusy) {
      return
    }
    setPage(SHEET_PAGE.list)
  }

  return (
    <RNModal
      visible={mounted}
      transparent
      animationType="none"
      statusBarTranslucent
      // 安卓返回键：第二层先退回第一层，第一层才关抽屉（旧版每层抽屉各吃一次返回）
      onRequestClose={page === SHEET_PAGE.list ? props.onClose : back}
    >
      {/* 遮罩层：旧版 Modal `.overlay`（`Modal.module.css:1-13`）—— fixed / inset 0 / flex 居中；
          RN 侧改成「铺满 + 内容压到底部」（`.drawer[role='dialog']` 的 `margin: auto auto 0`） */}
      <View
        testID={CHAT_SETTINGS_IDS.sheet}
        style={styles.overlay}
        pointerEvents={props.visible ? 'auto' : 'none'}
      >
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { backgroundColor: tokens.color.overlay, opacity: progress }]}
        />
        {/* 点遮罩关闭（旧版 `Modal.tsx` 的 target === currentTarget 判定） */}
        <Pressable
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel={I18N.close}
          disabled={promptBusy || backgroundBusy}
          onPress={close}
        />
        <KeyboardAvoidingView
          pointerEvents="box-none"
          style={[styles.keyboardArea, keyboardOpen ? { paddingBottom: keyboardInset } : null]}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          <Animated.View
            style={[
              styles.panel,
              {
                // 平板 / 横屏：居中并限宽（旧版 `max-width: 520px; margin: 0 auto`）
                alignSelf: 'center',
                width: '100%',
                maxWidth: PANEL_MAX_WIDTH,
                maxHeight: panelMaxHeight,
                // 底部内边距 = 12 + 导航栏高度，推导与踩坑见上方 `panelBottomPadding`
                paddingBottom: panelBottomPadding,
                backgroundColor: tokens.color.bgElevated,
                // `box-shadow: inset 0 1px 0 var(--dsw-alias-border-l1), 0 -8px 32px rgba(0,0,0,.16)`
                // （`:27-29`）：inset 那层 RN 画不出来，用 1px 上边框等价表达；外阴影取第二层，
                // blur 32 → shadowRadius 16（与 tokens.shadow.popover 的换算口径一致）
                borderTopWidth: 1,
                borderTopColor: tokens.color.borderSoft,
                shadowColor: tokens.palette.bluish1000,
                shadowOffset: { width: 0, height: -8 },
                shadowOpacity: 0.16,
                shadowRadius: 16,
                elevation: 16,
              },
              panelMotion,
            ]}
          >
            {/* 内容层：纯容器，不测高度也不给高度，面板高度由它自然撑出。 */}
            <View style={styles.panelContent}>
              {/* 拖拽把手：`.grabber`（`:58-66`）`40×4 / margin: 8px auto 0 / 圆角 2 / 三级文字色 / opacity .5` */}
            <View style={[styles.grabber, { backgroundColor: tokens.color.textMuted }]} />
            {/* 标题区：`.head`（`:68-72`）`margin: 10px 52px 14px 20px`（右侧 52 给关闭钮让位） */}
            <View
              style={[
                styles.head,
                // 旧版 `.head`（`:68-72`）`margin: 10px 52px 14px 20px`：标题左边界**恒为 20dp**
                // （基准图实测 20..89dp；行卡片才是 12dp，两者不是一个值，不能共用）。
                // 之前这里跟着窄屏档取 `tokens.space.md`(12)，在 360dp 机上把标题左移了 8dp，已删。
                // 第二层：左边让位给返回钮。
                page === SHEET_PAGE.list ? null : styles.headWithBack,
              ]}
            >
              {/* 第二层页头：返回钮占旧版 `.head` 左侧的位置（32×32 触控区、图标 14）。
                  图标用真图标 `IconChevronLeftOutline14`（`packages/ui-native/src/icons/icons14.tsx`，
                  由朝右那枚按 x → 14 − x 做水平镜像得来）；此前是拿朝右的 chevron 套
                  `transform: scaleX(-1)`，那会把整个 14×14 画布连描边一起翻，且多一层 wrapper View。 */}
              {page === SHEET_PAGE.list ? null : (
                <Pressable
                  testID={CHAT_SETTINGS_IDS.back}
                  accessibilityRole="button"
                  accessibilityLabel={I18N.back}
                  onPress={back}
                  hitSlop={tokens.control.hitSlop}
                  style={({ pressed }) => [
                    styles.headBack,
                    { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent' },
                  ]}
                >
                  <IconChevronLeftOutline14 size={14} color={tokens.color.text} />
                </Pressable>
              )}
              <Text style={[styles.heading, { color: tokens.color.text }]} numberOfLines={1}>
                {page === SHEET_PAGE.list
                  ? I18N.sheetTitle
                  : page === SHEET_PAGE.prompt
                    ? I18N.promptTitle
                    : I18N.chatBackgroundPageTitle}
              </Text>
            </View>
            {/* 右上角 X：`:48-55` `position: absolute; top: 12px; right: 10px; width/height: 36px`，
                图标 16px（`PersonaDrawer.module.css:60-63` `button svg { 16px }`） */}
            <Pressable
              testID={CHAT_SETTINGS_IDS.close}
              accessibilityRole="button"
              accessibilityLabel={I18N.close}
              onPress={close}
              hitSlop={tokens.control.hitSlop}
              style={({ pressed }) => [
                styles.headClose,
                { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent' },
              ]}
            >
              <IconCloseOutline16 size={14} color={tokens.color.text} />
            </Pressable>

            <ScrollView
              // 换层重挂一次：滚动位置回到顶部（旧版每层抽屉各自从顶部开始）
              key={page}
              style={styles.scroll}
              keyboardShouldPersistTaps="handled"
            >
              {/* ── 第一层：功能列表（旧版抽屉首屏）`.list`（`:89-93` `padding: 0 12px`） ── */}
              {page === SHEET_PAGE.list ? (
                <View style={styles.list}>
                  {/* 行一：自定义提示词（`.row` `:100-114`） */}
                  <Pressable
                    testID={CHAT_SETTINGS_IDS.promptRow}
                    accessibilityRole="button"
                    accessibilityLabel={`${I18N.chatSettingsPrompt}，${I18N.chatSettingsPromptSubtitle}`}
                    onPress={() => setPage(SHEET_PAGE.prompt)}
                    style={({ pressed }) => [
                      styles.row,
                      { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent' },
                    ]}
                  >
                    <View style={styles.rowText}>
                      <Text style={[styles.rowLabel, { color: tokens.color.text }]} numberOfLines={1}>
                        {I18N.chatSettingsPrompt}
                      </Text>
                      <Text style={[styles.rowSubtitle, { color: tokens.color.textMuted }]} numberOfLines={2}>
                        {I18N.chatSettingsPromptSubtitle}
                      </Text>
                    </View>
                    <View style={styles.rowChevron}>
                      <IconChevronRightOutline14 size={14} color={tokens.color.textMuted} />
                    </View>
                  </Pressable>
                  {/* 行二：聊天背景（`:96-98` `.row + .row { border-top: 1px solid --dsw-alias-border-l1 }`；
                      没有会话时整行禁用并说明原因 `ChatSettings.tsx:136-145`） */}
                  <Pressable
                    testID={CHAT_SETTINGS_IDS.backgroundRow}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: !props.hasSession }}
                    accessibilityLabel={`${I18N.chatSettingsBackground}，${
                      props.hasSession ? I18N.chatSettingsBackgroundSubtitle : I18N.chatSettingsBackgroundNeedsSession
                    }`}
                    disabled={!props.hasSession}
                    onPress={() => setPage(SHEET_PAGE.background)}
                    style={({ pressed }) => [
                      styles.row,
                      styles.rowDivided,
                      {
                        backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent',
                        borderTopColor: tokens.color.borderSoft,
                        // `.row:disabled`（`:120-123`）`opacity: .45`
                        opacity: props.hasSession ? 1 : 0.45,
                      },
                    ]}
                  >
                    <View style={styles.rowText}>
                      <Text style={[styles.rowLabel, { color: tokens.color.text }]} numberOfLines={1}>
                        {I18N.chatSettingsBackground}
                      </Text>
                      <Text style={[styles.rowSubtitle, { color: tokens.color.textMuted }]} numberOfLines={2}>
                        {props.hasSession
                          ? I18N.chatSettingsBackgroundSubtitle
                          : I18N.chatSettingsBackgroundNeedsSession}
                      </Text>
                    </View>
                    {/* `.rowValue`（`:147-153`）：13px/20px、三级色、`margin-left: 8px` */}
                    <Text style={[styles.rowValue, { color: tokens.color.textMuted }]} numberOfLines={1}>
                      {backgroundStyleLabel(background.style)}
                    </Text>
                    <View style={styles.rowChevron}>
                      <IconChevronRightOutline14 size={14} color={tokens.color.textMuted} />
                    </View>
                  </Pressable>
                </View>
              ) : null}

              {/* ══════════════ 第二层：自定义提示词页（旧版 `PersonaDrawer` 抽屉） ══════════════ */}
              {page === SHEET_PAGE.prompt ? (
                <View style={styles.personaSection}>
                  {/* 旧版 `PersonaDrawer` 的 `.head`（`:77-122`）是「56×56 图标块 + 20px/28px/600 标题 +
                      `margin-top: 2px` 的 13px/18px 说明」三件套；RN 侧标题已经在页头（与第一层同一个位置、
                      同一个字号），这里只留说明，页内那份大标题和图标块一起删掉 —— 这就是「自定义提示词」
                      重复出现两次的那一份。 */}
                  <Text
                    style={[styles.personaSubtitle, { color: tokens.color.textSecondary, paddingHorizontal: bodyPadding }]}
                    numberOfLines={3}
                  >
                    {I18N.promptDescription}
                  </Text>

                  {/* `.body`（`:126-135`）`gap: 12px; padding: 0 16px`（窄屏 `:297-299` `0 12px`） */}
                  <View style={[styles.personaBody, { paddingHorizontal: bodyPadding }]}>
                    {/* `.card`（`:141-151`）`height: 252px; padding: 14px 14px 10px; gap: 8px;
                        border: 1px solid --dsw-alias-border-l2; border-radius: 14px; background: --dsw-specific-input-major`；
                        `:focus-within`（`:154-157`）描边换品牌蓝（外圈 1px ring 见 gaps） */}
                    <View
                      style={[
                        styles.card,
                        {
                          borderColor: cardFocused ? tokens.color.accent : tokens.color.border,
                          backgroundColor: tokens.color.inputBg,
                        },
                      ]}
                    >
                      <TextInput
                        testID={CHAT_SETTINGS_IDS.promptInput}
                        value={props.prompt.draft}
                        onChangeText={props.prompt.onChange}
                        placeholder={I18N.promptPlaceholder}
                        placeholderTextColor={tokens.color.textMuted}
                        multiline
                        // `textarea[ maxLength ]`：2 倍上限（`promptLimit.ts:34`），挡「继续输入」不挡粘贴
                        maxLength={PROMPT_MAX_UTF16_UNITS}
                        editable={!promptBusy}
                        onFocus={() => setCardFocused(true)}
                        onBlur={() => setCardFocused(false)}
                        accessibilityLabel={I18N.promptTitle}
                        // `.input`（`:159-174`）`font-size: 16px; line-height: 1.7`（16 × 1.7 = 27.2 → 27）
                        style={[styles.input, { color: tokens.color.text }]}
                        textAlignVertical="top"
                      />
                      {/* `.cardFooter`（`:185-192`）`justify-content: space-between; gap: 8px; min-height: 18px` */}
                      <View style={styles.cardFooter}>
                        {/* `.count`（`:194-200`）13px/18px、等宽数字、三级色；
                            `countWarn`（`:203-205`）= `--dsw-static-amber-500`；`countOver`（`:207-209`）= 错误色 */}
                        <Text
                          testID={CHAT_SETTINGS_IDS.promptCount}
                          style={[
                            styles.count,
                            {
                              color: promptOversized
                                ? tokens.color.danger
                                : promptWarn
                                  ? tokens.palette.amber500
                                  : tokens.color.textMuted,
                            },
                          ]}
                        >
                          {`${promptCount} / ${PROMPT_MAX_CHARS}`}
                        </Text>
                        {/* `.tooLong`（`:212-217`）右对齐错误色；只在存量超长时出现，且**不截断**用户内容 */}
                        {promptOversized ? (
                          <Text
                            testID={CHAT_SETTINGS_IDS.promptTooLong}
                            accessibilityRole="alert"
                            style={[styles.tooLong, { color: tokens.color.danger }]}
                            numberOfLines={1}
                          >
                            {I18N.promptTooLong.replace('{max}', String(PROMPT_MAX_CHARS))}
                          </Text>
                        ) : null}
                      </View>
                    </View>

                    {/* `.failed`（`:219-224`）保存失败一行红字 */}
                    {props.prompt.failed === true ? (
                      <Text
                        testID={CHAT_SETTINGS_IDS.promptFailed}
                        accessibilityRole="alert"
                        style={[styles.failed, { color: tokens.color.danger }]}
                      >
                        {I18N.personaSaveFailed}
                      </Text>
                    ) : null}

                    {/* `.actions`（`:236-243`）`flex-wrap: wrap; justify-content: space-between;
                        gap: 10px 12px; padding-bottom: 16px` */}
                    <View style={styles.actions}>
                      {/* `.scope`（`:246-256`）ⓘ + 一行小字：13px/18px、三级色、不压缩不折行 */}
                      <Text style={[styles.promptScope, { color: tokens.color.textMuted }]}>
                        {I18N.promptScope}
                      </Text>
                      {/* `.buttons`（`:264-269`）`margin-left: auto; gap: 8px`；
                          `.buttons button`（`:284-287`）`min-width: 84px`（窄屏 `:305-307` 72） */}
                      <View style={styles.buttons}>
                        <SheetButton
                          testID={CHAT_SETTINGS_IDS.promptCancel}
                          label={I18N.personaDiscard}
                          tone="cancel"
                          height={tokens.control.height.l}
                          minWidth={narrow ? 72 : 84}
                          disabled={promptBusy}
                          onPress={() => {
                            if (props.prompt.onCancel !== undefined) {
                              props.prompt.onCancel()
                            } else {
                              close()
                            }
                          }}
                        />
                        <SheetButton
                          testID={CHAT_SETTINGS_IDS.promptSave}
                          // 旧版：有未保存改动时按钮写「保存」，无改动时写「已保存」（`PersonaDrawer.tsx:142`）
                          label={promptDirty ? I18N.personaSave : I18N.promptSaved}
                          tone="primary"
                          height={tokens.control.height.l}
                          minWidth={narrow ? 72 : 84}
                          disabled={!promptCanSave}
                          onPress={() => props.prompt.onSave?.()}
                        />
                      </View>
                    </View>
                  </View>
                </View>
              ) : null}

              {/* ══════════════ 第二层：聊天背景页（旧版 `ChatBackgroundPage` 整页） ══════════════ */}
              {page === SHEET_PAGE.background ? (
                <View
                  style={[styles.backgroundSection, { paddingHorizontal: bodyPadding }]}
                >
                  {/* `.preview`（`ChatSettings.module.css:227-234`）`height: 132px; border-radius: 14px;
                      border: 1px solid --dsw-alias-border-l1; background-color: --dsw-alias-bg-layer-2` */}
                  <View
                    testID={CHAT_SETTINGS_IDS.preview}
                    accessible
                    accessibilityRole="image"
                    accessibilityLabel={I18N.chatBackgroundPreview}
                    style={[
                      styles.preview,
                      {
                        borderColor: tokens.color.borderSoft,
                        backgroundColor: tokens.color.bgElevated,
                      },
                    ]}
                  >
                    {/* `.previewLayer`（`:237-249`）：铺满 + `background-size: cover` + `filter: blur(…)`
                        + `.previewEmpty`（`:262-265`）无图时换 `--dsw-alias-interactive-bg-hover` */}
                    {previewHasLayer && background.imageUri !== null ? (
                      <Image
                        source={{ uri: background.imageUri }}
                        resizeMode="cover"
                        // RN 的 blurRadius 就是 CSS `filter: blur()` 的同义项（像素口径一致）
                        blurRadius={background.blur}
                        style={StyleSheet.absoluteFill}
                      />
                    ) : (
                      <View style={[StyleSheet.absoluteFill, { backgroundColor: tokens.color.interactiveHover }]} />
                    )}
                    {/* `.previewMask`（`:251-260`）`background-color: #fff; opacity: var(--chat-background-mask)` */}
                    {previewHasLayer ? (
                      <View
                        pointerEvents="none"
                        style={[
                          StyleSheet.absoluteFill,
                          { backgroundColor: tokens.palette.bluish00, opacity: previewMaskOpacity },
                        ]}
                      />
                    ) : null}
                    {/* `.previewText`（`:267-277`）铺满 + 纵向居中 + `padding: 0 16px` */}
                    <View style={styles.previewText}>
                      {/* `.previewBubble`（`:279-288`）`align-self: flex-start; max-width: 78%;
                          padding: 7px 12px; border-radius: 12px; 13px/20px; 浮起面底; 一层阴影` */}
                      <View
                        style={[
                          styles.previewBubble,
                          {
                            backgroundColor: tokens.color.bgElevated,
                            shadowColor: tokens.palette.bluish1000,
                          },
                        ]}
                      >
                        <Text style={[styles.previewBubbleText, { color: tokens.color.text }]}>
                          {I18N.contentCaveat}
                        </Text>
                      </View>
                      {/* `.previewCaption`（`:290-295`）`margin-top: 8px; 11px/16px; 三级色` */}
                      <Text style={[styles.previewCaption, { color: tokens.color.textMuted }]} numberOfLines={1}>
                        {previewCaption}
                      </Text>
                    </View>
                  </View>

                  {/* 旧版 `.section`（`:299-301`）`margin-top: 18px`；页头写的就是「聊天背景」，
                      `.sectionTitle`（`:303-310`）在原地再写一遍就是第二处重复，删掉直接进四宫格。 */}
                  <View style={styles.section}>
                    {/* `.grid`（`:313-317`）`flex-wrap: wrap; margin: -5px` */}
                    <View style={styles.grid}>
                      {CHAT_BACKGROUND_STYLE_KEYS.map((style) => {
                        const active = background.style === style
                        return (
                          <Pressable
                            key={style}
                            testID={chatBackgroundStyleTestId(style)}
                            accessibilityRole="button"
                            accessibilityState={{ selected: active, disabled: !backgroundEnabled }}
                            accessibilityLabel={backgroundStyleLabel(style)}
                            disabled={!backgroundEnabled}
                            onPress={() => background.onSelectStyle(style)}
                            style={({ pressed }) => [
                              styles.tile,
                              {
                                width: tileWidth,
                                // `.tile`（`:319-332`）`border: 2px solid transparent; border-radius: 12px`
                                borderColor: active ? tokens.color.text : 'transparent',
                                opacity: pressed && backgroundEnabled ? 0.85 : 1,
                              },
                            ]}
                          >
                            {/* `.tileArt`（`:338-345`）`height: 64px; border-radius: 9px; cover;
                                background-color: --dsw-alias-interactive-bg-hover`；
                                `.tileArtEmpty`（`:347-349`）的线性渐变在 RN 里无法表达（见 gaps） */}
                            <View
                              style={[
                                styles.tileArt,
                                {
                                  backgroundColor:
                                    style === 'default' ? tokens.color.bgElevated : tokens.color.interactiveHover,
                                },
                              ]}
                            />
                            {/* `.tileLabel`（`:351-358`）`padding: 6px 2px 8px; 12px/18px; 居中; label-secondary` */}
                            <Text style={[styles.tileLabel, { color: tokens.color.textSecondary }]} numberOfLines={1}>
                              {backgroundStyleLabel(style)}
                            </Text>
                            {/* `.tileCheck`（`:361-374`）右上角 20×20 白底圆 + 一层阴影 + 主文字色打勾 */}
                            {active ? (
                              <View
                                style={[
                                  styles.tileCheck,
                                  { backgroundColor: tokens.palette.bluish00, shadowColor: tokens.palette.bluish1000 },
                                ]}
                              >
                                <IconCheckOutline16 size={16} color={tokens.color.text} />
                              </View>
                            ) : null}
                          </Pressable>
                        )
                      })}
                    </View>

                    {/* `.upload`（`:378-392`）`width: 100%; margin-top: 12px; padding: 10px 12px;
                        border: 1px dashed --dsw-alias-border-l1; border-radius: 12px`；
                        `.uploadActive`（`:394-397`）描边改实线 + 主文字色 */}
                    <Pressable
                      testID={CHAT_SETTINGS_IDS.upload}
                      accessibilityRole="button"
                      accessibilityState={{
                        selected: background.style === 'custom',
                        disabled: background.onUpload === undefined || !backgroundEnabled,
                      }}
                      accessibilityLabel={`${I18N.chatBackgroundUpload}，${I18N.chatBackgroundUploadHint}`}
                      disabled={background.onUpload === undefined || !backgroundEnabled}
                      onPress={() => background.onUpload?.()}
                      style={({ pressed }) => [
                        styles.upload,
                        {
                          borderColor: background.style === 'custom' ? tokens.color.text : tokens.color.borderSoft,
                          borderStyle: background.style === 'custom' ? ('solid' as const) : ('dashed' as const),
                          opacity: (background.onUpload === undefined ? 0.45 : 1) * (pressed ? 0.85 : 1),
                        },
                      ]}
                    >
                      {/* `.uploadThumb`（`:399-408`）/ `.uploadIcon`（`:410-421`）：40×40、圆角 8、
                          `margin-right: 10px`、底 `--dsw-alias-interactive-bg-hover` */}
                      {hasImage && background.imageUri !== null ? (
                        <Image
                          source={{ uri: background.imageUri }}
                          resizeMode="cover"
                          style={[styles.uploadThumb, { backgroundColor: tokens.color.interactiveHover }]}
                        />
                      ) : (
                        <View style={[styles.uploadIcon, { backgroundColor: tokens.color.interactiveHover }]}>
                          <IconUploadOutline14 size={14} color={tokens.color.textSecondary} />
                        </View>
                      )}
                      <View style={styles.uploadText}>
                        {/* `.uploadLabel`（`:429-432`）14px/20px；`.uploadHint`（`:434-439`）`margin-top: 2px; 11px/16px` */}
                        <Text style={[styles.uploadLabel, { color: tokens.color.text }]} numberOfLines={1}>
                          {I18N.chatBackgroundUpload}
                        </Text>
                        <Text style={[styles.uploadHint, { color: tokens.color.textMuted }]} numberOfLines={1}>
                          {I18N.chatBackgroundUploadHint}
                        </Text>
                      </View>
                      {background.style === 'custom' && hasImage ? (
                        <View
                          style={[
                            styles.tileCheck,
                            { backgroundColor: tokens.palette.bluish00, shadowColor: tokens.palette.bluish1000 },
                          ]}
                        >
                          <IconCheckOutline16 size={16} color={tokens.color.text} />
                        </View>
                      ) : null}
                    </Pressable>

                    {/* 两根滑杆：`.slider`（`:448-450`）`margin-top: 16px` */}
                    <SettingsSlider
                      testID={CHAT_SETTINGS_IDS.opacity}
                      label={I18N.chatBackgroundFade}
                      valueText={`${background.opacity}%`}
                      labelStyle={styles.sliderLabel}
                      valueStyle={styles.sliderValue}
                      min={BACKGROUND_OPACITY_MIN}
                      max={BACKGROUND_OPACITY_MAX}
                      value={background.opacity}
                      disabled={!backgroundEnabled}
                      onChange={background.onOpacityChange}
                    />
                    <SettingsSlider
                      testID={CHAT_SETTINGS_IDS.blur}
                      label={I18N.chatBackgroundBlur}
                      valueText={`${background.blur} px`}
                      labelStyle={styles.sliderLabel}
                      valueStyle={styles.sliderValue}
                      min={BACKGROUND_BLUR_MIN}
                      max={BACKGROUND_BLUR_MAX}
                      value={background.blur}
                      disabled={!backgroundEnabled}
                      onChange={background.onBlurChange}
                    />

                    {/* `.status`（`:524-529`）`margin: 12px 0 0; 12px/18px; 三级色`；
                        `.statusError`（`:531-533`）换 `--dsw-alias-label-error`（= `state-error-primary`） */}
                    {background.status !== null && background.status !== undefined ? (
                      <Text
                        testID={CHAT_SETTINGS_IDS.status}
                        accessibilityRole={background.statusError === true ? 'alert' : 'text'}
                        style={[
                          styles.status,
                          { color: background.statusError === true ? tokens.color.danger : tokens.color.textMuted },
                        ]}
                      >
                        {background.status}
                      </Text>
                    ) : null}
                  </View>

                  {/* `.pageFooter`（`:535-539`）`margin-top: 20px`：左「设置仅对当前聊天生效」，右两颗胶囊 */}
                  <View style={styles.pageFooter}>
                    <Text style={[styles.footerScope, { color: tokens.color.textMuted }]} numberOfLines={2}>
                      {I18N.chatSettingsScope}
                    </Text>
                    {/* `.footerButtons`（`:551-559`）`gap: 8px`；页脚两颗是 `Button size="m"`（36 高、min-width 72） */}
                    <View style={styles.footerButtons}>
                      <SheetButton
                        testID={CHAT_SETTINGS_IDS.reset}
                        label={I18N.chatBackgroundReset}
                        tone="cancel"
                        height={tokens.control.height.m}
                        minWidth={72}
                        disabled={background.onReset === undefined || !backgroundEnabled}
                        onPress={() => background.onReset?.()}
                      />
                      <SheetButton
                        testID={CHAT_SETTINGS_IDS.save}
                        label={I18N.chatBackgroundSave}
                        tone="primary"
                        height={tokens.control.height.m}
                        minWidth={72}
                        disabled={background.onSave === undefined || !backgroundEnabled}
                        onPress={() => background.onSave?.()}
                      />
                    </View>
                  </View>
                </View>
              ) : null}

              {/* 抽屉底部一行「设置仅对当前聊天生效」：`.scope`（`ChatSettings.module.css:163-175`）
                  `margin: 12px 22px 4px; 12px/18px; 三级色`。实测基准图：整块左起 22dp、ⓘ 16dp、
                  与文字间隔 4dp、文字 12dp 三级色。只在第一层出现（第二层的同一句话在背景页页脚里）。 */}
              {page === SHEET_PAGE.list ? (
                <View style={styles.sheetScope}>
                  <InfoDot color={tokens.color.textMuted} />
                  <Text
                    testID={CHAT_SETTINGS_IDS.scopeNote}
                    style={[styles.sheetScopeText, { color: tokens.color.textMuted }]}
                    numberOfLines={2}
                  >
                    {I18N.chatSettingsScope}
                  </Text>
                </View>
              ) : null}
            </ScrollView>
            </View>
          </Animated.View>
        </KeyboardAvoidingView>
      </View>
    </RNModal>
  )
}

/* ------------------------------------------------------------------ 样式 */

const styles = StyleSheet.create({
  /**
   * 对应旧版 `Modal.module.css:1-13` `.overlay`：铺满 + `z-index: 1000`。
   * 区别只在纵向对齐：旧抽屉靠 `margin: auto auto 0` 压到底部（`ChatSettings.module.css:22`），
   * 这里直接给 `justifyContent: 'flex-end'`。
   */
  overlay: { flex: 1, justifyContent: 'flex-end' },
  /**
   * 对应旧版 `ChatSettings.tsx:101-105` 里 `Modal` 的居中容器 + `.drawer[role='dialog']`
   * （`ChatSettings.module.css:18-30`）的 `max-width: 520px` / 顶部圆角 20 / 浮起面底 / 一层外阴影。
   * 具体数值（宽度、圆角、阴影、底部内边距）在渲染处按令牌给，这里只留轴与裁切。
   */
  keyboardArea: { width: '100%', flex: 1, justifyContent: 'flex-end' },
  /**
   * 对应旧版 `.drawer[role='dialog']`（`ChatSettings.module.css:18-30`）：
   * `box-sizing: border-box; width: 100%; max-width: 520px; overflow: hidden;
   *  border-radius: 20px 20px 0 0; background: --dsw-alias-bg-layer-2`。
   * 宽度 / 最大宽度 / 圆角 / 底色 / 阴影 / 底部内边距都在渲染处（依赖窗口尺寸与安全区）。
   */
  panel: {
    flexDirection: 'column',
    overflow: 'hidden',
    // `border-radius: 20px 20px 0 0`（`:25`）
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
  },
  /**
   * 面板内部的内容层：只管竖排。**不给高度、不参与压缩**（`flexShrink: 0`），
   * 面板高度就由它自然撑出，绝不会出现「测量 → 固定高度 → 反压内容 → 越量越小」的自锁。
   */
  panelContent: { flexDirection: 'column', flexShrink: 0 },
  /**
   * 对应旧版 `.grabber`（`ChatSettings.module.css:58-66`）：
   * `width: 40px; height: 4px; margin: 8px auto 0; border-radius: 2px; opacity: .5`。
   * 底色（`--dsw-alias-label-tertiary` = `tokens.color.textMuted`）在渲染处给。
   */
  grabber: {
    width: 40,
    height: 4,
    marginTop: 8,
    borderRadius: 2,
    opacity: 0.5,
    alignSelf: 'center',
  },
  /**
   * 对应旧版 `.head`（`ChatSettings.module.css:68-72`）：`display: flex; align-items: center;
   *  margin: 10px 52px 14px 20px`。
   */
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 10,
    marginBottom: 14,
    marginLeft: 20,
    marginRight: 52,
  },
  /** 第二层页头：左侧让出返回钮，标题跟在其后（实测旧版第一层标题左起 20dp，这里 = 6 + 32 + 2 = 40） */
  headWithBack: { marginLeft: 6, marginRight: 52 },
  /** 第二层的返回钮：32×32 圆角方形触控区（图标 14，真图标 `IconChevronLeftOutline14`），按下换 hover 底（在渲染处给） */
  headBack: {
    width: 32,
    height: 32,
    marginRight: 2,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /**
   * 对应旧版 `.heading`（`ChatSettings.module.css:80-85`）：
   * `font-size: 17px; line-height: 24px; font-weight: 600; color: --dsw-alias-label-primary`
   * （= `tokens.type.title` 的尺寸 + 600 字重）。
   */
  heading: {
    fontSize: 17,
    lineHeight: 24,
    // CSS 写的是 600，但旧 APK 在这台机器上实际渲染的墨迹量与 500 对得上（500 → 3652、600 → 4953、
    // 旧版 3501，单位：标题区深色像素数）。以 APK 为准取 500；若换机型字体带真 600 字重，需复核。
    fontWeight: '500',
    flexShrink: 1,
  },
  /**
   * 对应旧版 `.drawer[role='dialog'] > div:first-child button`（`ChatSettings.module.css:48-55`）：
   * `position: absolute; top: 12px; right: 10px; width: 36px; height: 36px; margin: 0`
   * （圆角按 `IconButton` 的 `border-radius: 50%` 收成 18）。
   */
  headClose: {
    position: 'absolute',
    top: 12,
    right: 10,
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /**
   * 抽屉内容滚动区：`.drawer` 是 `overflow: hidden` + 内层滚动，RN 里由 ScrollView 承接。
   * **不再给内容加底部内边距**：旧版第一层内容高 247dp = 把手 12 + 页头 48 + 两行 141 +
   * 底部说明 34 + 面板 `paddingBottom` 12；此前多出来的 8dp 内容底部内边距会把整块面板顶高
   * （装机实测面板高 256dp、顶边 504dp，旧版 247 / 489），已删。
   */
  scroll: { flexGrow: 0, flexShrink: 1 },
  /** 对应旧版 `.list`（`ChatSettings.module.css:89-93`）：`display: flex; flex-direction: column; padding: 0 12px` */
  list: { flexDirection: 'column', paddingHorizontal: 12 },
  /**
   * 对应旧版 `.row`（`ChatSettings.module.css:100-114`）：
   * `display: flex; align-items: center; width: 100%; box-sizing: border-box;
   *  padding: 14px 10px; margin: 0; border: 0; border-radius: 10px; background: transparent`。
   * `:hover`（`:116-118`）换 `--dsw-alias-interactive-bg-hover`（RN 落在按下态）。
   */
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    paddingVertical: 14,
    paddingHorizontal: 10,
    borderRadius: 10,
  },
  /** 对应旧版 `.row + .row`（`ChatSettings.module.css:96-98`）：`border-top: 1px solid --dsw-alias-border-l1` */
  rowDivided: { borderTopWidth: 1 },
  /** 对应旧版 `.rowText`（`:126-131`）：`flex-direction: column; flex: 1; min-width: 0` */
  rowText: { flexDirection: 'column', flex: 1, minWidth: 0 },
  /** 对应旧版 `.rowLabel`（`:133-138`）：`15px/22px/500`，色 `--dsw-alias-label-primary` */
  rowLabel: { fontSize: 15, lineHeight: 22, fontWeight: '500' },
  /** 对应旧版 `.rowSubtitle`（`:140-145`）：`margin-top: 2px; 12px/18px`，色 `--dsw-alias-label-tertiary` */
  rowSubtitle: { marginTop: 2, fontSize: 12, lineHeight: 18 },
  /** 对应旧版 `.rowValue`（`:147-153`）：`flex-shrink: 0; margin-left: 8px; 13px/20px` */
  rowValue: { flexShrink: 0, marginLeft: 8, fontSize: 13, lineHeight: 20 },
  /** 对应旧版 `.rowChevron`（`:155-160`）：`flex-shrink: 0; margin-left: 4px`，色 `--dsw-alias-label-tertiary` */
  rowChevron: { flexShrink: 0, flexDirection: 'row', marginLeft: 4 },
  /**
   * 第二层「提示词页」的容器。旧版这一层是独立抽屉（`.head` 的 `padding: 14px 16px 16px` 起头）；
   * 这里页头由抽屉统一给，所以不再留 `.head` 那 14 的顶部间距，只把说明与卡片竖排。
   */
  personaSection: { flexDirection: 'column' },
  /**
   * 对应旧版 `PersonaDrawer` 的 `.subtitle`（`:117-122`）：`margin-top: 2px; 13px/18px`，
   * 色 `--dsw-alias-label-secondary`。页内大标题已挪到页头，只剩这一段说明，下面接 `.body` 的 12 gap。
   */
  personaSubtitle: { fontSize: 13, lineHeight: 18, marginBottom: 12 },
  /** 对应旧版 `.body`（`:126-135`）：`flex-direction: column; gap: 12px; padding: 0 16px` */
  personaBody: { flexDirection: 'column', gap: 12 },
  /**
   * 对应旧版 `.card`（`:141-151`）：`flex-direction: column; gap: 8px; height: 252px;
   *  padding: 14px 14px 10px; border: 1px solid --dsw-alias-border-l2; border-radius: 14px;
   *  background: --dsw-specific-input-major`（底色与描边在渲染处，随焦点态切换）。
   */
  card: {
    flexDirection: 'column',
    gap: 8,
    height: 252,
    paddingTop: 14,
    paddingHorizontal: 14,
    paddingBottom: 10,
    borderWidth: 1,
    borderRadius: 14,
  },
  /**
   * 对应旧版 `.input`（`:159-174`）：`flex: 1; min-height: 0; width: 100%; padding: 0;
   *  border: 0; background: transparent; font-size: 16px; line-height: 1.7`（16 × 1.7 = 27.2 → 27）。
   * `::placeholder`（`:180-182`）的三级色由 `placeholderTextColor` 给。
   */
  input: { flex: 1, minHeight: 0, width: '100%', padding: 0, fontSize: 16, lineHeight: 27 },
  /** 对应旧版 `.cardFooter`（`:185-192`）：`justify-content: space-between; gap: 8px; min-height: 18px` */
  cardFooter: {
    flexDirection: 'row',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    minHeight: 18,
  },
  /** 对应旧版 `.count`（`:194-200`）：`13px/18px`、`font-variant-numeric: tabular-nums`、`nowrap` */
  count: { fontSize: 13, lineHeight: 18, fontVariant: ['tabular-nums'] },
  /** 对应旧版 `.tooLong`（`:212-217`）：`13px/18px`、右对齐、错误色 */
  tooLong: { fontSize: 13, lineHeight: 18, textAlign: 'right', flexShrink: 1 },
  /** 对应旧版 `.failed`（`:219-224`）：`margin: 0; 13px/18px`、错误色 */
  failed: { fontSize: 13, lineHeight: 18 },
  /**
   * 对应旧版 `.actions`（`:236-243`）：`display: flex; flex-wrap: wrap; align-items: center;
   *  justify-content: space-between; gap: 10px 12px; padding-bottom: 16px`。
   */
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    rowGap: 10,
    columnGap: 12,
    paddingBottom: 16,
  },
  /** 对应旧版 `.scope`（`:246-256`）：`flex: 0 0 auto; 13px/18px`、三级色、不压缩 */
  promptScope: { flexShrink: 0, fontSize: 13, lineHeight: 18, maxWidth: '100%' },
  /** 对应旧版 `.buttons`（`:264-269`）：`flex-shrink: 0; margin-left: auto; gap: 8px` */
  buttons: { flexDirection: 'row', flexShrink: 0, marginLeft: 'auto', gap: 8 },
  /** 胶囊按钮的骨架（几何与配色见渲染处，逐条对应 `Button.module.css:6-9 / :24-26 / :45-48`） */
  sheetButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  /**
   * 第二层「背景页」的容器：旧版 `.pageBody`（`ChatSettings.module.css:217-223`）的左右内边距 16
   * 由渲染处给；`.section` 的 18 顶部间距不用了（页头已经给出「聊天背景」标题）。
   */
  backgroundSection: { flexDirection: 'column' },
  /**
   * 对应旧版 `.preview`（`ChatSettings.module.css:227-234`）：
   * `position: relative; height: 132px; overflow: hidden; border-radius: 14px;
   *  border: 1px solid --dsw-alias-border-l1; background-color: --dsw-alias-bg-layer-2`。
   */
  preview: {
    height: 132,
    borderRadius: 14,
    borderWidth: 1,
    overflow: 'hidden',
    position: 'relative',
  },
  /** 对应旧版 `.previewText`（`:267-277`）：铺满 + 纵向居中 + `padding: 0 16px` */
  previewText: {
    // 旧版是 `position: absolute; top/right/bottom/left: 0`（RN 没有 inset 简写，四边逐个给）
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    flexDirection: 'column',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  /**
   * 对应旧版 `.previewBubble`（`:279-288`）：`align-self: flex-start; max-width: 78%;
   *  padding: 7px 12px; border-radius: 12px; background: --dsw-alias-bg-layer-2;
   *  box-shadow: 0 1px 3px rgba(0,0,0,.08)`（单层，四参数逐个照抄）。
   */
  previewBubble: {
    alignSelf: 'flex-start',
    maxWidth: '78%',
    paddingVertical: 7,
    paddingHorizontal: 12,
    borderRadius: 12,
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.08,
    shadowRadius: 3,
    elevation: 1,
  },
  /** 气泡里的正文：`.previewBubble` 的 `font-size: 13px; line-height: 20px` */
  previewBubbleText: { fontSize: 13, lineHeight: 20 },
  /** 对应旧版 `.previewCaption`（`:290-295`）：`margin-top: 8px; 11px/16px`，三级色 */
  previewCaption: { marginTop: 8, fontSize: 11, lineHeight: 16 },
  /** 对应旧版 `.section`（`:299-301`）：`margin-top: 18px` */
  section: { marginTop: 18 },
  /** 对应旧版 `.grid`（`:313-317`）：`display: flex; flex-wrap: wrap; margin: -5px`（负边距在渲染处算进格子宽） */
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  /**
   * 对应旧版 `.tile`（`:319-332`）：`position: relative; margin: 5px; padding: 0;
   *  border: 2px solid transparent; border-radius: 12px; background: transparent; overflow: hidden`；
   * `.tileActive`（`:334-336`）描边换 `--dsw-alias-label-primary`。宽度在渲染处按算式给。
   */
  tile: {
    position: 'relative',
    margin: 5,
    padding: 0,
    borderWidth: 2,
    borderRadius: 12,
    overflow: 'hidden',
  },
  /**
   * 对应旧版 `.tileArt`（`:338-345`）：`height: 64px; border-radius: 9px;
   *  background-size: cover; background-position: center; background-color: --dsw-alias-interactive-bg-hover`。
   */
  tileArt: { height: 64, borderRadius: 9 },
  /** 对应旧版 `.tileLabel`（`:351-358`）：`padding: 6px 2px 8px; 12px/18px; 居中; label-secondary` */
  tileLabel: { paddingTop: 6, paddingBottom: 8, paddingHorizontal: 2, fontSize: 12, lineHeight: 18, textAlign: 'center' },
  /**
   * 对应旧版 `.tileCheck`（`:361-374`）：`position: absolute; top: 6px; right: 6px;
   *  width/height: 20px; border-radius: 50%; background: #fff;
   *  box-shadow: 0 1px 3px rgba(0,0,0,.2)`（单层）。
   */
  tileCheck: {
    position: 'absolute',
    top: 6,
    right: 6,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.2,
    shadowRadius: 3,
    elevation: 2,
  },
  /**
   * 对应旧版 `.upload`（`:378-392`）：`display: flex; align-items: center; width: 100%;
   *  margin-top: 12px; padding: 10px 12px; border: 1px dashed --dsw-alias-border-l1;
   *  border-radius: 12px; background: transparent`（描边样式/颜色随选中态，在渲染处）。
   */
  upload: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    marginTop: 12,
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderWidth: 1,
    borderRadius: 12,
  },
  /** 对应旧版 `.uploadThumb`（`:399-408`）：`40×40; margin-right: 10px; border-radius: 8px; cover` */
  uploadThumb: { width: 40, height: 40, marginRight: 10, borderRadius: 8, flexShrink: 0 },
  /** 对应旧版 `.uploadIcon`（`:410-421`）：`40×40; margin-right: 10px; border-radius: 8px`、居中 */
  uploadIcon: {
    width: 40,
    height: 40,
    marginRight: 10,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  /** 对应旧版 `.uploadText`（`:423-427`）：`display: flex; flex-direction: column; min-width: 0` */
  uploadText: { flexDirection: 'column', minWidth: 0, flexShrink: 1 },
  /** 对应旧版 `.uploadLabel`（`:429-432`）：`font-size: 14px; line-height: 20px` */
  uploadLabel: { fontSize: 14, lineHeight: 20 },
  /** 对应旧版 `.uploadHint`（`:434-439`）：`margin-top: 2px; 11px/16px`，三级色 */
  uploadHint: { marginTop: 2, fontSize: 11, lineHeight: 16 },
  /** 对应旧版 `.slider`（`:448-450`）：`margin-top: 16px` */
  slider: { marginTop: 16 },
  /** 对应旧版 `.sliderHead`（`:452-456`）：`display: flex; align-items: center; margin-bottom: 2px` */
  sliderHead: { flexDirection: 'row', alignItems: 'center', marginBottom: 2 },
  /** 对应旧版 `.sliderLabel`（`:458-463`）：`flex: 1; 14px/20px`，主文字色 */
  sliderLabel: { flex: 1, fontSize: 14, lineHeight: 20 },
  /** 对应旧版 `.sliderValue`（`:465-470`）：`13px/20px`、等宽数字、三级色 */
  sliderValue: { fontSize: 13, lineHeight: 20, fontVariant: ['tabular-nums'] },
  /** 对应旧版 `.sliderInput`（`:476-488`）：`width: 100%; height: 32px; margin: 0; padding: 0` */
  sliderTouch: { width: '100%', height: SLIDER_HEIGHT, justifyContent: 'center' },
  /** 对应旧版 `::-webkit-slider-runnable-track`（`:490-494`）：`height: 4px; border-radius: 2px` */
  sliderTrack: { height: SLIDER_TRACK, borderRadius: 2 },
  /**
   * 对应旧版 `::-webkit-slider-thumb`（`:496-505`）：`width/height: 22px; border-radius: 50%;
   *  margin-top: -9px; border: 1px solid rgba(0,0,0,.12); box-shadow: 0 2px 6px rgba(0,0,0,.18)`
   * （颜色在渲染处取 `palette.bluish00` / `borderThin` / `bluish1000`）。
   */
  sliderThumb: {
    position: 'absolute',
    top: (SLIDER_HEIGHT - SLIDER_THUMB) / 2,
    width: SLIDER_THUMB,
    height: SLIDER_THUMB,
    borderRadius: SLIDER_THUMB / 2,
    borderWidth: 1,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.18,
    shadowRadius: 6,
    elevation: 3,
  },
  /** 禁用态的统一弱化：旧版靠 `:disabled` 的 `opacity`，滑杆这里同样只降不透明度 */
  disabled: { opacity: 0.45 },
  /** 对应旧版 `.status`（`:524-529`）：`margin: 12px 0 0; 12px/18px`、默认三级色 */
  status: { marginTop: 12, fontSize: 12, lineHeight: 18 },
  /** 对应旧版 `.pageFooter`（`:535-539`）：`display: flex; align-items: center; margin-top: 20px` */
  pageFooter: { flexDirection: 'row', alignItems: 'center', marginTop: 20 },
  /** 对应旧版 `.footerScope`（`:541-549`）：`flex: 1; min-width: 0; 12px/18px`、三级色 */
  footerScope: { flex: 1, minWidth: 0, fontSize: 12, lineHeight: 18 },
  /** 对应旧版 `.footerButtons`（`:551-559`）：`flex-shrink: 0; gap: 8px`（`> * + * { margin-left: 8px }`） */
  footerButtons: { flexShrink: 0, flexDirection: 'row', gap: 8 },
  /**
   * 对应旧版 `.scope`（`ChatSettings.module.css:163-170`）：`margin: 12px 22px 4px; 12px/18px`、三级色，
   * 前面一枚 16 的 ⓘ。实测基准图：ⓘ 左起 22dp、文字左起 42dp（22 + 16 + 4）、文字 12dp。
   *
   * 旧版的 `margin: 12px … 4px` 在这里写成**内边距**（`paddingTop/paddingBottom`）：同一段视觉留白，
   * 但内边距算进这一行自身的高度（12 + 18 + 4 = 34），不会像外边距那样在行与行之间塌在一起。
   * 注意：面板最底下那 12dp（旧版 `.drawer` 的 `padding-bottom`）**不在**这里 —— 它是面板盒子自己的
   * 留白，只能由面板给（见 `panelBottomPadding` 处的推导），写在这一层会重演「面板矮 12」。
   */
  sheetScope: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: 12,
    paddingBottom: 4,
    paddingHorizontal: 22,
  },
  /** `.scope` 里的那行字：`12px/18px`、可折行（不与 ⓘ 抢宽度） */
  sheetScopeText: { flexShrink: 1, fontSize: 12, lineHeight: 18, marginLeft: 6 },
  /**
   * ⓘ 的占位盒：14×14，圆在盒内居中。旧版基准图实测 ⓘ 墨迹 12.7×12.7dp、水平中心 29dp、
   * 竖直中心与文字同高；文字起点 43.3dp 不变（盒 14 + 间距 6 = 20，对应此前 16 + 4）。
   */
  infoDotBox: { width: 14, height: 14, alignItems: 'center', justifyContent: 'center', flexShrink: 0 },
  /**
   * ⓘ 的外圈：直径 12.7（基准图实测）。描边 1.3 —— 第一版按比例缩到 1.05，墨迹像素 408 对旧版 492，
   * 线条偏细，所以描边不随直径缩放，保持 1.3。
   */
  infoDot: {
    width: 12.7,
    height: 12.7,
    borderRadius: 6.35,
    borderWidth: 1.3,
  },
  /** ⓘ 的竖笔：内框宽 10.1 → 圆心 5.05，笔宽 1.3 → left 4.4 */
  infoDotBar: { position: 'absolute', left: 4.4, top: 4.6, width: 1.3, height: 3.7, borderRadius: 0.65 },
  /** ⓘ 上方的点 */
  infoDotTip: { position: 'absolute', left: 4.4, top: 2.4, width: 1.3, height: 1.3, borderRadius: 0.65 },
})
