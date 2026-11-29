/**
 * 主聊天工作台的**渲染层**（W11-06；WP-E 视觉对齐旧版 `session/Welcome.tsx` + `messages/*`）。
 *
 * 纪律（11-platform-chat §7.1「UI 不拥有另一套独立状态」）：本组件不判断「该不该显示」
 * 「能不能发送」—— 那些全是 `selectWorkbench()` 的产物。唯一的副作用是**跟随滚动**
 * （`useEffect` + `listRef.scrollToEnd`），它只读 ViewModel 给出的 `scroll.pinnedToBottom`。
 *
 * WP-E 只改视觉与结构，业务判定一行没动：
 *   1. 空会话不再显示工程文案（「问题会保存在本机…」），改成旧版欢迎页：
 *      大问候语 + 快速/专家分段切换 + 底部「内容由 AI 生成，请仔细甄别」；
 *   2. 装配未完成的**纯工程诊断**从整块红框收敛成一行轻提示（输入仍然禁用，不假装可用）；
 *   3. 检查点中断横幅（「盘上只存了 N 字」）是产品语义，**原样保留**；
 *   4. 气泡换成旧版观感（用户浅蓝靠右 / 助手无边框浅底）。
 *
 * 界面偏好（快速-专家 / 智能搜索 / 一行提示）来自 `useChatPreferences()`：它是**纯视觉偏好**，
 * 不是消息状态机的一份副本，所以不放进 `WorkbenchView`（放进去就成了两套真源）。
 */
import type { ReactElement, ReactNode } from 'react'
import { useEffect, useRef } from 'react'
import { KeyboardAvoidingView, Platform, Share, StyleSheet, Text, useWindowDimensions, View } from 'react-native'

import { FlashList, type FlashListRef } from '@shopify/flash-list'
// T8：底部「内容由 AI 生成」小字被系统导航条压住（真机 bounds `[0,2226][1080,2280]`，屏幕下沿 2280）。
// 这一屏的 `props.insets` 由路由层传入，可能是 `ZERO_INSETS`（装配未就绪 / 独立挂载），
// 所以底部安全区在这里直接问 `react-native-safe-area-context`（provider 由 expo-router 的
// `ExpoRoot` 统一挂载，见 `expo-router/build/ExpoRoot.js`），不再赌调用方传对了值。
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  AppText,
  AssistantActionRow,
  AssistantNotice,
  AssistantSourceSummary,
  AssistantWait,
  ChatBubble,
  ChatModeSwitch,
  ErrorState,
  IconButton,
  IconCopyOutline16,
  IconEditOutline16,
  ReplyArea,
  ScrollToBottomButton,
  TEST_IDS,
  testId,
  useChatPreferences,
  useTokens,
  type ChatMode,
  type ChatPreferences,
  type ReplyAreaStep,
  type ReplyAreaTitle,
  type ReplyNoticeAction,
  type ReplyNoticeTone,
} from '@jingluo/ui-native'

import { BranchSwitcher } from './BranchSwitcher.js'
import {
  BranchFromHereDialog,
  BranchFromHereEntry,
  type BranchCreationResult,
} from './BranchFromHereDialog.js'
import { ChatComposer } from './ChatComposer.js'
import { humanizeChatError } from './chatErrorText.js'
import type { AttachmentTrayProps } from './AttachmentTray.js'
import { RichMessageBody, type RichCopyPayload } from './RichMessageBody.js'
import { translateUntrusted } from '../../../../../src/i18n/index.js'
import type { ChatScreenActions } from './chatScreenCore.js'
import { branchChipOf, type ChatSession, type ComposerBlockedReason, type WorkbenchView } from './chatScreenModel.js'
import { CHAT_WORKBENCH_IDS, chatInterruptedRowId } from './chatTestIds.js'
import { interruptedCharsOf, recoveryBanner, type RecoveryTone } from './checkpointRecovery.js'
import type { MessageItemView } from './chatViewModel.js'

export interface ChatWorkbenchLabels {
  readonly placeholder: string
  readonly send: string
  readonly stop: string
  readonly streaming: string
  readonly empty: string
  readonly emptyHint: string
  readonly jumpToBottom: string
  /**
   * 「回到底部」按钮在 `hasNew` 时的无障碍名称（旧版 `src/i18n/zh.ts:73`
   * `scrollToBottomHasNew`「回到底部（有新内容）」）。不给就回落同名 i18n key
   * （`translateUntrusted('scrollToBottomHasNew')`），不回落字面量。
   */
  readonly scrollToBottomHasNew?: string
  readonly blockedIme: string
  readonly blockedStreaming: string
  readonly blockedEmpty: string
  readonly blockedAssembly: string
  readonly blockedSession: string
  readonly errorTitle: string
  readonly retry: string
  readonly branchPrev: string
  readonly branchNext: string
  readonly stopped: string
  readonly failed: string
  /** 中断行的前后缀：`${前}${字数}${后}` */
  readonly interruptedPrefix: string
  readonly interruptedSuffix: string
  /** 欢迎页问候语（旧版 `welcomeMessageChat250808`）；不给就回落 `empty` */
  readonly greeting?: string
  /** 欢迎页底部小字（旧版 `contentCaveat`）；不给就回落 `emptyHint` */
  readonly caveat?: string
  /** 快速 / 专家档位文案（旧版 `modeFast` / `modeExpert`） */
  readonly modeFast?: string
  readonly modeExpert?: string
  readonly modeSwitchLabel?: string
  /** 输入区两颗胶囊的文案 */
  readonly thinking?: string
  readonly search?: string
  readonly attachLabel?: string
  readonly voiceLabel?: string
  /** 附件 / 语音能力未接入时，点一下弹出的如实说明 */
  readonly attachUnavailable?: string
  readonly voiceUnavailable?: string
  /**
   * 消息动作行文案（MSG-03 / MSG-02）。旧版真源是主词典：`t('copy')`（`UserMessage.tsx:249` /
   * `AssistantMessage.tsx:321` 的 `<CopyButton>`）、`t('editMessage')`（`UserMessage.tsx:250-258`）、
   * `t('regenerate')`（`AssistantMessage.tsx:330`）。不给就回落 `translateUntrusted('copy' | …)`。
   */
  readonly copyMessage?: string
  readonly editMessage?: string
  readonly regenerate?: string
  /**
   * 就地编辑器的「取消」按钮文案（旧版 `UserMessage.tsx:242` 的 `t('cancel')`）。
   * 不给就回落主词典 `cancel`（`src/i18n/zh.ts:25`）。
   */
  readonly cancelEdit?: string
}

export interface ChatWorkbenchBranchDialogProps {
  readonly visible: boolean
  readonly session: ChatSession
  readonly atMessageId: string
  readonly createBranch: (input: {
    readonly sessionId: string
    readonly atMessageId: string
  }) => Promise<BranchCreationResult>
  readonly onCreated: (sessionId: string) => void
  readonly onCancel: () => void
}

export interface ChatWorkbenchProps {
  readonly view: WorkbenchView
  readonly labels: ChatWorkbenchLabels
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly actions: ChatScreenActions
  /**
   * W15-04：启用富文本正文渲染（代码块行号/换行/复制/下载、公式 TeX 复制、表格 GFM 复制）。
   * 提供 `onCopyText` 或 `onDownloadCode` 或 `richText={true}` 时自动注入 `ChatBubble.renderText`。
   */
  readonly richText?: boolean
  readonly onCopyText?: (payload: RichCopyPayload) => void
  /**
   * 整条消息正文的「复制」（消息底部的复制钮）：由调用方接到真正的剪贴板端口。
   * 没给才回落到 `Share.share`（系统分享面板），那只是兜底，不是复制。
   */
  readonly onCopyMessage?: (text: string) => void
  /**
   * 受控的界面偏好（快速/专家、深度思考、智能搜索、轻提示）。给了就取代组件自带的 `useChatPreferences()`，
   * 调用方因此能把这几个开关带进请求体；不给则保持原来的纯视觉偏好。
   */
  readonly preferences?: ChatPreferences
  readonly onDownloadCode?: (payload: { readonly fileName: string; readonly text: string }) => void
  /** W15-04：在每条消息下方（与 `BranchSwitcher` 并列）提供「从这里分支」入口 */
  readonly onRequestBranchFromHere?: (messageId: string) => void
  /** W15-04：「从这里分支」确认弹层（受控，不引入内部 useState） */
  readonly branchDialog?: ChatWorkbenchBranchDialogProps | null
  /** W15-04：输入区文档附件托盘配置（透传给 `ChatComposer`） */
  readonly attachmentTray?: AttachmentTrayProps
  /**
   * 模块复刻 4：按消息 id 取助手「回复区」的展示数据（时间线 / 首字等待 / 提示条 / 来源）。
   * 与 `renderText` 同一种注入面 —— 本组件不持状态，也不改 ViewModel。
   */
  readonly replyExtras?: (messageId: string) => ChatWorkbenchReplyExtras | null
}

/**
 * 助手「回复区」的可选展示数据（模块复刻 4）。
 *
 * 为什么是**注入面**而不是直接读 ViewModel：`MessageItemView`（`chatViewModel.ts`）目前只有
 * `{ id, role, text, status, statusLabel }`，没有思考块 / 工具步骤 / 断流提示 / 来源这几档；
 * 而本文件既禁止 `useState`、也不能改 ViewModel（别人的写域）。所以沿用 `renderText` /
 * `attachmentTray` 同一套做法：外层（屏幕层 / 富文本装配）把**已经算好、已经过 i18n** 的
 * 展示数据从这里递进来；不传就是「没有回复区」，界面退回只有气泡 + 动作行。
 *
 * 每个字段对应的旧版结构出处，写在 `chat/ReplyArea.tsx` 各样式块上方。
 */
export interface ChatWorkbenchReplyExtras {
  /** 折叠标题（「正在思考…」/「已思考（用时 3 秒）」）——旧版 `ReplyArea.tsx:98-121` */
  readonly title?: ReplyAreaTitle | null
  /** 时间线步骤——旧版 `selectVisibleSteps()` 的产物 */
  readonly steps?: readonly ReplyAreaStep[] | null
  /** 首字等待——旧版 `WaitNotice.tsx`（阶段名 / 已等待秒数 / 30s、60s 追加行） */
  readonly wait?: {
    readonly phaseLabel?: string
    readonly startedAtMs?: number
    readonly formatElapsed?: (seconds: number) => string
    readonly tierLabel?: string
  } | null
  /** 断流 / 真错误提示条——旧版 `describeReply(message)` → `<Notice>` */
  readonly notice?: {
    readonly tone: ReplyNoticeTone
    readonly text: string
    readonly actions?: readonly ReplyNoticeAction[]
    readonly upstreamLabel?: string
    readonly upstream?: string
  } | null
  /** 来源摘要胶囊——旧版 `AssistantMessage.tsx:337` 的 `.summary` */
  readonly sources?: {
    readonly label: string
    readonly thumbs?: ReactNode
    readonly active?: boolean
    readonly onPress?: () => void
  } | null
}

/** 空步骤表（冻结，避免每次渲染造新数组，让 `ReplyArea` 的步骤列表引用保持稳定） */
const NO_REPLY_STEPS: readonly ReplyAreaStep[] = Object.freeze([])

/* ══════════════════════════════════════════════════════════════════════════
 * 欢迎页（空会话）版式常量
 *
 * 真源：`src/components/session/Welcome.module.css`（208 行）+ `src/app/global.css`。
 * 旧版两套断点，这里逐条照搬，不做「移动端只留一套」的简化：
 *   · `Welcome.module.css:162` `@media not all and (min-width: 768px)` —— **不满足**即移动版，
 *     即 `width >= 768` 走桌面规则（`.welcome` 的 `:28-38` 那套）；
 *   · `Welcome.module.css:150` `@media (max-width: 439px)` —— 问候语降档（`:151-155`）；
 *   · `global.css:2` / `:7-12` 的 `--message-list-max-width`：840 → 窄屏（≤1023）712。
 * ══════════════════════════════════════════════════════════════════════════ */

/** 桌面/移动分界：`Welcome.module.css:162`（`min-width: 768px` 才用桌面那套） */
const WELCOME_DESKTOP_MIN_WIDTH = 768
/** 宽屏消息列最大宽 840（`src/app/global.css:2` `--message-list-max-width`） */
const WELCOME_MAX_WIDTH = 840
/** 窄屏消息列最大宽 712（`global.css:8`，断点 `global.css:7` `max-width: 1023px`） */
const WELCOME_MAX_WIDTH_NARROW = 712
/** 上一条的断点值 1023（含边界） */
const WELCOME_NARROW_MAX_WIDTH = 1023
/** 问候语降档断点：`Welcome.module.css:150` `@media (max-width: 439px)` → 即 `< 440` */
const GREETING_COMPACT_MAX_WIDTH = 440
/**
 * 底部免责小字 11px/16px（`Welcome.module.css:190-191` `.caveat` 的 `font-size` / `line-height`）。
 * tokens 的字号阶梯最小是 12/18，没有 11 这一档，所以只能就地声明（值照抄 CSS，不是估算）。
 */
const CAVEAT_TYPE = { fontSize: 11, lineHeight: 16, fontWeight: '400' as const }
/** `.caveat` 上下各 6px（`Welcome.module.css:189` `padding: 6px 0`） */
const CAVEAT_PADDING_VERTICAL = 6
/** 同上，底部那一半（单独取名是因为底部还要再叠安全区） */
const CAVEAT_BOTTOM_PADDING = CAVEAT_PADDING_VERTICAL

/**
 * 输入列的版式宽度（旧版 `SessionView.module.css:39-57` `.inputContainer`）：
 *   · `width: calc(var(--message-list-max-width) - 64px)`（`:47`）—— 消息列宽 − 64；
 *   · `max-width: calc(100% - 32px)`（`:48`）—— 视口再窄也留左右各 16。
 * 消息列宽的真源是 `src/app/global.css:2` `--message-list-max-width: 840px` 与
 * `:7-12`（`@media (max-width: 1023px)`）的 `712px`；断点与 `tokens.layout.messageListNarrowMaxWidth` 同档，
 * `tokens.layout` 只带了行内 padding 与断点、没有带 max-width 本身，所以这两个数字照抄旧版并写明出处。
 */
const INPUT_COLUMN_MAX_WIDTH = 840 - 64
const INPUT_COLUMN_MAX_WIDTH_NARROW = 712 - 64
/** `max-width: calc(100% - 32px)` 里的左右各 16（`SessionView.module.css:48`） */
const INPUT_COLUMN_VIEWPORT_GUTTER = 16

/** 快速 / 专家两个选项的 testID（由 `testId()` 派生，不内联字面量） */
const MODE_OPTION_IDS: Readonly<Record<ChatMode, string>> = Object.freeze({
  fast: testId('chat', 'modeFast'),
  expert: testId('chat', 'modeExpert'),
})
const modeOptionTestID = (mode: ChatMode): string => MODE_OPTION_IDS[mode]

/* ══════════════════════════════════════════════════════════════════════════
 * 消息动作行的图标（MSG-03 / MSG-02）
 *
 * 旧版这两个动作行里的图标都是 16px **描边 SVG**，已由 `@jingluo/ui-native/src/icons`
 * 按旧版逐条 path 复刻，这里直接用真矢量，不再用 `View + borderWidth + transform` 拼近似：
 *   · 复制 `IconCopyOutline16`（旧版 `src/components/base/icons.tsx:50`）
 *   · 编辑 `IconEditOutline16`（`icons.tsx:120`）
 *   · 重新生成 `IconRefreshOutline16`（`icons.tsx:261`）
 * 颜色：旧版这三颗按钮都是 `IconButton` 默认档，字形色走 `color` 继承
 * `--dsw-alias-label-tertiary`（`IconButton.module.css:65-67`）= `tokens.color.textMuted`
 * （RN 没有 `currentColor` 继承，必须显式传，见 `icons/types.ts` 头注释）。
 * ══════════════════════════════════════════════════════════════════════════ */

/** 三颗按钮的 testID（走 `testId()` 派生，与 `ChatComposer` 同口径，不内联字面量） */
const COPY_ID = testId('chat', 'messageCopy')
const EDIT_ID = testId('chat', 'messageEdit')
const REGENERATE_ID = testId('chat', 'messageRegenerate')

/**
 * 把一条消息的正文送进系统剪贴板（MSG-03 / MSG-02 的「复制」）。
 *
 * 为什么是 `Share` 而不是 `Clipboard`：本项目 **没有** 装 `expo-clipboard`，
 * RN 0.88 的 core 里 `Clipboard` 已被移除，`react-native-svg`/新依赖也被禁止；
 * 平台上唯一的剪贴板实现是 `src/infrastructure/platform/clipboardAudioPort.ts`，
 * 但它的实例只挂在壳容器（`composeRoot` 的 `adapters.clipboardAudio`）上，而本组件的
 * props 面里没有这个端口（`onCopyText` 收的是富文本 payload，`kind` 只有
 * code/math-inline/math-block/table 四档，拿整条消息正文套进去等于错标语义）。
 * 所以按任务允许的兜底走 RN core 的 `Share`：系统面板里带「复制」，且不新增任何依赖。
 * 接上真正的剪贴板端口后，只需替换这一个函数体。
 */
const copyMessageText = (text: string): void => {
  void Share.share({ message: text }).catch(() => undefined)
}

const blockedLabelOf = (view: WorkbenchView, labels: ChatWorkbenchLabels): string | undefined => {
  const reason: ComposerBlockedReason | null = view.blockedReason
  switch (reason) {
    case 'ime-composing':
      return labels.blockedIme
    case 'streaming':
      return labels.blockedStreaming
    case 'empty':
      return labels.blockedEmpty
    case 'assembly-missing':
      return labels.blockedAssembly
    case 'session-missing':
      return labels.blockedSession
    default:
      return undefined
  }
}

const statusLabelOf = (item: MessageItemView, labels: ChatWorkbenchLabels): string | null => {
  // ViewModel 给的是文案 key（i18n 归 presentation），这里折成这一屏的标签
  if (item.statusLabel === null) {
    return null
  }
  return item.status === 'stopped' ? labels.stopped : item.status === 'error' ? labels.failed : null
}

const toneColors = (
  tone: RecoveryTone,
  tokens: ReturnType<typeof useTokens>
): { background: string; border: string; text: 'primary' | 'secondary' | 'muted' | 'danger' | 'warning' | 'ok' } => {
  switch (tone) {
    case 'danger':
      return { background: tokens.color.dangerBg, border: tokens.color.danger, text: 'danger' }
    case 'warning':
      return { background: tokens.color.warningBg, border: tokens.color.warning, text: 'warning' }
    case 'success':
      return { background: tokens.color.okBg, border: tokens.color.ok, text: 'ok' }
    case 'info':
    default:
      return { background: tokens.color.bgElevated, border: tokens.color.border, text: 'secondary' }
  }
}

export function ChatWorkbench(props: ChatWorkbenchProps): ReactNode {
  const tokens = useTokens()
  // T8：底部免责小字的安全区。`props.insets` 可能来自 `ZERO_INSETS`（独立挂载 / 装配未就绪），
  // 所以这里直接取设备真实 inset，两个值取大的：谁给得更准就用谁，都不给至少留 8pt 的透气底。
  const safeAreaInsets = useSafeAreaInsets()
  const view = props.view
  const labels = props.labels
  const listRef = useRef<FlashListRef<MessageItemView> | null>(null)
  const pinned = view.scroll.pinnedToBottom
  const messageCount = view.messages.length
  const { width } = useWindowDimensions()
  /**
   * L1：消息列左右行内 padding。真源是旧版 `src/app/global.css:3`
   * `--message-list-padding-horizontal: 44px`，窄屏（`global.css:7-12`，`@media (max-width: 1023px)`）36px。
   * 之前这里写死 `tokens.space.lg`（16），与 `ChatBubble` 算气泡 maxWidth 的口径对不上，
   * 用户气泡因此比旧版宽 2×(44−16)=56px。现在取 `tokens.layout`（唯一真源），
   * `ChatBubble` 用同一个值反推列内容宽，两边不再各写一份。
   */
  const messageRowPadding =
    width <= tokens.layout.messageListNarrowMaxWidth
      ? tokens.layout.messageListPaddingHorizontalNarrow
      : tokens.layout.messageListPaddingHorizontal
  // 偏好：调用方给了受控的 `preferences`（请求参数持有者）就用它，否则回落到组件自带的纯视觉偏好。
  // 两个 hook 都无条件调用（不违反 hooks 规则）；本组件自己不持 `useState`。
  const ownPreferences = useChatPreferences()
  const prefs = props.preferences ?? ownPreferences
  // 整条消息的「复制」：调用方给了剪贴板端口就写剪贴板；没给才回落到系统分享面板
  const copyMessage = props.onCopyMessage ?? copyMessageText
  /**
   * 输入列宽度上限：旧版 `.inputContainer` 的 `width: calc(var(--message-list-max-width) - 64px)`
   * （`SessionView.module.css:47`）。窄屏（≤1023）= 712 − 64 = 648，宽屏 = 840 − 64 = 776。
   * 视口那一侧的 `calc(100% - 32px)` 由外层 `inputGutter` 的左右 padding 承担（见样式块）。
   */
  const inputColumnMaxWidth =
    width <= tokens.layout.messageListNarrowMaxWidth ? INPUT_COLUMN_MAX_WIDTH_NARROW : INPUT_COLUMN_MAX_WIDTH

  // 跟随底部：只在「用户就在底部」时把新内容顶上来。上滑后 pinned=false，这里不再动滚动位置
  // （锚点判定的结果完全由 ViewModel 的 scroll 事件决定，见 chatViewModel I4）。
  useEffect(() => {
    if (pinned) {
      listRef.current?.scrollToEnd({ animated: false })
    }
  }, [pinned, messageCount])

  const recovery = recoveryBanner(view.recovery)
  const recoveryColors = toneColors(recovery.tone, tokens)
  /**
   * 只有两档横幅对用户有意义：中断（「盘上只存了 N 字」，产品语义，必须保留）与读不出来（真错误）。
   * `idle` / `loading` / `clear` 是启动自检的内部结论，常驻在顶栏就是纯工程噪音（旧版没有），
   * 一律不渲染；`unwired` 已经由下面那行「装配未完成」提示覆盖，不再重复一整块。
   */
  const showRecoveryBanner = view.recovery.kind === 'interrupted' || view.recovery.kind === 'failed'
  const isEmpty = view.empty
  /*
   * 问候语字号两档：
   *   宽屏（≥440）= 24/32/600（`Welcome.module.css:52-54` `.greeting`）→ `tokens.type.greeting`
   *   窄屏（≤439）= 20/28/**500**（`Welcome.module.css:150-155` 的 `@media` 覆盖）→ `tokens.type.greetingCompact`
   * 两档都已在 tokens 里成对声明，这里不再就地写死数字。
   */
  const greetingType = width < GREETING_COMPACT_MAX_WIDTH ? tokens.type.greetingCompact : tokens.type.greeting
  /*
   * 欢迎区外框（`.welcome`）：桌面 `Welcome.module.css:28-38`，移动 `:167-174`（`@media not all and (min-width: 768px)`）。
   *   桌面：`max-width: var(--message-list-max-width)`（840，窄屏 712）+ `margin: auto` + `padding: 0 32px 64px`
   *   移动：`max-width: none` + `margin: 0` + `padding: 0 16px env(safe-area-inset-bottom)`
   * 移动那半的 `env(safe-area-inset-bottom)` 由本文件底部的 `.caveat` 一起承担（见那里的注释）。
   */
  const welcomeFrame =
    width >= WELCOME_DESKTOP_MIN_WIDTH
      ? {
          maxWidth: width <= WELCOME_NARROW_MAX_WIDTH ? WELCOME_MAX_WIDTH_NARROW : WELCOME_MAX_WIDTH,
          paddingHorizontal: 32,
          paddingBottom: 64,
        }
      : { paddingHorizontal: 16, paddingBottom: 0 }
  /*
   * 问候语下外边距：桌面 16（`Welcome.module.css:51` `margin-bottom: 16px`），
   * 移动 14（`Welcome.module.css:181-184` `margin: 0 0 14px`）。tokens 间距阶梯有 16 与 14（`space.tight`）。
   */
  const greetingGap = width >= WELCOME_DESKTOP_MIN_WIDTH ? tokens.space.lg : tokens.space.tight
  const greeting = labels.greeting ?? labels.empty
  const caveat = labels.caveat ?? labels.emptyHint
  // 动作行文案：主词典有 copy / editMessage / regenerate（`src/i18n/zh.ts:38,49,50`），标签没给就回落主词典
  const copyLabel = labels.copyMessage ?? translateUntrusted('copy')
  const editLabel = labels.editMessage ?? translateUntrusted('editMessage')
  // 就地编辑器的「取消」：主词典有 `cancel`（`src/i18n/zh.ts:25` / `en.ts:28`），标签没给就回落它
  const cancelLabel = labels.cancelEdit ?? translateUntrusted('cancel')
  const regenerateLabel = labels.regenerate ?? translateUntrusted('regenerate')

  const useRichBody =
    props.richText === true || props.onCopyText !== undefined || props.onDownloadCode !== undefined

  const renderItem = (info: { readonly item: MessageItemView; readonly index: number }): ReactElement => {
    const item = info.item
    /** L4：这条消息此刻是否在就地编辑态（`view.editing` 是 ViewModel 的判定结果，这里只读） */
    const editingThis = item.role === 'user' && view.editing.messageId === item.id
    const chip = branchChipOf(view, item.id)
    const savedChars = interruptedCharsOf(view.recovery, item.id)
    const showBranchFromHere = props.onRequestBranchFromHere !== undefined
    // 回复区的展示数据（不传就是空：只有气泡 + 动作行）
    const extras = props.replyExtras === undefined ? null : props.replyExtras(item.id)
    const replyTitle: ReplyAreaTitle | null = extras?.title ?? null
    const replySteps: readonly ReplyAreaStep[] = extras?.steps ?? NO_REPLY_STEPS
    const replyNotice = extras?.notice ?? null
    const replySources = extras?.sources ?? null
    /**
     * 旧版 `AssistantMessage.tsx:181-184`：
     * `waiting = streaming && !view.answer && (thinkingHidden || view.steps.length === 0)`。
     * RN 侧「正文为空」= `item.text === ''`；`thinkingHidden || steps.length === 0` 收敛成
     * 「时间线上没有可见步骤」（有步骤在跑时，用户已经在时间线里看到动效，不再叠一层三点）。
     */
    const waiting =
      item.role === 'assistant' && item.status === 'streaming' && item.text === '' && replySteps.length === 0
    return (
      <View>
        {/* 时间线（思考 / 工具步骤）在正文**之前**：旧版 `AssistantMessage.tsx:311` 先 `<ReplyArea>` 再正文 */}
        {item.role !== 'assistant' || (replyTitle === null && replySteps.length === 0) ? null : (
          <View style={{ paddingHorizontal: messageRowPadding }}>
            <ReplyArea title={replyTitle} steps={replySteps} />
          </View>
        )}
        <ChatBubble
          id={item.id}
          role={item.role}
          text={item.text}
          status={item.status}
          statusLabel={statusLabelOf(item, labels)}
          streamingLabel={labels.streaming}
          // L3：附件原样透传（`MessageItemView.files` 与 `ChatBubbleFile` 结构相同，本层不做转换）
          files={item.files}
          // L4：这条消息正在编辑时，把气泡换成编辑器（同一时刻最多一条，由 ViewModel 保证）
          editing={
            view.editing.messageId === item.id
              ? {
                  draft: view.editing.draft,
                  canSend: view.editing.canSend,
                  // 有在飞的一轮时不许提交（旧版 `disabled={busy}`，`UserMessage.tsx:224`）
                  disabled: view.streaming,
                  labels: { edit: editLabel, cancel: cancelLabel, send: labels.send },
                  onChangeDraft: props.actions.changeEditDraft,
                  onSubmit: () => props.actions.commitEdit(item.id, view.editing.draft),
                  onCancel: props.actions.cancelEdit,
                }
              : undefined
          }
          // MSG-06：首条消息上方 34px 呼吸区（旧版 `UserMessage.module.css:7-9` 的 `.isFirst`）
          isFirst={info.index === 0}
          renderText={
            useRichBody
              ? (markdown: string) => (
                  <RichMessageBody
                    text={markdown}
                    onCopy={(payload) => props.onCopyText?.(payload)}
                    onDownloadCode={(payload) => props.onDownloadCode?.(payload)}
                  />
                )
              : undefined
          }
        />
        {savedChars === null ? null : (
          <View style={[styles.meta, { paddingHorizontal: messageRowPadding }]}>
            <AppText variant="caption" tone="warning" testID={chatInterruptedRowId(item.id)}>
              {`${labels.interruptedPrefix}${savedChars}${labels.interruptedSuffix}`}
            </AppText>
          </View>
        )}
        {item.role === 'user' ? (
          // L4：这条提问正在就地编辑 → 编辑器已经替换了气泡（`ChatBubble` 的 `editing` 分支），
          // 动作行与分支切换器一并不出（旧版 `UserMessage.tsx:143-260` 的 `editing ? … : …` 同一个意思）
          editingThis ? null : (
          /*
           * MSG-03（P0）：用户消息的动作行。
           * 旧版 `UserMessage.module.css:55-61` `.bottom { display:flex; align-items:center; gap:10px;
           * height:28px; margin-top:6px }`；右对齐不是 `.bottom` 自己的属性，而是父容器
           * `.container { align-items: flex-end }`（`:1-4`）把这条内容宽的行推到右边 ——
           * RN 这里 `.bottom` 是兄弟节点（不共享那个列容器），所以用 `justifyContent: flex-end` 得到同一视觉。
           * 内容是 `UserMessage.tsx:245-260` 的两个 16px 图标按钮：「复制」（`CopyButton`，正文非空才渲染）
           * 与「编辑」（`IconEditOutline16`，`disabled={busy}`），两者包在
           * `.actions`（`:63-70`：`flex; align-items:center; gap:10px; opacity:0`；
           * `&:focus-within { opacity: 1 }`）里。
           * 旧版「最后一条常显、其余 hover 才显」（`&:hover .actions`，`:11-13`）在 RN 上没有 hover 指针，
           * 按任务口径一律常显（= 旧版 `.alwaysShow { opacity: 1 }`，`:78-80`）。
           */
          <View style={[styles.userBottom, { paddingHorizontal: messageRowPadding }]}>
            <View style={[styles.actions, { gap: tokens.space.gap }]}>
              {item.text === '' ? null : (
                <IconButton
                  testID={COPY_ID}
                  size="xs"
                  accessibilityLabel={copyLabel}
                  onPress={() => copyMessage(item.text)}
                >
                  <IconCopyOutline16 color={tokens.color.textMuted} />
                </IconButton>
              )}
              <IconButton
                testID={EDIT_ID}
                size="xs"
                disabled={view.streaming}
                accessibilityLabel={editLabel}
                onPress={() => {
                  /*
                   * L4 就地编辑的入口：旧版 `UserMessage.tsx:250-258` 是
                   * `setDraft(message.content)` + `setEditing(true)` —— 把这条消息就地换成编辑器
                   * （`.editor` 的外观在 `@jingluo/ui-native` 的 `ChatBubbleEditor` 里，
                   * 逐条对表 `UserMessage.module.css:79-115`）。
                   * 「哪条正在编辑」由 `ChatScreenCore` 持有并通过 `view.editing` 送进来 ——
                   * 本文件仍然零 `useState`（静态守卫见
                   * `tests/unit/w15-04-chat-workbench-rich-wiring.test.mjs`），只把点击转成 action。
                   */
                  props.actions.beginEdit(item.id)
                }}
              >
                <IconEditOutline16 color={tokens.color.textMuted} />
              </IconButton>
            </View>
            {/* 旧版同在这一行（`UserMessage.tsx:259`）的分支切换器，位置与顺序保持原样 */}
            {chip === null ? null : (
              <BranchSwitcher
                chip={chip}
                previousLabel={labels.branchPrev}
                nextLabel={labels.branchNext}
                disabled={view.streaming}
                onSelect={props.actions.switchVersion}
              />
            )}
          </View>
          )
        ) : (
          /*
           * MSG-02（P0）：助手回答的「回复区」+ 动作行（模块复刻 4）。
           * 四块视觉全部由 `@jingluo/ui-native/src/chat/ReplyArea.tsx` 承载（逐属性对表旧版
           * `AssistantMessage.module.css` + `ReplyArea.module.css` + `thinking.markdown.css`），
           * 顺序照旧版 `AssistantMessage.tsx:311-341`：正文之前是时间线（上面已渲染），
           * 正文之后依次是 首字等待（`:325`）→ 提示条（`:326`）→ 来源胶囊（`:337`）→ 动作行（`:308-341`）。
           * 本文件禁止 `useState`（`tests/unit/w15-04-chat-workbench-rich-wiring.test.mjs`），
           * 所以这些块的展示数据从 `props.replyExtras(messageId)` 注入（与 `renderText` 同一种注入面），
           * 组件内部的开合状态自持（也可由注入面覆盖成受控）。
           * 动作行 `.bottom` 的 `gap: 10px / padding-top: 12 / padding-bottom: 10 / left: -6`
           * 由 `AssistantActionRow` 自己画，这里只补消息列的行内 padding（与气泡正文对齐）。
           */
          <>
            {waiting ? (
              <View style={{ paddingHorizontal: messageRowPadding }}>
                <AssistantWait
                  phaseLabel={extras?.wait?.phaseLabel}
                  startedAtMs={extras?.wait?.startedAtMs}
                  formatElapsed={extras?.wait?.formatElapsed}
                  tierLabel={extras?.wait?.tierLabel}
                  stopLabel={view.streaming ? labels.stop : undefined}
                  onStop={view.streaming ? props.actions.stop : undefined}
                />
              </View>
            ) : null}
            {replyNotice === null ? null : (
              <View style={{ paddingHorizontal: messageRowPadding }}>
                <AssistantNotice
                  tone={replyNotice.tone}
                  text={replyNotice.text}
                  actions={replyNotice.actions}
                  upstreamLabel={replyNotice.upstreamLabel}
                  upstream={replyNotice.upstream}
                />
              </View>
            )}
            {replySources === null ? null : (
              <View style={{ paddingHorizontal: messageRowPadding }}>
                <AssistantSourceSummary
                  label={replySources.label}
                  thumbs={replySources.thumbs}
                  active={replySources.active}
                  onPress={replySources.onPress}
                />
              </View>
            )}
            <View style={{ paddingHorizontal: messageRowPadding }}>
              <AssistantActionRow
                leading={
                  <>
                    {/* 旧版同在这一行（`AssistantMessage.tsx:311-318`）的分支切换器 + 「从这里分支」入口 */}
                    {chip === null ? null : (
                      <BranchSwitcher
                        chip={chip}
                        previousLabel={labels.branchPrev}
                        nextLabel={labels.branchNext}
                        disabled={view.streaming}
                        onSelect={props.actions.switchVersion}
                      />
                    )}
                    {showBranchFromHere ? (
                      <BranchFromHereEntry
                        disabled={view.streaming}
                        onPress={() => props.onRequestBranchFromHere?.(item.id)}
                      />
                    ) : null}
                  </>
                }
                copy={
                  item.text === ''
                    ? undefined
                    : { label: copyLabel, testID: COPY_ID, onPress: () => copyMessage(item.text) }
                }
                regenerate={{
                  label: regenerateLabel,
                  testID: REGENERATE_ID,
                  // 旧版 `disabled={busy || refused}`：生成中不让人重开一轮
                  disabled: view.streaming,
                  onPress: () => props.actions.retry(item.id),
                }}
              />
            </View>
          </>
        )}
      </View>
    )
  }

  return (
    <KeyboardAvoidingView
      testID={TEST_IDS.chat.screen}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={[styles.wrap, { backgroundColor: tokens.color.bg }]}
    >
      {/* 装配未完成的工程诊断：一行轻提示，不再占一整块红框（输入禁用仍由 blockedReason 兜住） */}
      {view.assembly.ready ? null : (
        <View
          testID={CHAT_WORKBENCH_IDS.assemblyBanner}
          style={[styles.slimHint, { backgroundColor: tokens.color.bgSunken, borderColor: tokens.color.border }]}
        >
          <AppText variant="caption" tone="secondary" numberOfLines={2} testID={CHAT_WORKBENCH_IDS.recoveryDetail}>
            {view.assembly.reason ?? '聊天工作台的端口没有注入。'}
          </AppText>
        </View>
      )}

      {showRecoveryBanner ? (
        <View
          testID={CHAT_WORKBENCH_IDS.recoveryBanner}
          style={[styles.banner, { backgroundColor: recoveryColors.background, borderColor: recoveryColors.border }]}
        >
          <AppText variant="caption" tone={recoveryColors.text}>
            {recovery.title}
          </AppText>
          <AppText variant="caption" tone="muted">
            {recovery.detail}
          </AppText>
        </View>
      ) : null}

      {view.error === null ? null : (
        <View style={[styles.banner, { borderColor: tokens.color.border }]}>
          <ErrorState
            testID={TEST_IDS.chat.errorBanner}
            title={humanizeChatError(view.error).title}
            description={humanizeChatError(view.error).description}
            retryable={view.error.retryable}
            retryLabel={labels.retry}
            onRetry={() => props.actions.retry()}
          />
        </View>
      )}

      <View style={styles.listWrap}>
        <FlashList
          ref={listRef}
          testID={TEST_IDS.chat.messageList}
          data={view.messages}
          keyExtractor={(item: MessageItemView) => item.id}
          renderItem={renderItem}
          extraData={view}
          // 上滑后不再让新内容顶走视野（与 ViewModel 的锚点判定同一口径）。
          // FlashList v2 这颗开关叫 `disabled`（2.3.3 `dist/FlashListProps.d.ts:292`），不是 RN FlatList 的
          // `minIndexForVisible`；不传即默认开启（保住锚点），所以「用户没上滑」那一支交给 undefined。
          maintainVisibleContentPosition={pinned ? { disabled: true } : undefined}
          ListEmptyComponent={
            isEmpty ? (
              /*
               * 旧版 Welcome 的问候区：`.welcome`（`Welcome.module.css:28-38` / 移动 `:167-174`）
               * → `.hero`（`:40-45`，竖向居中、宽度 100%）→ `.greeting`（`:47-57`）+ `.modeSwitch`（`:60-70`）。
               * 旧版 `.hero` 的 `margin: auto 0` 在 RN 里等价于本块整体 `justifyContent: 'center'`
               * （输入框是兄弟节点、不在本块内，所以只做整块居中，不复制 `.welcome` 的 `flex-end`）。
               */
              <View
                testID={CHAT_WORKBENCH_IDS.emptyState}
                style={[styles.welcome, welcomeFrame]}
              >
                <Text
                  style={[
                    greetingType,
                    // 对应 `.greeting` 的 `text-align: center`（`Welcome.module.css:55`）
                    styles.greeting,
                    // 对应 `.greeting` 的 `margin-bottom`（桌面 `:51` 16 / 移动 `:183` 14）
                    { color: tokens.color.text, marginBottom: greetingGap },
                  ]}
                >
                  {greeting}
                </Text>
                {/* `.modeSwitch` 的 `margin-bottom: 20px`（`Welcome.module.css:66`）—— 旧版这 20px 在
                    轨道自己身上，本组件（ChatModeSwitch）不持有，所以由这一层外壳承担。 */}
                <View style={styles.modeSwitchBlock}>
                  <ChatModeSwitch
                    value={prefs.mode}
                    onChange={prefs.setMode}
                    // T8：原来这里回落硬编码中文 `'快速'` / `'专家'`，会绕过 i18n（英文界面下直接露中文）。
                    // 旧版真源是主词典 `src/i18n/zh.ts:10-11` 的 `modeFast` / `modeExpert`（「快速模式 / 专家模式」），
                    // 缺标签时回落这两个 key，而不是回落字面量。
                    fastLabel={labels.modeFast ?? translateUntrusted('modeFast')}
                    expertLabel={labels.modeExpert ?? translateUntrusted('modeExpert')}
                    accessibilityLabel={labels.modeSwitchLabel}
                    optionTestID={modeOptionTestID}
                  />
                </View>
              </View>
            ) : null
          }
          /*
           * 列表与顶栏的关系（旧版 `SessionView.module.css:8-16` `.header` 是 `.view` 的第一个 flex 孩子，
           * 60 高、`flex-shrink: 0`，列表在它下面**接着排**，两者不重叠），以及顶栏 `insets` 的去重：
           * 本屏顶栏在 `apps/mobile/app/index.tsx` 里、刘海由页面根节点的 `paddingTop: insets.top` 让开，
           * 所以这里**不再叠 `insets.top`** —— 原来 `paddingTop: insets.top + 4` 等于把安全区赔了两遍
           * （顶栏被顶低一段、列表又空一段）。
           * `paddingTop: 4`（`tokens.space.xs`）只作顶栏与首行的呼吸；
           * `paddingBottom: 24` 取旧版列容器的 `padding-bottom: 24px`（`MessageList.module.css:88` `.column`），
           * 底部安全区归输入卡（`ChatComposer` 的 `insetsBottom`），同样不在这里重复。
           */
          contentContainerStyle={{
            flexGrow: 1,
            paddingTop: tokens.space.xs,
            paddingBottom: tokens.space.xl,
          }}
          keyboardShouldPersistTaps="handled"
          scrollEventThrottle={16}
          onScroll={(event) => {
            props.actions.scroll({
              offsetY: event.nativeEvent.contentOffset.y,
              contentHeight: event.nativeEvent.contentSize.height,
              viewportHeight: event.nativeEvent.layoutMeasurement.height,
            })
          }}
        />
      </View>

      {/*
        输入区 + 「回到底部」浮钮。
        旧版把这枚圆钮挂在**输入区**里（`ScrollToBottomButton.module.css:16-20` 的
        `position: absolute; right: 10px; bottom: 100%; margin-bottom: 10px`），所以它永远贴住
        输入框上沿、跟着输入框宽度走，不遮输入框也不遮发送键。RN 里等价做法就是给它一个
        「高度 = 输入区、紧贴输入区」的定位父层 —— 所以这里包了一层 `composerAnchor`。
        偏移量、34px 圆、阴影、圆点、入场动效全部归 `ScrollToBottomButton` 自己，
        本文件不再留第二份（之前那份 `Button variant="secondary"` 是浮钮的降级替身，已删）。
      */}
      {/* 输入列的外层留白与宽度上限，逐条对应旧版 `SessionView.module.css:39-57` `.inputContainer`：
          `width: calc(var(--message-list-max-width) - 64px)`（`:47`）、
          `max-width: calc(100% - 32px)`（`:48`，视口左右各留 16）、
          `margin: auto auto 0`（`:49`，贴底居中 —— RN 里由「列表 `flex: 1` + 本节点是最后一个 flex 孩子」成立）、
          `z-index: 10`（`:42`）、`display: flex; flex-direction: column; align-items: center`（`:43-45`）。
          旧版 `.inputContainer` 同时装「回到底部浮钮 + 输入卡 + 免责小字」，所以几何落在 `composerAnchor` 上。 */}
      <View style={styles.inputGutter}>
        <View style={[styles.composerAnchor, { maxWidth: inputColumnMaxWidth }]}>
          <ScrollToBottomButton
            testID={TEST_IDS.chat.jumpToBottom}
            visible={view.scroll.showJumpToBottom}
            // 旧版 `hasNew` = 「用户已翻上去」且「流式期间内容变多了」（`MessageList.tsx:320`）。
            // 前者就是 `showJumpToBottom`（已由 ViewModel 判定，INVARIANT I4），后者是 `view.streaming`。
            hasNew={view.streaming}
            accessibilityLabel={labels.jumpToBottom}
            accessibilityLabelHasNew={labels.scrollToBottomHasNew ?? translateUntrusted('scrollToBottomHasNew')}
            onPress={props.actions.jumpToBottom}
          />
          <ChatComposer
            draft={view.composer.draft}
            composing={view.composer.composing}
            streaming={view.streaming}
            blockedReason={view.blockedReason}
            blockedLabel={blockedLabelOf(view, labels)}
            placeholder={labels.placeholder}
            sendLabel={labels.send}
            stopLabel={labels.stop}
            maxLength={view.composer.maxLength}
            insetsBottom={isEmpty ? 0 : props.insets.bottom}
            onSubmit={props.actions.submit}
            onStop={props.actions.stop}
            onChangeDraft={props.actions.draftChange}
            onCompositionStart={props.actions.compositionStart}
            onCompositionEnd={props.actions.compositionEnd}
            attachmentTray={props.attachmentTray}
            thinkingOn={prefs.thinkingOn}
            onToggleThinking={prefs.setThinkingOn}
            searchOn={prefs.searchOn}
            onToggleSearch={prefs.setSearchOn}
            thinkingLabel={labels.thinking}
            searchLabel={labels.search}
            attachLabel={labels.attachLabel}
            voiceLabel={labels.voiceLabel}
            attachUnavailableHint={labels.attachUnavailable}
            voiceUnavailableHint={labels.voiceUnavailable}
            notice={prefs.notice}
            onNotice={prefs.showNotice}
            onDismissNotice={() => prefs.showNotice(null)}
          />
        </View>
      </View>

      {/* 旧版 Welcome 的底部小字：只在空会话时出现（有消息后正文优先） */}
      {isEmpty ? (
        /*
         * T8：真机上这行免责小字 `bounds="[0,2226][1080,2280]"` 正好顶到屏幕下沿 2280，
         * 被底部系统导航条压住 —— 原来的 `paddingBottom: props.insets.bottom` 在调用方传
         * `ZERO_INSETS` 时等于 0。改成「真实 inset / 调用方 inset / 8」取最大，
         * 最小 8pt 保证任何宿主（含无 inset 的测试环境）都不会贴死屏幕边缘。
         *
         * 旧版口径（`Welcome.module.css:186-195` `.caveat` 的 `padding: 6px 0`
         * + `:173` `.welcome` 的 `padding: 0 16px env(safe-area-inset-bottom)`）：
         * 小字自身上下各 6，安全区由外层 `.welcome` 再叠一份 → 底部合计 6 + safe-area。
         * RN 里两层合成了一个节点，所以这里写 6 + 安全区。
         */
        <View
          style={[
            styles.caveat,
            { paddingBottom: Math.max(safeAreaInsets.bottom, props.insets.bottom, 8) + CAVEAT_BOTTOM_PADDING },
          ]}
        >
          {/*
           * 11px/16px（`Welcome.module.css:190-191`）+ 居中（`:192`）+ `--dsw-alias-label-tertiary`（`:193`
           * → `tokens.color.textMuted`，浅色 bluish-600 `#81858c` / 暗色 bluish-400 `#adb2b8`）。
           * tokens 的字号最小档是 12/18，装不下 11，所以走 `CAVEAT_TYPE` 这个逐值照抄的常量。
           */}
          <Text style={[CAVEAT_TYPE, styles.caveatText, { color: tokens.color.textMuted }]}>{caveat}</Text>
        </View>
      ) : null}

      {props.branchDialog == null ? null : (
        <BranchFromHereDialog
          visible={props.branchDialog.visible}
          session={props.branchDialog.session}
          atMessageId={props.branchDialog.atMessageId}
          createBranch={props.branchDialog.createBranch}
          onCreated={props.branchDialog.onCreated}
          onCancel={props.branchDialog.onCancel}
        />
      )}
    </KeyboardAvoidingView>
  )
}

const styles = StyleSheet.create({
  /**
   * 会话页骨架（旧版三处真源叠成这一个节点 —— RN 里没有绝对定位的兄弟分支，顶栏由页面先排）：
   *   · `.view`（`SessionView.module.css:1-6`）：`position: absolute; inset: 0; display: flex;
   *     flex-direction: column` —— `inset: 0` 由 `flex: 1` 承接（页面已经是整屏）；
   *   · `.main`（`App.module.css:9-17`）：`display: flex; flex-direction: column; flex: 1; min-width: 0`
   *     —— `isolation: isolate`（`:16`）是 CSS 叠层上下文，RN 没有对应项；
   *   · `.content`（`App.module.css:79-83`）：`position: relative; flex: 1; min-height: 0`。
   */
  wrap: { flex: 1, flexDirection: 'column', minWidth: 0, minHeight: 0 },
  /** 列表容器：旧版 `.content`（`App.module.css:79-83`）的 `position: relative; flex: 1; min-height: 0`——
   *  `position: relative` 是「回到底部」浮钮的定位父层（见 `composerAnchor`）。 */
  listWrap: { flex: 1, minHeight: 0 },
  /**
   * 输入列的视口留白：旧版 `.inputContainer` 的 `max-width: calc(100% - 32px)`
   * （`SessionView.module.css:48`）—— 视口再窄也左右各留 16，靠外层 padding 表达
   * （RN 没有 `margin: auto`，居中只能交给内层的 `alignSelf: 'center'` + `maxWidth`）。
   */
  inputGutter: {
    width: '100%',
    paddingHorizontal: INPUT_COLUMN_VIEWPORT_GUTTER,
    flexShrink: 0,
  },
  /**
   * 输入列本体：旧版 `.inputContainer`（`SessionView.module.css:39-57`）
   * `display: flex; flex-direction: column; align-items: center; box-sizing: border-box;`
   * `width: calc(...)（上限由渲染处 maxWidth 给）; margin: auto auto 0; z-index: 10;`
   * `position: sticky; bottom: 0`。
   * `position: relative`（RN 侧改）：旧版 sticky 只是让输入区吸底，RN 里它天然是列表之后的最后一个
   * flex 孩子、不随滚动移动，语义已等价；这里需要 relative 是因为「回到底部」浮钮要靠它做
   * `bottom: 100%` 的定位父层（旧版浮钮也挂在这层里，`SessionView.tsx:75-80`）。
   * 底色 `linear-gradient(transparent 0→30%, bg-base 30→100%)`（`:50-56`）RN 无渐变能力，见 gaps。
   */
  composerAnchor: {
    position: 'relative',
    zIndex: 10,
    flexShrink: 0,
    width: '100%',
    alignSelf: 'center',
    flexDirection: 'column',
    alignItems: 'center',
  },
  banner: { borderWidth: 1, borderRadius: 10, marginHorizontal: 12, marginTop: 8, padding: 10, gap: 4 },
  slimHint: {
    borderWidth: 1,
    borderRadius: 10,
    marginHorizontal: 12,
    marginTop: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  /**
   * 对应旧版 `Welcome.module.css:28-38` `.welcome`（桌面）与 `:167-174`（移动）的公共部分：
   * `display: flex; flex-direction: column; align-items: center; justify-content: center;
   *  width: 100%; box-sizing: border-box`。
   * 差异部分（`max-width` / `padding` / `margin`）由渲染处的 `welcomeFrame` 按断点补。
   * 旧版这里没有 `gap`：间距是 `.greeting` 的 `margin-bottom`（16 / 移动 14）与
   * `.modeSwitch` 的 `margin-bottom: 20px` 两段分别给的，所以本块不再挂 gap。
   */
  welcome: {
    flex: 1,
    width: '100%',
    // 旧版 `margin: auto`（`:36`）在 RN 的等价物：父容器撑满时靠自身收窄并居中
    alignSelf: 'center',
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** 对应 `.greeting` 的 `text-align: center`（`Welcome.module.css:55`） */
  greeting: { textAlign: 'center' },
  /** 对应 `.modeSwitch` 的 `margin-bottom: 20px`（`Welcome.module.css:66`） */
  modeSwitchBlock: { marginBottom: 20, alignSelf: 'center' },
  /**
   * 对应 `.caveat`（`Welcome.module.css:186-195`）：
   * `flex-shrink: 0; width: 100%; padding: 6px 0; font-size: 11px; line-height: 16px;
   *  text-align: center; color: var(--dsw-alias-label-tertiary); user-select: none`。
   * 字号/行高/颜色的落点见渲染处：`CAVEAT_TYPE` + `tokens.color.textMuted`（= label-tertiary）。
   * 底部那 6px 与安全区由渲染处合并成一个 `paddingBottom`（旧版是 `.welcome` 的
   * `env(safe-area-inset-bottom)` + 这里的 `padding: 6px 0` 两层叠加）。
   */
  caveat: {
    flexShrink: 0,
    width: '100%',
    paddingTop: CAVEAT_PADDING_VERTICAL,
    /*
     * 左右各 16：旧版 `.caveat` 自己只有 `padding: 6px 0`，那 16 来自**外层** `.welcome`
     * 的 `padding: 0 16px`（`Welcome.module.css:173`）。RN 里 `.welcome` 与 `.caveat`
     * 是两棵不同子树里的节点（小字挂在列表之外、输入区之下），不能真的嵌套，所以按
     * `paddingBottom` 的老办法把两层合成这一个节点。
     * 真机实测（`new-02-home.png`）：不给这 16 时盒宽撑满 1080（dp 0..360）；
     * 旧版基准是 [48,2124][1032,2208] —— 宽 328、左边界与输入卡严丝合缝。
     * 纵向不动：盒子顶边本来就贴着卡底 2124，`getBounds` 报的 2142 是小字自己的
     * `paddingTop: 6`（该节点是内层 Text，高 48px = 16dp 行高），不是缝。
     */
    paddingHorizontal: INPUT_COLUMN_VIEWPORT_GUTTER,
  },
  caveatText: { textAlign: 'center' },
  meta: { paddingBottom: 4 },
  /**
   * 对应旧版 `UserMessage.module.css:55-61` `.bottom`：
   * `display: flex; align-items: center; gap: 10px; height: 28px; margin-top: 6px`。
   * （旧版这一层没有内边距；`paddingHorizontal` 由渲染处按消息列行内 padding 给。）
   * `justifyContent: 'flex-end'` 顶替旧版容器 `.container { align-items: flex-end }`
   * （`UserMessage.module.css:1-4`）产生的右对齐：RN 里这条动作行是气泡的兄弟节点，
   * 不共享那个列容器的 `alignItems`。
   */
  userBottom: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: 10, // = tokens.space.gap（旧版 `gap: 10px`）
    height: 28, // = tokens.control.height.xs（`--ds-control-height-xs`，theme.css:13）
    marginTop: 6, // 旧版 `margin-top: 6px`（tokens.space 阶梯无 6 这一档）
  },
  /**
   * 对应旧版 `UserMessage.module.css:63-70` `.actions`
   * （`display: flex; align-items: center; gap: 10px; opacity: 0`）+ `.alwaysShow`（`:78-80` `opacity: 1`）。
   * 旧版默认 `opacity: 0`，`&:focus-within`（`:72-74`）与 `&:hover .actions`（`:11-13`）才显，
   * 并带 `transition: opacity var(--ds-transition-duration) var(--ds-ease-in-out)`（`:68`）。
   * RN 没有 hover 指针，常显即最终态；过渡的起点态不存在，所以不引入 Animated（见 gaps）。
   * 这两颗图标按钮的尺寸是旧版 `IconButton` 默认档 `xs` = 28
   * （`IconButton.module.css:52-55` → `--ds-control-height-xs`）、字形 16px（`:11` 的 `font-size: 16px`）。
   */
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    opacity: 1,
  },
  // 助手动作行 `.bottom`（`AssistantMessage.module.css:225-250`）已收口到
  // `@jingluo/ui-native` 的 `AssistantActionRow`，本文件不再留第二份静态样式。
  branchRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
})

/** 供屏幕层复用的默认安全区（壳没注入时用 0，不用常数冒充真实 inset） */
export const ZERO_INSETS = Object.freeze({ top: 0, bottom: 0 })
