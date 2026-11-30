/**
 * 移动端主聊天工作台（W11-06 + W15-06 入口合龙；WP-E 顶栏/抽屉按旧版 `MobileHeader` + `Sider` 还原）。
 *
 * 这个文件里**没有业务判定**：视图来自 `useChatScreen()`（core 的快照），动作来自同一个 core，
 * 页面只做三件事 —— 把端口交给 hook、把文案与安全区交给组件、渲染旧版结构的顶栏与左侧抽屉。
 *
 * 端口从哪来：`ChatScreenPortsProvider`（由 `app/_layout.tsx` 在 `mayRenderMainUi` 为真且容器就绪时注入）。
 *   · 容器就绪时，根布局用 `createChatScreenPorts(container, { sessionId })` 注入真端口，输入框自动开启；
 *   · 若端口未注入或处于只读/未装配态，`useChatScreenPortsOptional()` 返回 `null`，
 *     界面如实显示「本机装配未完成，输入已关闭」（失败关闭）。
 *
 * 顶栏（旧版 `session/MobileHeader.tsx` + `MobileHeader.module.css`）：
 *   · 左「汉堡」开抽屉（`MobileHeader.tsx:37-43`）；
 *   · 中会话标题 + 右侧「双击回顶」小字提示，标题区双击回到首条消息（`MobileHeader.tsx:44-58`）；
 *   · 右「开启新对话」—— 与标题**同一个条件分支**：没有标题（空会话）时整段不渲染
 *     （`MobileHeader.tsx:44` 的 `title === undefined ? null : (...)`）。
 * 抽屉（旧版 `sider/Sider.tsx`）：品牌名 + 开启新对话 + **按时间分组的会话列表**（含置顶组，
 * `Sider.tsx:143-162`）+ 底部账号与设置入口。
 *   本轮做到：分组列表 + 点击切换会话 + 置顶标记 + 空态；
 *   会话行的「⋯」菜单（置顶/取消置顶 · 重命名 · 删除，`SessionItem.tsx:88-118`）与选择模式
 *   （多选 + 全选/反选/导出选中，`Sider.tsx:132-142 / 163-186`）见报告「移交项」。
 *
 * 文案来源：旧版措辞本来就在主词典 `src/i18n/zh.ts` 里，所以顶栏/抽屉里凡是主词典已有的词
 * **一律 `translateUntrusted(key)` 取**，本文件不再留第二份中文副本（见下面 `WORKBENCH_I18N` 注释）。
 */
import { useFocusEffect, useRouter } from 'expo-router'
import { useReducedMotion } from 'react-native-reanimated'
import { useRouteAction } from '../src/presentation/settings/useRouteAction.js'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Animated,
  Easing,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native'

import {
  AnnouncementBadge,
  AnnouncementPopup,
  formatAnnouncementTime,
  useForcedReadCountdown,
  type AnnouncementView,
  Button,
  IconCheckOutline16,
  IconEditOutline16,
  IconEllipsisOutline16,
  IconMenuOutline20,
  IconNewChatOutline20,
  IconPanelLeftOutline16,
  IconPinOutline16,
  IconSettingsOutline16,
  IconTrashOutline16,
  Input,
  Menu,
  Modal,
  NewChatIcon,
  testId,
  useTokens,
} from '@jingluo/ui-native'

// 会话用例一律走 `features/sessions` 的公开入口（D01）：rename / delete 是本轮接上的两条真调用，
// 不直连仓储、也不在页面里重写失败态（见 `application/renameSession.ts` / `deleteSession.ts` 的口径）。
import {
  groupSessions,
  openSession,
  renameSession,
  type SessionGroup,
} from '../../../src/features/sessions/index.js'
// 设置读写：按会话 id 存的自定义提示词走 `features/settings` 的公开用例（带泛型，类型不丢）
import {
  get as getSetting,
  restoreDefault as restoreDefaultSetting,
  update as updateSetting,
} from '../../../src/features/settings/index.js'
// 公告的强制阅读门禁（5 秒）：纯状态机 + 门禁账，都是旧版同一份真源的 RN 移植
// （`src/features/announcements/readGate.ts`），这里只调用，不在页面里重写计时规则。
import {
  finish as finishReadGate,
  isPermanentlyRead,
  startGate,
} from '../../../src/features/announcements/index.js'
import { translateUntrusted } from '../../../src/i18n/index.js'
import { isUntouchedSessionTitle } from '../src/shell/adapters/autoTitleDeps.js'
import { copyTextWithFeedback } from '../src/shell/adapters/productionPorts.js'
import type { DraftAttachment } from '@jingluo/core/assets'
import type { Session, SessionSummary } from '../../../src/services/contracts/chat.js'
import {
  ChatWorkbench,
  ZERO_INSETS,
  type ChatWorkbenchLabels,
  type ChatWorkbenchProps,
} from '../src/presentation/chat/ChatWorkbench.js'
import type { AttachmentTrayProps } from '../src/presentation/chat/AttachmentTray.js'
import type { RichCopyPayload } from '../src/presentation/chat/RichMessageBody.js'
import type { RichAttachmentItem } from '../src/presentation/chat/chatScreenWiring.js'
import { useChatRequestPreferences } from '../src/presentation/chat/useChatRequestPreferences.js'
import { createPickedFileParser } from '../src/shell/adapters/chatAttachmentParser.js'
import { chatRequestPreferences, sessionPromptSpec } from '../src/shell/adapters/chatRequestPreferences.js'
// 聊天设置抽屉（旧版 `session/ChatSettings.tsx` + `ChatSettings.module.css` + `PersonaDrawer.module.css`）。
// 三段内容（两行功能列表 / 人设·提示词 / 聊天背景）都在那一个文件里；本页只持有可见性与草稿。
import {
  CHAT_SETTINGS_IDS,
  ChatSettingsSheet,
  DEFAULT_BACKGROUND_BLUR,
  DEFAULT_BACKGROUND_OPACITY,
  type ChatBackgroundStyleKey,
} from '../src/presentation/chat/ChatSettingsSheet.js'
import {
  useChatScreenPortsOptional,
  type ChatScreenPortsWithExtras,
} from '../src/presentation/chat/chatScreenPortsContext.js'
import { useChatScreen } from '../src/presentation/chat/useChatScreen.js'
import { withDeleteSessionBackupNote } from '../src/presentation/chat/deleteSessionCopy.js'
import { useShellRuntime } from '../src/shell/providers.js'

/**
 * 本页要传给 `ChatWorkbench` 的文案里，**主词典没有**的那部分（zh / en 双语）。
 *
 * 已经从本对象里搬走的 4 条 —— `placeholder` / `modeFast` / `modeExpert` / `modeSwitchLabel` ——
 * 主词典 `src/i18n/zh.ts` 本来就有（`chatInputPlaceholderChat:353`、`modeFast:10`、`modeExpert:11`、
 * `modeSwitchLabel:9`），之前页面另写了一份新措辞，属双轨；现在改成渲染时
 * `translateUntrusted(key)` 直接取主词典，这里的副本已删除（`en` 分支同步删除）。
 */
type LocalWorkbenchLabels = Omit<
  ChatWorkbenchLabels,
  'placeholder' | 'modeFast' | 'modeExpert' | 'modeSwitchLabel'
>

export const WORKBENCH_I18N = {
  zh: {
    appTitle: '鲸落',
    nav: {
      sessions: '会话',
      models: '模型',
      wallet: '钱包',
      login: '登录',
      profile: '账号',
      settings: '设置',
    },
    drawer: {
      conversations: '对话',
      account: '账号与设置',
      /** 抽屉列表的空态。主词典里没有「还没有对话」这一类 key（已 grep `暂无 / 还没有 / 对话列表`），
       *  只有 `sessionLoading` / `sessionListLoadFailed` 两条，加载中与失败态照抄主词典，空态用本地文案。 */
      empty: '还没有对话',
      /**
       * 历史区表头（旧版 `historySiderTitle`：zh「历史对话」/ en「Chat history」）。
       * **主词典缺这条 key**：`src/i18n/zh.ts` 里没有 `historySiderTitle`（上游快照
       * `03-代码快照/upstream-92b87a24/src/i18n/zh.ts:346` 有，值「历史对话」），而 `src/i18n/**`
       * 不在本任务写域内 —— 所以先落在本页双语表里，并在报告「缺 i18n key」一节登记。
       * 主词典补上之后，这里应改成 `translateUntrusted('historySiderTitle')` 并删掉本条。
       */
      history: '历史对话',
      /** 重命名失败的兜底提示（主词典无对应 key；`sessionDeleteFailed` 只覆盖删除） */
      renameFailed: '重命名失败，请重试',
      /** 「导出选中」为何禁用（进 `accessibilityHint`）：内核能导出、移动端没有交付给用户的端口 */
      exportUnavailable:
        '导出选中：本版未接入。内核 features/history 的 export({sessionIds}) 能产出归档条目，但移动端没有把归档保存或分享给用户的端口，所以按钮保持禁用',
      /** 「选择」在一条会话都没有时禁用，读屏说明原因 */
      selectUnavailable: '还没有会话，没有可选择的条目',
    },
    labels: {
      send: '发送',
      stop: '停止',
      streaming: '正在回答…',
      empty: '开始新对话',
      emptyHint: '问题会保存在本机；中断的回复会以「中断态」恢复，不会假装完整。',
      jumpToBottom: '回到底部',
      blockedIme: '输入法正在组合，先上屏再回车发送',
      blockedStreaming: '正在回答，先停止再发送',
      blockedEmpty: '还没有内容',
      blockedAssembly: '本机装配未完成，输入已关闭',
      blockedSession: '会话还没读出来',
      errorTitle: '这一步没有完成',
      retry: '重试',
      branchPrev: '‹ 上一版',
      branchNext: '下一版 ›',
      stopped: '已停止',
      failed: '失败',
      interruptedPrefix: '中断态：盘上只存了 ',
      interruptedSuffix: ' 字',
      // 旧版 Welcome 的三段：问候语 / 快速-专家 / 底部小字
      greeting: '今天有什么可以帮到你？',
      caveat: '内容由 AI 生成，请仔细甄别',
      thinking: '深度思考',
      search: '智能搜索',
      attachLabel: '附件',
      voiceLabel: '语音',
      attachUnavailable: '附件：文件上传端口还没接到这台设备上，现在只能发文字',
      voiceUnavailable: '语音：录音与转写端口还没接到这台设备上，现在只能打字',
    } satisfies LocalWorkbenchLabels,
  },
  en: {
    appTitle: 'Jingluo',
    nav: {
      sessions: 'Sessions',
      models: 'Models',
      wallet: 'Wallet',
      login: 'Sign in',
      profile: 'Profile',
      settings: 'Settings',
    },
    drawer: {
      conversations: 'Chats',
      account: 'Account & settings',
      empty: 'No chats yet',
      history: 'Chat history',
      renameFailed: 'Rename failed. Please try again.',
      exportUnavailable:
        'Export selected: not wired in this build. The kernel can produce archive entries, but the mobile shell has no port that hands the archive to the user.',
      selectUnavailable: 'No sessions yet, so there is nothing to select.',
    },
    labels: {
      send: 'Send',
      stop: 'Stop',
      streaming: 'Answering…',
      empty: 'Start a new conversation',
      emptyHint: 'Questions are saved on device; interrupted replies recover as interrupted, never pretending to be complete.',
      jumpToBottom: 'Jump to bottom',
      blockedIme: 'Finish IME composition before pressing Enter to send',
      blockedStreaming: 'Stop the current reply before sending',
      blockedEmpty: 'Nothing to send yet',
      blockedAssembly: 'Device assembly incomplete; input is disabled',
      blockedSession: 'Session is not loaded yet',
      errorTitle: 'This step did not complete',
      retry: 'Retry',
      branchPrev: '‹ Prev',
      branchNext: 'Next ›',
      stopped: 'Stopped',
      failed: 'Failed',
      interruptedPrefix: 'Interrupted: only ',
      interruptedSuffix: ' chars saved on disk',
      greeting: 'What can I help you with today?',
      caveat: 'AI-generated content. Please verify before relying on it.',
      thinking: 'Deep thinking',
      search: 'Smart search',
      attachLabel: 'Attachment',
      voiceLabel: 'Voice',
      attachUnavailable: 'Attachments: file upload is not wired on this device yet — text only for now',
      voiceUnavailable: 'Voice: recording and transcription are not wired on this device yet — typing only for now',
    } satisfies LocalWorkbenchLabels,
  },
} as const

const I18N = WORKBENCH_I18N.zh
const NAV_LABELS = I18N.nav
const DRAWER_LABELS = I18N.drawer
/** 主词典里没有的那部分文案（本地双语表）；`placeholder` / 模式档位在渲染时从主词典取。 */
const LOCAL_LABELS = I18N.labels

/** 顶栏图标按钮的 testID（`testId()` 派生，不内联字面量） */
const HEADER_MENU_ID = testId('chat', 'headerMenu')
/** 多选态底栏的「删除」与重命名输入框（`testId()` 派生，不内联字面量） */
const SELECTION_DELETE_ID = testId('chat', 'siderSelectionDelete')
const RENAME_INPUT_ID = testId('chat', 'siderRenameInput')
const HEADER_NEW_CHAT_ID = testId('chat', 'headerNewChat')
const DRAWER_ID = testId('chat', 'siderDrawer')
const DRAWER_MASK_ID = testId('chat', 'siderMask')

/**
 * 顶栏两档字号都走令牌，不在页面里留字面量：
 *   · 会话标题 **500 14px / 22px** —— `tokens.type.uiStrong`，出处 `theme.css:270`
 *     `--dsw-font-s-strong-14: 500 14px/22px`，旧版消费点 `MobileHeader.module.css:64-72` `.title`
 *     的 `font: var(--dsw-font-s-strong-14)`；
 *   · 标题右侧小字提示 **13px / 20px / 400** —— `tokens.type.chip`，出处 `theme.css:268`
 *     `--dsw-font-xs-13`，旧版 `MobileHeader.module.css:75-80` `.titleHint`。
 * 原来这里写了两份等值字面量常量（`TITLE_TYPE` / `TITLE_HINT_TYPE`），现在收口到令牌。
 */
/** 双击判定窗口：两次点击间隔 < 300ms 视为双击（RN 没有 `onDoubleClick`，只能自己量时间差） */
const TITLE_DOUBLE_TAP_MS = 300

/** 路由里的 `'new'` / 空都表示「还没有会话」；只有真实 id 才能当会话键用 */
const realSessionId = (id: string | null): string | null => (id === null || id === '' || id === 'new' ? null : id)

/** 当前选择的模型源 → 附件闸门认的渠道档位（官方不支持文档附件，第三方与内置支持） */
const channelOfSource = (sourceId: string): string =>
  sourceId === 'deepseek-official' || sourceId === 'deepseek'
    ? 'official'
    : sourceId === 'builtin' || sourceId === 'ours'
      ? 'internal'
      : 'third-party'

const toDraftAttachment = (item: RichAttachmentItem): DraftAttachment => ({
  attachmentId: item.attachmentId,
  name: item.name,
  kind: item.kind ?? 'document',
  ...(item.readable === undefined ? {} : { readable: item.readable }),
})

/** 置顶组的分组 key（旧版 `Sider.tsx:31` 用字面量 `'pinned'`，这里提成常量免得和月份 key 撞名） */
const PINNED_GROUP_KEY = 'pinned'

/**
 * 抽屉分组（旧版 `Sider.tsx:27-32`）：置顶的会话单独成组排最前，其余按时间分桶。
 *
 * 分桶规则**不在这里重写**：走 `features/sessions` 的 `groupSessions()`（今天 / 昨天 / 7 天内 /
 * 30 天内 / 按月，同一份真源被 `(main)/sessions.tsx` 的控制器复用），本函数只补「置顶组」。
 */
const buildDrawerGroups = (summaries: readonly SessionSummary[], now: number): readonly SessionGroup[] => {
  const pinned = summaries.filter((session) => typeof session.pinnedAt === 'number')
  const rest = summaries.filter((session) => typeof session.pinnedAt !== 'number')
  const byTime = groupSessions(rest, {
    clock: { now: () => now },
    translate: (key) => translateUntrusted(key),
  })
  if (pinned.length === 0) {
    return byTime
  }
  return [
    { key: PINNED_GROUP_KEY, label: translateUntrusted('sessionPinnedGroup'), sessions: [...pinned] },
    ...byTime,
  ]
}

/**
 * 「双击回顶」的落点（旧版 `MobileHeader.tsx:20-23` → `session/scrollToFirstMessage.ts`）。
 *
 * 旧版在 DOM 里从标题栏往上找会话页、再定位消息滚动层并滚到顶部；RN 侧没有 DOM，滚动归
 * `ChatWorkbench` 内部的 `FlashList`（`ChatWorkbench.tsx:186` 的 `listRef`），而它对外只给了
 * `actions.jumpToBottom()`（到**底部**），没有回顶指令通道，且 `ChatWorkbench.tsx` 不在本任务写域内。
 * 所以本轮只落手势骨架：双击判定成立后进入这个函数。等 Workbench 暴露 `scrollToTop`
 * （或受控的 listRef 句柄）后在这里接上 —— **不伪造**滚动，也不假装已实现。
 */
const requestScrollToFirstMessage = (): void => {
  // 待 ChatWorkbench 暴露回顶指令（见报告「移交项」）。
}

/*
 * 图标一律用 `@jingluo/ui-native/icons`（旧版 `base/icons.tsx` 的矢量原样搬过来）：
 *   · 顶栏菜单 = `IconMenuOutline20`（旧版 `MobileHeader.tsx:12`）；
 *   · 顶栏「开启新对话」= `IconNewChatOutline20`（`MobileHeader.tsx:61-66`）；
 *   · 侧栏品牌区的收起按钮 = `IconPanelLeftOutline16`（`Sider.tsx:197`）；
 *   · 「开启新对话」按钮内前置 = `NewChatIcon` 16 视框（`Sider.tsx:215`，旧版就用的这个无尺寸后缀的）；
 *   · 会话行置顶 = `IconPinOutline16`（`SessionItem.tsx:118`）、行末「⋯」=`IconEllipsisOutline16`（`SessionItem.tsx:151`）。
 * 以前这几个是 View 硬拼 / emoji / 文字字形（`≡ ◈ ¥ ◍ ⚙`），既不是旧版图标也违反「禁止 emoji 当图标」。
 */

/**
 * 顶栏图标按钮 —— 对应旧版 `base/IconButton` 的 `size="xl" tone="primary"`（`MobileHeader.tsx:47-53 / :74-80`）：
 *   · 尺寸 44×44、`border-radius: 50%`：`IconButton.module.css:57-65` `.xl` +
 *     `:8` `border-radius: 50%`；44 = `theme.css:9` `--ds-control-height-xl`；
 *   · 底色透明、内边距 0、图标居中：`IconButton.module.css:1-10`；
 *   · 按压态 `background-color: var(--dsw-alias-interactive-bg-hover)` + `transform: scale(0.92)`：
 *     `IconButton.module.css:17-21` `&:active:not(:disabled)`。原来的 `opacity: 0.55` 是估的，改成逐条照搬。
 *   · 过渡（`background-color 200ms --ds-ease-in-out` / `transform 110ms --motion-ease-ios`，
 *     `IconButton.module.css:12-15`）RN 的 `Pressable` 没有过渡态，按下即终态 —— 见 gaps。
 */
function HeaderIconButton(props: {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
  readonly children: ReactNode
}) {
  const tokens = useTokens()
  return (
    <Pressable
      testID={props.testID}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      onPress={props.onPress}
      hitSlop={8}
      style={({ pressed }) => [
        styles.iconButton,
        pressed
          ? { backgroundColor: tokens.color.interactiveHover, transform: [{ scale: 0.92 }] }
          : null,
      ]}
    >
      {props.children}
    </Pressable>
  )
}

/**
 * 抽屉里的一行**导航**（RN 独有：旧版 Sider 只有会话列表 + 底部设置入口，没有「模型 / 钱包 / 账号」这几行）。
 *
 * 既然旧版没有对应选择器，几何就**不新造数值**：直接沿用同一面（侧栏）里旧版导航项的档位 ——
 * 手机档行高 44 / `padding: 11px 6px 11px 12px` / 圆角 16（`SessionItem.module.css:138-144` `.item` 的手机档），
 * 图标盒 20×20（`Sider.module.css:666-674` 手机档 `.settingsIcon svg { 20px }`）、
 * 图标与文字间距 10（`:676-680` `.settingsLabel { margin-left: 10px }`）、文字 16px/22px（同一条）。
 * 按压反馈取 `--dsw-specific-sidebar-nav-item-hover`（`theme.css:168` 浅色 / `:221` 暗色）。
 */
/**
 * 抽屉里的一行会话（旧版 `sider/SessionItem.tsx:106-155` + `SessionItem.module.css`）。
 *
 * 尺寸全部取**手机断点档**（`SessionItem.module.css:138-156` 的 `@media not all and (min-width: 768px)`）：
 * `height: 44px`、`padding: 11px 6px 11px 12px`、`border-radius: 16px`、`font-size: 16px`，
 * 标题 `line-height: 22px`（`:146-148`）。
 *
 * 选中态（`:20-25` `.item.active`）：底 `--dsw-specific-sidebar-nav-item-active-accent`、
 * 文字 `--dsw-alias-brand-primary-invert`，并播一次 `ds-session-item-in` 淡入
 * （`:158-167` 键帧 from `opacity: .82` → 1，时长 `--motion-duration-fade` 180ms、曲线 `--motion-ease-ios`）。
 *
 * 未选中时的按压反馈：手机档只有 `:active { opacity: .7 }`（`:16-18`），桌面档的
 * `:hover` 底色（`--dsw-specific-sidebar-nav-item-hover`）在触摸设备上没有对应事件，不做。
 */
function DrawerSessionRow(props: {
  readonly title: string
  readonly pinned: boolean
  readonly active: boolean
  /** 选择模式（旧版 `Sider.tsx:132-142` 的 `selecting`）：整行变成勾选项，点击切换勾选 */
  readonly selecting: boolean
  readonly selected: boolean
  readonly onPress: () => void
  readonly onToggleSelected: () => void
  readonly onTogglePin: () => void
  readonly onRename: () => void
  readonly onDelete: () => void
}) {
  const tokens = useTokens()
  const pinnedLabel = translateUntrusted('sessionPinnedLabel')
  /**
   * 选中项文字色 = `--dsw-alias-brand-primary-invert`：浅色 `theme.css:130` = blue-500（品牌蓝）、
   * 暗色 `theme.css:183` = bluish-00（白）。tokens 里没有这条 alias（它两侧不是同一个语义档），
   * 所以按旧版对表取：浅色用 `accent`（= blue-500）、暗色用 `palette.bluish00`（= bluish-00）。
   */
  const activeTextColor = tokens.scheme === 'dark' ? tokens.palette.bluish00 : tokens.color.accent
  // 切到该会话时轻微淡入（只动 opacity，不触发重排）；见上面注释的键帧与时长出处
  const fade = useRef(new Animated.Value(1)).current
  const { fadeMs, themeFadeFromOpacity, easeIosBezier } = tokens.motion
  useEffect(() => {
    if (!props.active) {
      fade.setValue(1)
      return
    }
    fade.setValue(themeFadeFromOpacity)
    const animation = Animated.timing(fade, {
      toValue: 1,
      duration: fadeMs,
      easing: Easing.bezier(easeIosBezier[0], easeIosBezier[1], easeIosBezier[2], easeIosBezier[3]),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [props.active, fade, fadeMs, themeFadeFromOpacity, easeIosBezier])

  /*
   * 多选态的行（旧版 `SessionItem.tsx:73-107` 的 `selecting` 分支）：左侧圆形勾选控件
   * （选中 = 品牌蓝实心 + 白色对勾，未选中 = 描边圆），行内**不渲染**「⋯」，
   * 行高与内边距跟默认态用同一个 `styles.sessionRow`，切进去列表不跳动。
   * 无障碍：整行是 `checkbox`，`accessibilityState.checked` 报真实勾选态。
   */
  if (props.selecting) {
    return (
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={props.title}
        accessibilityState={{ checked: props.selected }}
        onPress={props.onToggleSelected}
        style={({ pressed }) => [styles.sessionRow, { opacity: pressed ? 0.7 : 1 }]}
      >
        <View
          style={[
            styles.sessionCheck,
            props.selected
              ? { backgroundColor: tokens.color.accent, borderColor: tokens.color.accent }
              : { borderColor: tokens.color.borderSoft },
          ]}
        >
          {props.selected ? <IconCheckOutline16 size={16} color={tokens.palette.bluish00} /> : null}
        </View>
        <Text
          style={[styles.sessionTitle, styles.sessionTitleAfterCheck, { color: tokens.color.text }]}
          numberOfLines={1}
        >
          {props.title}
        </Text>
      </Pressable>
    )
  }

  return (
    <Animated.View style={{ opacity: fade }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={props.pinned ? `${props.title}（${pinnedLabel}）` : props.title}
        accessibilityState={{ selected: props.active }}
        onPress={props.onPress}
        style={({ pressed }) => [
          styles.sessionRow,
          {
            backgroundColor: props.active ? tokens.color.sidebarNavActiveAccent : 'transparent',
            opacity: pressed ? 0.7 : 1,
          },
        ]}
      >
        <Text
          style={[styles.sessionTitle, { color: props.active ? activeTextColor : tokens.color.text }]}
          numberOfLines={1}
        >
          {props.title}
        </Text>
        {/* 置顶图钉：`.pin`（`:98-103`）`margin-left: 4px`、手机档 `margin-left: 2px`（`:133-135`），
            16px 线图标、颜色 `--dsw-alias-label-secondary`（= `tokens.color.textSecondary`） */}
        {props.pinned ? (
          <View style={styles.sessionPin}>
            <IconPinOutline16 size={16} color={tokens.color.textSecondary} />
          </View>
        ) : null}
        {/* 行末「⋯」：`.action`（`:105-109`）+ 触摸设备档（`:125-131`）
            `display: flex; width: 40px; min-width: 40px; justify-content: flex-end; margin-left: 4px`
            —— 手机上**常显**（桌面档才靠 hover 显示）。
            这颗按钮不再是「点了就置顶」的假菜单：它展开旧版同款 `base/Menu` 的三项
            （`SessionItem.tsx:109-118`：置顶 / 取消置顶 · 重命名 · 删除），每一项都是真调用
            （见 `togglePinned` / `openRename` / `openDelete`），失败如实弹错，不假装成功。 */}
        <View style={styles.sessionAction}>
          <Menu
            options={[
              {
                key: 'pin',
                label: props.pinned
                  ? translateUntrusted('sessionItemMenuUnpinOption')
                  : translateUntrusted('sessionItemMenuPinOption'),
                icon: <IconPinOutline16 size={16} color={tokens.color.textSecondary} />,
                onSelect: props.onTogglePin,
              },
              {
                key: 'rename',
                label: translateUntrusted('sessionItemMenuRenameOption'),
                icon: <IconEditOutline16 size={16} color={tokens.color.textSecondary} />,
                onSelect: props.onRename,
              },
              {
                key: 'delete',
                label: translateUntrusted('delete'),
                icon: <IconTrashOutline16 size={16} color={tokens.color.danger} />,
                danger: true,
                onSelect: props.onDelete,
              },
            ]}
          >
            {({ toggle }) => (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={translateUntrusted('more')}
                onPress={toggle}
                hitSlop={8}
                style={({ pressed }) => [
                  styles.sessionActionButton,
                  { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent' },
                ]}
              >
                <IconEllipsisOutline16 size={16} color={tokens.color.textSecondary} />
              </Pressable>
            )}
          </Menu>
        </View>
      </Pressable>
    </Animated.View>
  )
}

export default function ChatWorkbenchRoute(): ReactNode {
  const tokens = useTokens()
  const router = useRouter()
  /**
   * 抽屉宽度：旧版侧栏是**固定** 261px 的常驻列（`Sider.module.css:6`），RN 侧在手机上
   * 是覆盖式抽屉，写死 300 + `maxWidth: '82%'` 会在窄屏（360）留下 4px 缝隙、在 390 上
   * 与旧版的观感又对不上。这里改成按屏宽算：`min(300, 屏宽 - 48)` ——
   * 上界 300 与旧 261 加两侧留白同量级，下界保证永远留出 48px 的遮罩可点区用于关闭。
   */
  const { width: windowWidth } = useWindowDimensions()
  const drawerWidth = Math.min(300, Math.max(0, windowWidth - 48))
  const runtime = useShellRuntime()
  const basePorts = useChatScreenPortsOptional() as ChatScreenPortsWithExtras | null
  /**
   * 「开启新对话」发生在已经是新对话（路由参数没变、`_layout` 不会重建端口）时：
   * 换一个端口身份（浅拷贝）让 `useChatScreen` 重建 core，再配合 `ports.resetSession()` 清掉装配层的会话。
   * 不动 `_layout.tsx`。
   */
  const [newChatNonce, setNewChatNonce] = useState(0)
  /**
   * 路由里的会话盘上已经没有了（被删后路由残留 / 返回栈回到旧会话）：
   * 降级成新对话（路由换成 `new`），不停在「会话还没读出来」的死状态。错误只进日志。
   */
  const sessionMissingRef = useRef<(missingId: string) => void>(() => undefined)
  sessionMissingRef.current = (missingId: string): void => {
    pendingPromptRef.current = null
    chatRequestPreferences.set({ customPrompt: '' })
    router.replace('/?sessionId=new')
    void missingId
  }
  const ports = useMemo<ChatScreenPortsWithExtras | null>(
    () =>
      basePorts === null
        ? null
        : {
            ...basePorts,
            onSessionMissing: (missingId: string) => sessionMissingRef.current(missingId),
            log: (event: string, detail: Readonly<Record<string, unknown>>) => {
              console.warn(`[chat] ${event}`, detail)
            },
          },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- newChatNonce 只用来换端口身份
    [basePorts, newChatNonce]
  )
  const { view, actions } = useChatScreen(ports)
  const rich = ports?.rich ?? null
  /** 聊天请求参数（快速/专家、深度思考、智能搜索）：界面开关与请求装配读同一份持有者 */
  const preferences = useChatRequestPreferences()
  const insets = ports?.insets ?? ZERO_INSETS
  // 抽屉可见性是**纯界面状态**（旧版 Sider 的 open/close），不来自也不写回聊天状态机
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [drawerMounted, setDrawerMounted] = useState(false)
  const reducedMotion = useReducedMotion()
  const runRouteAction = useRouteAction()
  /**
   * 聊天设置抽屉的可见性与**草稿**（旧版 `ChatSettings.tsx` 的三层导航在 RN 侧收成一个抽屉）。
   *
   * 草稿为什么在本页：新契约 `src/services/contracts/chat.ts:211` 的 `Session` 里没有
   * `customSystemPrompt` / `background` 字段（旧版 `services/chat/types.ts` 有），也没有
   * 「按 sessionId 存背景图」的端口 —— 读库与落库都接不上，所以抽屉的数据一律受控：
   * 这里只放内存草稿（输入 / 选样式 / 拖滑杆是真交互），抽屉内**不传** `onSave` / `onUpload` / `onReset`，
   * 对应按钮如实禁用，绝不假装保存成功（见 ChatSettingsSheet 文件头与报告 gaps）。
   */
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsPromptDraft, setSettingsPromptDraft] = useState('')
  /**
   * 「仅对当前聊天生效」的自定义提示词：按会话 id 存在设置表里（`chat.sessionPrompt.<id>`，走 `features.settings`），
   * 内存里的副本在 `chatRequestPreferences.customPrompt`，请求装配据此带一条 system 消息。
   * 新对话还没有会话 id 时先只放内存（`pendingPromptRef`），第一轮产生会话 id 后再落库。
   */
  const [settingsPromptSaved, setSettingsPromptSaved] = useState('')
  const [settingsPromptBusy, setSettingsPromptBusy] = useState(false)
  const [settingsPromptFailed, setSettingsPromptFailed] = useState(false)
  const pendingPromptRef = useRef<string | null>(null)
  const [settingsBackgroundStyle, setSettingsBackgroundStyle] = useState<ChatBackgroundStyleKey>('default')
  const [settingsBackgroundOpacity, setSettingsBackgroundOpacity] = useState(DEFAULT_BACKGROUND_OPACITY)
  const [settingsBackgroundBlur, setSettingsBackgroundBlur] = useState(DEFAULT_BACKGROUND_BLUR)
  /**
   * 抽屉滑入：旧版 `.drawer`（`Sider.module.css:518-536`）`transform: translateX(-100%) → 0`，
   * 时长 `--motion-duration-drawer` 240ms（`motion.css:30`）、曲线 `--motion-ease-drawer`（`motion.css:26`）。
   * 遮罩（`:578-594`）与面板同一条时长：`opacity: 0 → 1`，避免「背景先到位、面板还在飘」。
   * V3: close keeps the drawer mounted until its native-driven exit completes.
   */
  const drawerSlide = useRef(new Animated.Value(0)).current
  const { drawerMs, easeDrawerBezier } = tokens.motion
  useEffect(() => {
    if (!drawerMounted) return
    if (reducedMotion) {
      drawerSlide.setValue(drawerOpen ? 1 : 0)
      if (!drawerOpen) setDrawerMounted(false)
      return
    }
    const animation = Animated.timing(drawerSlide, {
      toValue: drawerOpen ? 1 : 0,
      duration: drawerOpen ? drawerMs : Math.min(drawerMs, 180),
      easing: Easing.bezier(
        easeDrawerBezier[0],
        easeDrawerBezier[1],
        easeDrawerBezier[2],
        easeDrawerBezier[3]
      ),
      useNativeDriver: true,
    })
    animation.start(({ finished }) => { if (finished && !drawerOpen) setDrawerMounted(false) })
    return () => animation.stop()
  }, [drawerOpen, drawerMounted, drawerSlide, drawerMs, easeDrawerBezier, reducedMotion])
  const drawerTranslateX = useMemo(
    () => drawerSlide.interpolate({ inputRange: [0, 1], outputRange: [-drawerWidth, 0] }),
    [drawerSlide, drawerWidth]
  )
  /** 抽屉列表的数据：`null` = 还没读到（既不是「没有会话」也不是「读失败」） */
  const [drawerSessions, setDrawerSessions] = useState<readonly SessionSummary[] | null>(null)
  const [drawerLoadFailed, setDrawerLoadFailed] = useState(false)
  /** 未读公告数（旧版 `Sider.tsx:36` 的 `useAnnouncements().unreadCount`），0 = 不挂红点 */
  const [unreadAnnouncements, setUnreadAnnouncements] = useState(0)
  /**
   * 公告列表快照（含已读标记）：`null` = 还没读到 / 读失败。
   * 同一个快照供两处用 —— 底部设置行的未读徽标（`AnnouncementBadge`）与首次进入的强制阅读弹窗
   * （`AnnouncementPopup`）。旧版是 `useAnnouncements()` 一个订阅源喂四处，RN 侧就一次拉取。
   */
  const [announcementItems, setAnnouncementItems] = useState<readonly AnnouncementView[] | null>(null)
  /**
   * 强制阅读弹窗（旧版 `AnnouncementPopup.tsx`）：候选 = **列表里最新的一条**（不是「最新的未读」），
   * 门禁账按 id 记 —— 同一条永远只强制一次（`readGate.isPermanentlyRead`）。
   * 门禁账经 `features.announcements.readGateBook / saveGateBook` 落盘（键 `chat-demo:announcement-gate-book`），跨冷启动保留。
   */
  const [popupItem, setPopupItem] = useState<AnnouncementView | null>(null)
  const [popupOpen, setPopupOpen] = useState(false)
  const [announcementsRefresh, setAnnouncementsRefresh] = useState(0)
  const readGateBook = useRef<Record<string, number>>({})
  /** 弹窗判定只做一次（旧版 `decided`）：判完关掉设置 / 切页都不再重弹 */
  const popupDecided = useRef(false)

  const closeDrawer = (): void => {
    setDrawerOpen(false)
  }
  const go = (href: string): void => {
    runRouteAction(() => {
      closeDrawer()
      router.push(href)
    })
  }
  /**
   * 开一个全新对话。当前路由已经是新对话时 `router.replace` 不会重建端口（参数没变），
   * 所以在页内重置：中止在飞的一轮、清装配层会话与待发附件、换端口身份重建 core。
   */
  const openNewConversation = (): void => {
    const sid = ports?.sessionId ?? null
    if (ports !== null && (sid === null || sid === 'new')) {
      if (view.streaming) {
        actions.stop()
      }
      ports.resetSession?.()
      setNewChatNonce((n) => n + 1)
      return
    }
    router.replace('/?sessionId=new')
  }
  const startNewChat = (): void => {
    closeDrawer()
    openNewConversation()
  }
  /**
   * 抽屉里点一条会话 = **就地切换**：留在聊天工作台，只把路由参数换成新 sessionId，
   * 由 `app/_layout.tsx` 用新 id 重建聊天端口（与 `(main)/sessions.tsx` 的
   * `buildSessionSwitchHref` 同一口径），然后关抽屉。
   */
  const switchSession = (sessionId: string): void => {
    closeDrawer()
    router.replace(`/?sessionId=${encodeURIComponent(sessionId)}`)
  }

  // 抽屉的会话数据：旧版是 `useChatStore(state => state.sessions)`（`Sider.tsx:24`），
  // 移动端的同一个真源是会话仓储的 `loadSessionSummaries()`（`(main)/sessions.tsx` 用的也是它）。
  // 提成回调，是因为「置顶 / 取消置顶」之后要就地重读一次（不能停在上一次的排序上）。
  const reloadDrawerSessions = useCallback(async (): Promise<void> => {
    const container = runtime.container
    if (container === null) {
      setDrawerLoadFailed(true)
      return
    }
    try {
      const summaries = await container.ports.features.sessions.store.loadSessionSummaries()
      setDrawerSessions(summaries)
      setDrawerLoadFailed(false)
    } catch {
      setDrawerSessions(null)
      setDrawerLoadFailed(true)
    }
  }, [runtime.container])

  // 每次打开抽屉重读一次：用户在别处新建/改名/置顶后，抽屉里的列表跟着更新，不做第二份缓存。
  useEffect(() => {
    if (!drawerOpen) {
      return
    }
    void reloadDrawerSessions()
  }, [drawerOpen, reloadDrawerSessions])

  /**
   * 未读公告数：旧版侧栏底部「设置」行右端的红点（`Sider.tsx:36` + `Sider.module.css:686-691`
   * 的 `.settingsBadge`）。移动端同一个真源是 `features.announcements.list()`
   * （装配见 `src/shell/assembleFeatures.ts:161-170`）。`unread` 为 `null` 表示**未知**
   * （断网 / 解析失败），按「没有未读」处理 —— 不编一个数字，也不把失败当成功。
   *
   * 拉取时机：**挂载时就拉一次**（弹窗要在首屏判定，不能等用户拉开抽屉），抽屉每次打开再拉一次
   * 让徽标跟上——`announcementsRefresh` 是「标记已读之后重读」用的同一把扳手。
   */
  useEffect(() => {
    const container = runtime.container
    if (container === null) {
      return
    }
    let alive = true
    container.features.announcements
      .list()
      .then((result) => {
        if (!alive) {
          return
        }
        setUnreadAnnouncements(typeof result.unread === 'number' ? result.unread : 0)
        setAnnouncementItems(result.items)
      })
      .catch(() => {
        if (alive) {
          setUnreadAnnouncements(0)
        }
      })
    return () => {
      alive = false
    }
  }, [drawerOpen, announcementsRefresh, runtime.container])

  /**
   * 首次进入判定（旧版 `AnnouncementPopup.tsx:84-126` 的同一套口径）：
   * 候选 = 列表里**最新的一条**；已读 / 已在门禁账上 → 不弹。
   * 旧版还会避开「设置弹窗正开着」的两层 dialog，RN 侧设置是独立路由页，天然不叠层。
   */
  useEffect(() => {
    if (popupDecided.current || announcementItems === null) {
      return
    }
    popupDecided.current = true
    const candidate = announcementItems[0]
    if (candidate === undefined) {
      return
    }
    // 门禁账跨冷启动：先把落盘的账并进内存账，再判「是否已强制过」（旧版同样落 localStorage）
    const persisted = runtime.container?.features.announcements.readGateBook() ?? {}
    readGateBook.current = { ...persisted, ...readGateBook.current }
    if (candidate.read || isPermanentlyRead(candidate.id, readGateBook.current)) {
      return
    }
    setPopupItem(candidate)
    // 开一个门禁会话：`startGate` 记下「弹窗出现那一刻」的墙钟，之后 `finish` 按差值算读没读满
    // （R3 的 pause/resume 旧版就明确不用于这里：切后台照常计时）。
    startGate(candidate.id, Date.now())
    setPopupOpen(true)
  }, [announcementItems])

  /**
   * 5 秒强制阅读（旧版 `useForcedReadTimer.ts` 的墙钟口径：切后台照常计时，回来直接算满）。
   * 读满即写门禁账 —— 用户读满就切后台、进程被杀，也不会被强制第二次。
   */
  const popupCountdown = useForcedReadCountdown({
    id: popupOpen ? (popupItem?.id ?? null) : null,
    active: popupOpen,
    onFinished: (id: string) => {
      readGateBook.current = finishReadGate(id, Date.now(), readGateBook.current).book
      runtime.container?.features.announcements.saveGateBook(readGateBook.current)
    },
  })

  /** 关闭弹窗：`confirmRead` 为真时（点「知道了」）才顺带标已读，否则只记门禁 */
  const closeAnnouncementPopup = (confirmRead: boolean): void => {
    if (!popupCountdown.ready) {
      return
    }
    const id = popupItem?.id
    if (id !== undefined) {
      readGateBook.current = finishReadGate(id, Date.now(), readGateBook.current).book
      runtime.container?.features.announcements.saveGateBook(readGateBook.current)
      if (confirmRead) {
        const container = runtime.container
        const total = announcementItems?.length ?? 0
        container?.features.announcements.markRead(id, total).then(() => {
          // 标完已读重读一次：红点、列表里的未读字重、徽标计数都来自同一份快照
          setAnnouncementsRefresh((prev) => prev + 1)
        })
      }
    }
    setPopupOpen(false)
  }

  /**
   * 置顶 / 取消置顶：旧版 `SessionItem.tsx:122-127` 的菜单项 → `pinSession(id)`。
   *
   * 移动端 F01 端口只声明了五件事（`ports/sessionStore.ts:12-20`，注释明说「实现侧多出来的
   * `pinSession` 留给装配层」），所以这里走**用例**而不是直连仓储：`openSession` 读出来、
   * 改 `pinnedAt`、`saveSession` 写回去 —— 与 `(main)/sessions.tsx` 背后那个
   * `useSessionsScreen.ts:281-306` 的 `togglePin` 完全同一口径（未置顶 = **缺键**，
   * 取消置顶要 `delete`，留 `undefined`/`null` 会被列表读成「置顶于 null」）。
   */
  /**
   * 选择模式（旧版 `Sider.tsx:264-296` 的表头 + `:328-366` 的底栏）：进入后逐条勾选，
   * 底栏给「已选 N 条」+ 全选 / 反选 / 导出选中 / 删除。
   *
   * 勾选态是**纯界面状态**，不写 store：关掉抽屉或切走会话都不该带着上一轮的选择。
   */
  const [selecting, setSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([])
  /** 行菜单里点了「重命名」的那一条（`null` = 弹窗关着）；`renameDraft` 是输入框草稿 */
  const [renaming, setRenaming] = useState<SessionSummary | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  /** 等确认删除的会话 id：行菜单的单条与选择模式的多条共用同一条通路（`null` = 弹窗关着） */
  const [deletingIds, setDeletingIds] = useState<readonly string[] | null>(null)
  /** 会话动作进行中：禁重复提交（连点两次「删除」不该删两遍） */
  const [sessionBusy, setSessionBusy] = useState(false)
  /** 用户动作失败的提示（`null` = 没有错误）；重命名 / 删除 / 复制失败如实弹出来，不吞 */
  const [actionNotice, setActionNotice] = useState<string | null>(null)

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  /** 全选 / 反选的作用域 = 抽屉当前的整份列表（含置顶组），与旧版 `Sider.tsx:50-56` 同口径 */
  const allSessionIds = useMemo(
    () => (drawerSessions === null ? [] : drawerSessions.map((session) => session.id)),
    [drawerSessions]
  )
  const exitSelection = (): void => {
    setSelecting(false)
    setSelectedIds([])
  }
  const toggleSelected = (id: string): void => {
    setSelectedIds((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    )
  }
  const selectAllSessions = (): void => {
    setSelectedIds(allSessionIds)
  }
  const invertSelection = (): void => {
    setSelectedIds(allSessionIds.filter((id) => !selectedSet.has(id)))
  }

  /**
   * 重命名（旧版 `SessionItem.tsx:56-72` 的内联输入 + `renameSession(id, title)`）。
   *
   * 真调用走 `features/sessions.renameSession`：它先 open 再 rename，标题 trim 后为空直接拒，
   * 不在存储里的 id 变成明确失败（不会在 IDB 里造出一条只有标题的孤儿记录）。
   * 与旧版同口径的「没改动就不写库」：trim 后为空或与原名相同 → 直接关弹窗。
   */
  const openRename = (summary: SessionSummary): void => {
    setRenameDraft(summary.title)
    setRenaming(summary)
  }
  const commitRename = async (): Promise<void> => {
    const container = runtime.container
    const target = renaming
    if (container === null || target === null || sessionBusy) {
      return
    }
    const next = renameDraft.trim()
    if (next === '' || next === target.title) {
      setRenaming(null)
      return
    }
    setSessionBusy(true)
    try {
      const result = await renameSession({ store: container.ports.features.sessions.store }, target.id, next)
      if (!result.ok) {
        setActionNotice(DRAWER_LABELS.renameFailed)
        return
      }
      setRenaming(null)
      await reloadDrawerSessions()
    } catch {
      setActionNotice(DRAWER_LABELS.renameFailed)
    } finally {
      setSessionBusy(false)
    }
  }

  /**
   * 删除（旧版 `Sider.tsx:63-97` 的确认弹窗 → `removeSession`）：先确认，再走
   * `features/sessions.deleteSession` —— 它固定「先 open → 再清该会话记忆 → 再删会话」，
   * 任一步失败都返回明确失败码（`session-memory-clear-failed` / `session-delete-partial`），
   * 绝不会把「删了一半」当成功。多条删除逐条跑同一个用例，有一条失败就如实提示。
   */
  const openDelete = (ids: readonly string[]): void => {
    if (ids.length > 0) {
      setDeletingIds(ids)
    }
  }
  const confirmDelete = async (): Promise<void> => {
    const container = runtime.container
    const ids = deletingIds
    if (container === null || ids === null || ids.length === 0 || sessionBusy) {
      return
    }
    setSessionBusy(true)
    let failed = false
    // 正在看的会话（路由里的 id，或新对话第一轮之后装配层才知道的 id）
    const viewedId = realSessionId(ports?.currentSessionId?.() ?? ports?.sessionId ?? null)
    let deletedViewed = false
    try {
      for (const id of ids) {
        // 走特性门面：先清该会话记忆、再删会话、成功后回收附件原件（见 assembleFeatures 的 sessions.remove）
        const result = await container.features.sessions.remove(id)
        if (!result.ok) {
          failed = true
        } else {
          if (id === viewedId) {
            deletedViewed = true
          }
          // 会话没了，它的「仅对此聊天生效」提示词不留孤儿记录（失败不影响删除结果）
          await restoreDefaultSetting(container.ports.features.settings, sessionPromptSpec(id)).catch(
            () => undefined
          )
        }
      }
    } catch {
      failed = true
    } finally {
      setDeletingIds(null)
      setSelectedIds((current) => current.filter((id) => !ids.includes(id)))
      setSessionBusy(false)
    }
    await reloadDrawerSessions()
    if (failed) {
      setActionNotice(translateUntrusted('sessionDeleteFailed'))
    }
    if (deletedViewed) {
      // 删掉的正是正在看的会话：留在它的空壳上没有意义，回到一个新对话。
      // 先让当前端口「脱离」那条会话（不再报它的 id、不再去盘上读它），再换路由：
      // 即使路由还没来得及换、或之后某次重建又拿到旧端口，也不会拿着已删 id 读出 session-not-found。
      ports?.resetSession?.()
      pendingPromptRef.current = null
      chatRequestPreferences.set({ customPrompt: '' })
      setSettingsPromptSaved('')
      setSettingsPromptDraft('')
      closeDrawer()
      openNewConversation()
    }
  }

  const togglePinned = (summary: SessionSummary): void => {
    const container = runtime.container
    if (container === null) {
      return
    }
    const store = container.ports.features.sessions.store
    void openSession({ store }, summary.id)
      .then(async (opened) => {
        if (!opened.ok) {
          return
        }
        const next = { ...opened.value }
        if (typeof next.pinnedAt === 'number') {
          delete next.pinnedAt
        } else {
          next.pinnedAt = Date.now()
        }
        await store.saveSession(next)
        await reloadDrawerSessions()
      })
      .catch(() => undefined)
  }

  const drawerGroups = useMemo(
    () => (drawerSessions === null ? [] : buildDrawerGroups(drawerSessions, Date.now())),
    [drawerSessions]
  )
  /** 当前会话 id：端口里带的 `sessionId`，没有会话时是 `'new'`（`chatScreenWiring.ts:638`） */
  const activeSessionId = ports?.sessionId ?? null
  /** 真实会话 id：路由里的 id，或新对话发出第一条之后装配层才知道的 id；都没有 = null */
  const knownSessionId = realSessionId(ports?.currentSessionId?.() ?? activeSessionId)

  /**
   * 会话自动标题（旧版规则见 `src/services/chat/autoTitle.ts` 文件头）：
   * 首轮回答结束后补一次很小的标题请求，模型那头不成就在本地截取首条消息。
   *
   * 三条边界：
   *   · 只在**首轮**（一问一答）生成，后续消息不再改标题；
   *   · 只在标题还是默认「新对话」时动手 —— 用户手动改过名就绝不覆盖；
   *   · 生成失败静默回退，标题保持原样，绝不影响对话主链路。
   */
  const autoTitlePendingRef = useRef(false)
  const autoTitleDoneRef = useRef<string | null>(null)
  useEffect(() => {
    if (view.streaming) {
      // 这一轮正在回答：记下「刚跑过一轮」，等它结束后再决定要不要生成标题
      autoTitlePendingRef.current = true
      return
    }
    const container = runtime.container
    const sessionId = knownSessionId
    if (!autoTitlePendingRef.current || container === null || sessionId === null) {
      return
    }
    autoTitlePendingRef.current = false
    const generate = container.ports.generateSessionTitle
    if (generate === undefined || autoTitleDoneRef.current === sessionId) {
      return
    }
    if (view.messages.length !== 2) {
      return
    }
    const firstUser = view.messages.find((message) => message.role === 'user')
    const text = firstUser?.text.trim() ?? ''
    if (text === '') {
      return
    }
    const currentTitle = drawerSessions?.find((session) => session.id === sessionId)?.title ?? ''
    // 「新对话」和「首条消息原文截断」都算没取过名；用户改过名就不再动（见 isUntouchedSessionTitle）
    if (!isUntouchedSessionTitle(currentTitle, text, translateUntrusted('untitledChat'))) {
      return
    }
    autoTitleDoneRef.current = sessionId
    void generate(text)
      .then(async (title) => {
        const next = title.trim()
        if (next === '') {
          return
        }
        const result = await renameSession(
          { store: container.ports.features.sessions.store },
          sessionId,
          next,
        )
        if (result.ok) {
          await reloadDrawerSessions()
        }
      })
      .catch(() => {
        // 标题失败不该冒泡：保持「新对话」，用户可手动改名
      })
  }, [view.streaming, view.messages, knownSessionId, drawerSessions, runtime.container, reloadDrawerSessions])

  // ── 自定义提示词：换会话时读回该会话的提示词；新对话落库前只放内存 ──────────────────────
  useEffect(() => {
    const container = runtime.container
    if (knownSessionId === null) {
      pendingPromptRef.current = null
      chatRequestPreferences.set({ customPrompt: '' })
      setSettingsPromptSaved('')
      setSettingsPromptDraft('')
      setSettingsPromptFailed(false)
      return
    }
    if (container === null) {
      return
    }
    const spec = sessionPromptSpec(knownSessionId)
    const pending = pendingPromptRef.current
    if (pending !== null) {
      // 新对话里先存的提示词：第一轮产生会话 id 之后落库（内存里的副本已经在生效）
      pendingPromptRef.current = null
      void updateSetting(container.ports.features.settings, spec, pending)
        .then(() => setSettingsPromptSaved(pending))
        .catch(() => setSettingsPromptFailed(true))
      return
    }
    // 先清掉上一个会话的提示词，读回来之前不许带着它发请求
    chatRequestPreferences.set({ customPrompt: '' })
    setSettingsPromptFailed(false)
    let alive = true
    void getSetting(container.ports.features.settings, spec)
      .then((state) => {
        if (!alive) {
          return
        }
        const text = state.status === 'explicit' ? state.value : ''
        chatRequestPreferences.set({ customPrompt: text })
        setSettingsPromptSaved(text)
        setSettingsPromptDraft(text)
      })
      .catch(() => {
        if (alive) {
          setSettingsPromptSaved('')
          setSettingsPromptDraft('')
        }
      })
    return () => {
      alive = false
    }
  }, [runtime.container, knownSessionId, newChatNonce])

  const saveSettingsPrompt = (): void => {
    const container = runtime.container
    const text = settingsPromptDraft.trim()
    if (container === null || settingsPromptBusy) {
      return
    }
    if (knownSessionId === null) {
      // 还没有会话 id：先让它对这一轮生效，会话 id 出现后落库
      pendingPromptRef.current = text
      chatRequestPreferences.set({ customPrompt: text })
      setSettingsPromptSaved(text)
      setSettingsPromptFailed(false)
      return
    }
    setSettingsPromptBusy(true)
    setSettingsPromptFailed(false)
    void updateSetting(container.ports.features.settings, sessionPromptSpec(knownSessionId), text)
      .then(() => {
        chatRequestPreferences.set({ customPrompt: text })
        setSettingsPromptSaved(text)
        setSettingsPromptDraft(text)
      })
      .catch(() => setSettingsPromptFailed(true))
      .finally(() => setSettingsPromptBusy(false))
  }

  // ── 附件：回形针 / 托盘选文件 → 真解析 → 写进装配层的待发附件（`rich.setAttachments`）──────
  const [attachVersion, setAttachVersion] = useState(0)
  const [attachChannel, setAttachChannel] = useState('third-party')
  const parsePickedFile = useMemo(() => createPickedFileParser(), [])
  const pickerRef = useRef<(() => void) | null>(null)
  const attachmentDrafts = useMemo<readonly DraftAttachment[]>(
    () => (rich === null ? [] : rich.getAttachments().map(toDraftAttachment)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- attachVersion 是「待发附件变了」的信号
    [rich, attachVersion]
  )
  // 发出去之后装配层清空了待发附件：要在「这一轮收尾」时重读草稿，托盘才会清空。
  // 只盯消息条数不行：提交瞬间条数就 +2，那时装配层还没清（清在 `chat.send` 返回、消息入库之后），
  // 之后条数不再变，托盘就停在旧草稿上、下一条消息会再带一次。`view.streaming` 在一轮结束时翻回
  // false，正好是「已入库 / 已失败」的落点；失败（`ok: false`）装配层不清，重读后附件仍在，可重试。
  useEffect(() => {
    setAttachVersion((v) => v + 1)
  }, [view.messages.length, view.streaming, newChatNonce])

  const patchAttachment = (attachmentId: string, patch: Partial<RichAttachmentItem>): void => {
    if (rich === null) {
      return
    }
    rich.setAttachments(
      rich.getAttachments().map((item) => (item.attachmentId === attachmentId ? { ...item, ...patch } : item))
    )
    setAttachVersion((v) => v + 1)
  }
  const attachmentTray: AttachmentTrayProps = {
    providerKind: attachChannel,
    drafts: attachmentDrafts,
    pickerRef,
    onDraftsChange: (next) => {
      if (rich === null) {
        return
      }
      const existing = new Map(rich.getAttachments().map((item) => [item.attachmentId, item]))
      rich.setAttachments(
        next.map(
          (draft): RichAttachmentItem =>
            existing.get(draft.attachmentId) ?? {
              attachmentId: draft.attachmentId,
              name: draft.name,
              kind: draft.kind,
              status: 'parsing',
              ...(draft.readable === undefined ? {} : { readable: draft.readable }),
            }
        )
      )
      setAttachVersion((v) => v + 1)
    },
    parseDocument: async (picked, attachmentId) => {
      try {
        const parsed = await parsePickedFile(picked)
        patchAttachment(attachmentId, {
          status: 'parsed',
          text: parsed.text,
          sha256: parsed.sha256,
          // 随提问一起落进消息的附件元数据（气泡上的文件卡片、重载后的附件都读它）。
          // `id` 用附件库的口径 `att:<sha256>`：请求组装时凭它取回正文（正文不进消息内容）。
          // 手机端没有上传通道，serverId 留空。
          file: {
            id: `att:${parsed.sha256}`,
            serverId: '',
            name: picked.name,
            size: picked.size,
            isImage: false,
            mimeType: picked.mimeType,
          },
        })
        return { text: parsed.text }
      } catch (error) {
        patchAttachment(attachmentId, { status: 'failed' })
        throw error
      }
    },
    // 「移除并发送」：托盘已经把被拦的附件摘掉了，剩下的随这一条发出
    onSend: () => actions.submit(),
  }

  // 当前选择的模型：决定附件渠道档位，并同步给请求装配（请求体里的 model 跟随模型页）。
  // 每次回到聊天页都重读一次（用户刚在模型页换了模型）。
  useFocusEffect(
    useCallback(() => {
      const container = runtime.container
      if (container === null || rich === null) {
        return undefined
      }
      let alive = true
      void container.ports.features.models.selection
        .read()
        .then((selection) => {
          if (!alive) {
            return
          }
          if (selection === null) {
            chatRequestPreferences.set({ model: null })
            return
          }
          const channel = channelOfSource(selection.sourceId)
          rich.setProviderKind(channel)
          setAttachChannel(channel)
          chatRequestPreferences.set({ model: selection.model.trim() === '' ? null : selection.model })
        })
        .catch(() => undefined)
      return () => {
        alive = false
      }
    }, [runtime.container, rich])
  )

  // ── 复制 / 下载 / 从此处分支 ──────────────────────────────────────────────────────────
  const copyToClipboard = (payload: RichCopyPayload | string): void => {
    if (rich === null) {
      return
    }
    // 失败**必须**弹出来：写剪贴板会因权限 / 原生模块缺失失败，`.catch(() => undefined)` 会让
    // 用户点了复制却什么都没发生（`10-recovery-safety.md §5.8`）。文案取主词典现成的 `copyFailed`
    // （「复制失败，请长按或选中文本后复制」），复用上面的失败弹窗，不新造 UI、也不另抄一份中文。
    void copyTextWithFeedback(
      () => rich.copyText(payload),
      setActionNotice,
      translateUntrusted('copyFailed')
    )
  }
  const [branchTarget, setBranchTarget] = useState<{
    readonly session: Session
    readonly messageId: string
  } | null>(null)
  const requestBranchFromHere = (messageId: string): void => {
    const container = runtime.container
    if (container === null || knownSessionId === null) {
      return
    }
    void openSession({ store: container.ports.features.sessions.store }, knownSessionId)
      .then((opened) => {
        if (opened.ok) {
          setBranchTarget({ session: opened.value, messageId })
        }
      })
      .catch(() => undefined)
  }
  const richProps: Partial<ChatWorkbenchProps> =
    rich === null
      ? {}
      : {
          richText: true,
          onCopyText: copyToClipboard,
          onCopyMessage: (text) => copyToClipboard(text),
          onDownloadCode: ({ fileName, text }) => {
            void rich.downloadCode({ fileName, text }).catch(() => undefined)
          },
          onRequestBranchFromHere: requestBranchFromHere,
          branchDialog:
            branchTarget === null
              ? null
              : {
                  visible: true,
                  session: branchTarget.session,
                  atMessageId: branchTarget.messageId,
                  createBranch: (input) =>
                    rich.forkFromHere({ sessionId: input.sessionId, atMessageId: input.atMessageId }),
                  onCreated: (newSessionId) => {
                    setBranchTarget(null)
                    router.replace(`/?sessionId=${encodeURIComponent(newSessionId)}`)
                  },
                  onCancel: () => setBranchTarget(null),
                },
          attachmentTray,
        }

  // 无会话时不渲染标题区（旧版 `MobileHeader.tsx:44`：`title === undefined ? null : (...)`），
  // 标题只占中间、单行截断
  const hasTitle = view.title !== ''

  // 双击回顶：RN 没有 `onDoubleClick`，自己量两次 onPress 的时间差（旧版 `MobileHeader.tsx:51`）
  const lastTitleTapRef = useRef(0)
  const onTitlePress = (): void => {
    const now = Date.now()
    const isSecondTap = now - lastTitleTapRef.current < TITLE_DOUBLE_TAP_MS
    lastTitleTapRef.current = isSecondTap ? 0 : now
    if (isSecondTap) {
      requestScrollToFirstMessage()
    }
  }

  // 主词典取词（旧版措辞的唯一真源）：这 6 条以前在本文件里另写了一份新措辞，属双轨。
  const menuLabel = translateUntrusted('expandSiderbarButton')
  const newChatLabel = translateUntrusted('newChat')
  const scrollFirstMessageLabel = translateUntrusted('scrollToFirstMessage')
  const scrollFirstMessageHint = translateUntrusted('scrollToFirstMessageHint')

  // 「附件还没接」的提示只在没有附件托盘（端口未装配）时才给；接上之后回形针真的去选文件
  const { attachUnavailable: attachUnavailableLabel, ...localLabelsRest } = LOCAL_LABELS
  const labels: ChatWorkbenchLabels = {
    ...localLabelsRest,
    ...(rich === null ? { attachUnavailable: attachUnavailableLabel } : {}),
    placeholder: translateUntrusted('chatInputPlaceholderChat'),
    modeFast: translateUntrusted('modeFast'),
    modeExpert: translateUntrusted('modeExpert'),
    modeSwitchLabel: translateUntrusted('modeSwitchLabel'),
  }

  const isDark = tokens.scheme === 'dark'
  /**
   * 「开启新对话」的按钮阴影（旧版 `Sider.module.css:56-59` 浅色三 / `:76-81` 暗色两）。
   * RN 的阴影只有一层：浅色取 `0 2px 2px rgba(106,111,117,.09)`、暗色取 `0 2px 4px rgba(106,111,117,.08)`，
   * 原始 rgba 里的 rgb(106,111,117) 不在调色板任何一档，取最近的 `bluish-700`（rgb(97,102,107)）；
   * `shadowRadius` = CSS 模糊半径 / 2（与 tokens 里 ShadowToken 的换算口径一致）。
   */
  const newChatShadow = {
    shadowColor: tokens.palette.bluish700,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: isDark ? 0.08 : 0.09,
    shadowRadius: isDark ? 2 : 1,
    elevation: 2,
  } as const

  return (
    <View style={[styles.page, { backgroundColor: tokens.color.bg, paddingTop: insets.top }]}>
      {/* 旧版 MobileHeader：左菜单 / 中标题 / 右开新对话，整条 60 高 */}
      <View style={styles.header}>
        <HeaderIconButton
          testID={HEADER_MENU_ID}
          label={menuLabel}
          onPress={() => { setDrawerMounted(true); setDrawerOpen(true) }}
        >
          <IconMenuOutline20 size={20} color={tokens.color.text} />
        </HeaderIconButton>
        {hasTitle ? (
          <>
            {/* 旧版标题是 <button>（`MobileHeader.tsx:46-58`）：双击回到首条消息，单击不绑定任何行为。
                按压/悬停底色取 `--dsw-alias-interactive-bg-hover`
                （`MobileHeader.module.css:57-61` `@media (hover: hover) &:hover`）——
                RN 没有 hover 指针，`pressed` 是同一档语义；原来是 `bgPressed`（bluish-100），比旧版重一档。 */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={scrollFirstMessageLabel}
              accessibilityHint={scrollFirstMessageLabel}
              onPress={onTitlePress}
              style={({ pressed }) => [
                styles.titleButton,
                pressed && { backgroundColor: tokens.color.interactiveHover },
              ]}
            >
              {/* 标题：`MobileHeader.module.css:64-72` `.title`（`font: var(--dsw-font-s-strong-14)` = 500 14/22） */}
              <Text style={[tokens.type.uiStrong, styles.title, { color: tokens.color.text }]} numberOfLines={1}>
                {view.title}
              </Text>
              {/* 提示：`MobileHeader.module.css:75-80` `.titleHint`（`font: var(--dsw-font-xs-13)` = 13/20） */}
              <Text
                style={[tokens.type.chip, styles.titleHint, { color: tokens.color.textMuted }]}
                numberOfLines={1}
                accessible={false}
              >
                {scrollFirstMessageHint}
              </Text>
            </Pressable>
            <HeaderIconButton
              testID={HEADER_NEW_CHAT_ID}
              label={newChatLabel}
              onPress={startNewChat}
            >
              <IconNewChatOutline20 size={20} color={tokens.color.text} />
            </HeaderIconButton>
          </>
        ) : (
          <View style={styles.titleButton} />
        )}
        {/*
          聊天设置入口（旧版 `session/ChatSettings.tsx:33-45` 的 `ChatSettingsButton`，
          `data-testid="chat-settings-open"`）。旧版图标是内联 SVG 的「两根轨道 + 两个旋钮」，
          图标集 51 个里没有同形状的滑杆图标，这里用 `IconSettingsOutline16`（同为 20 视图框描边图标，
          见报告 gaps）。按钮本体与左菜单同一档 `IconButton size="xl"`（44×44 / 圆角 50%）。
          与标题无关地常驻：空会话也要能进「聊天设置」（那里的提示词对人设同样有用）。
        */}
        <HeaderIconButton
          testID={CHAT_SETTINGS_IDS.open}
          label={translateUntrusted('settings')}
          onPress={() => setSettingsOpen(true)}
        >
          <IconSettingsOutline16 size={20} color={tokens.color.text} />
        </HeaderIconButton>
      </View>

      <ChatWorkbench
        view={view}
        labels={labels}
        insets={insets}
        actions={actions}
        preferences={preferences}
        {...richProps}
      />

      {/*
        聊天设置抽屉（旧版 `ChatSettings`）：两行功能列表 + 人设/提示词 + 聊天背景。
        `hasSession` 是旧版 `session !== undefined` 的等价物 —— 没有会话 id 时「聊天背景」禁用并写明原因
        （旧版 `ChatSettings.tsx:136-145`）。数据见上面 `settingsOpen` 注释：全受控、无落库端口。
      */}
      <ChatSettingsSheet
        visible={settingsOpen}
        hasSession={activeSessionId !== null && activeSessionId !== 'new'}
        onClose={() => setSettingsOpen(false)}
        bottomInset={insets.bottom}
        prompt={{
          draft: settingsPromptDraft,
          saved: settingsPromptSaved,
          onChange: setSettingsPromptDraft,
          busy: settingsPromptBusy,
          failed: settingsPromptFailed,
          onSave: saveSettingsPrompt,
          // 「取消」= 丢弃草稿回到已保存值（旧版 `requestClose` 在无改动时直接关；这里有改动就回滚）
          onCancel: () => setSettingsPromptDraft(settingsPromptSaved),
        }}
        background={{
          style: settingsBackgroundStyle,
          opacity: settingsBackgroundOpacity,
          blur: settingsBackgroundBlur,
          imageUri: null,
          onSelectStyle: setSettingsBackgroundStyle,
          onOpacityChange: setSettingsBackgroundOpacity,
          onBlurChange: setSettingsBackgroundBlur,
        }}
      />

      {/* 左侧抽屉（旧版 Sider 移动版）：半透明遮罩 + 从左滑入的白底面板 */}
      {drawerMounted ? (
        <View style={StyleSheet.absoluteFill} pointerEvents={drawerOpen ? "box-none" : "none"} importantForAccessibility={drawerOpen ? "auto" : "no-hide-descendants"} accessibilityElementsHidden={!drawerOpen}>
          {/*
            遮罩（旧版 `.drawerMask` `Sider.module.css:578-594`）：`inset: 0`、`z-index: 799`、
            底色 `rgba(0,0,0,.28)`（暗色 `.5`）、`opacity: 0 → 1` 与面板同一条 `--motion-duration-drawer`。
            tokens 里对应的语义色是 `--overlay-opacity`（浅色 0.36 / 暗色 0.6），与旧版抽屉遮罩的
            0.28 / 0.5 差一档 —— RN 只能给成品色，不能把令牌再乘一个系数，见报告 gaps。
          */}
          <Animated.View
            style={[
              StyleSheet.absoluteFill,
              { zIndex: 799, backgroundColor: tokens.color.overlay, opacity: drawerSlide },
            ]}
          >
            <Pressable
              testID={DRAWER_MASK_ID}
              accessibilityRole="button"
              accessibilityLabel={menuLabel}
              onPress={closeDrawer}
              style={StyleSheet.absoluteFill}
            />
          </Animated.View>
          {/*
            侧栏面板（旧版 `.sider` `Sider.module.css:1-11` + `.mobile` `:602-604`）：
            `flex-direction: column`、`background: --dsw-specific-sidebar-fill`、
            `border-right: 1px solid --dsw-alias-border-l1`、`padding: 6px 12px 0`；
            宽度 `.mobile` 写死 300 且 `max-width: calc(100vw - 48px)`（这里落成 `drawerWidth`）。
          */}
          <Animated.View
            testID={DRAWER_ID}
            style={[
              styles.drawer,
              {
                width: drawerWidth,
                backgroundColor: tokens.color.sidebarFill,
                borderRightColor: tokens.color.borderSoft,
                paddingTop: insets.top + 6,
                paddingBottom: insets.bottom,
                transform: [{ translateX: drawerTranslateX }],
              },
            ]}
          >
            {/* 顶部品牌区：旧版 `.top` + `.appName`（`Sider.module.css:13-35`）——
                `height: 48px`、`margin-bottom: 16px`、`padding: 15px 0 10px 4px`、`gap: 8px`、
                两端对齐；`.appName` 20px/22px/600、色 `--dsw-alias-brand-primary`、左侧再 4px 内边距。
                右侧收起按钮是旧版的 `IconButton size="m"`（34×34、圆角 50%、默认 `tone="tertiary"`
                = `--dsw-alias-label-tertiary`，`Sider.tsx:195-201` / `IconButton.module.css:52-56`）。 */}
            <View style={styles.top}>
              <Text style={[styles.appName, { color: tokens.color.accent }]} numberOfLines={1}>
                {I18N.appTitle}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={translateUntrusted('collapseSiderbarButton')}
                onPress={closeDrawer}
                hitSlop={8}
                style={({ pressed }) => [
                  styles.collapseButton,
                  { backgroundColor: pressed ? tokens.color.interactiveHover : 'transparent' },
                ]}
              >
                <IconPanelLeftOutline16 size={16} color={tokens.color.textMuted} />
              </Pressable>
            </View>
            {/*
              旧版 `.newChat`（`Sider.module.css:37-90`）：底 `--dsw-alias-button-elevated-fill` +
              1px **全透明**描边 `rgba(103,158,254,0)`、手机档 `height: 40px` / `padding: 0 16px` /
              `border-radius: 100px` / `font-size: 14px` / `font-weight: 500`，按压 `transform: scale(0.97)`
              （`:65-67`）。浅色三层阴影里取最外层 `0 2px 2px rgba(106,111,117,.09)` 当主阴影
              （RN 只能表达一层，颜色取调色板最接近的 bluish-700）；暗色那层 `0 2px 4px rgba(106,111,117,.08)`
              照抄 —— 暗色的 `inset 0 1px 1px` 内阴影 RN 画不出来（报告 gaps）。
            */}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={newChatLabel}
              onPress={startNewChat}
              style={({ pressed }) => [
                styles.newChatButton,
                {
                  backgroundColor: tokens.color.elevatedFill,
                  borderColor: 'transparent',
                  ...newChatShadow,
                  transform: [{ scale: pressed ? 0.97 : 1 }],
                },
              ]}
            >
              {/* 旧版按钮内前置图标 `margin-right: 6px`（`Sider.module.css:92-95`），用旧版同一个 `NewChatIcon` */}
              <View style={styles.newChatIcon}>
                <NewChatIcon size={16} color={tokens.color.text} />
              </View>
              <Text style={[styles.newChatLabel, { color: tokens.color.text }]} numberOfLines={1}>
                {newChatLabel}
              </Text>
            </Pressable>

            {/*
              表头「历史对话 + 选择」（旧版 `.listHeader` `Sider.module.css:202-230` +
              手机断点 `:626-635`）：
              · 容器 `height: 48px`、`padding: 20px 0 6px 10px`、两端对齐 —— 上 20 就是它与
                「开启新对话」之间的分区间距（按钮自己不再额外加 margin）；
              · 标题手机档 `font-size: 16px; line-height: 24px`，字重 500、字距 0.02em，色
                `--dsw-alias-label-tertiary`（桌面档 12/22，手机档放大一档）；
              · 右侧「选择」= `.listHeaderLink`，手机档 14px/22px、自身 `padding: 0 6px`、圆角 8px、
                色 `--dsw-alias-brand-text`。
              两个态共用同一个容器（旧版 `Sider.tsx:263-296`）：默认态 = 标题 +「选择」；
              多选态整行换成「全选 / 反选 / 取消」，行高一致所以切换时列表不跳动。
              **与旧版的一处有意偏差**：旧版整行只在 `sessions.length > 0` 时渲染
              （`Sider.tsx:262`），这里改成「列表读成功就渲染（含 0 条）」—— 否则本机没有会话时
              这条渲染路径永远不出现、也就永远验不到（正是本轮要修的问题）。空列表时「选择」
              按 disabled 渲染并写明原因，不是假装能点。
            */}
            {drawerSessions === null || drawerLoadFailed ? null : (
              <View style={styles.listHeader}>
                {selecting ? (
                  <View style={styles.listHeaderActions}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={selectAllSessions}
                      style={styles.listHeaderAction}
                    >
                      <Text style={[styles.listHeaderActionText, { color: tokens.color.brandText }]}>
                        {translateUntrusted('historySelectAll')}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={invertSelection}
                      style={styles.listHeaderAction}
                    >
                      <Text style={[styles.listHeaderActionText, { color: tokens.color.brandText }]}>
                        {translateUntrusted('historySelectInvert')}
                      </Text>
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      onPress={exitSelection}
                      style={styles.listHeaderAction}
                    >
                      <Text style={[styles.listHeaderActionText, { color: tokens.color.brandText }]}>
                        {translateUntrusted('cancel')}
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  <>
                    <Text style={[styles.listHeaderTitle, { color: tokens.color.textMuted }]} numberOfLines={1}>
                      {DRAWER_LABELS.history}
                    </Text>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ disabled: allSessionIds.length === 0 }}
                      accessibilityHint={
                        allSessionIds.length === 0 ? DRAWER_LABELS.selectUnavailable : undefined
                      }
                      disabled={allSessionIds.length === 0}
                      onPress={() => setSelecting(true)}
                      style={[
                        styles.listHeaderAction,
                        allSessionIds.length === 0 ? styles.listHeaderActionDisabled : null,
                      ]}
                    >
                      <Text style={[styles.listHeaderActionText, { color: tokens.color.brandText }]}>
                        {translateUntrusted('historySelectModeEnter')}
                      </Text>
                    </Pressable>
                  </>
                )}
              </View>
            )}
            {/*
              列表滚动区：`.listWrap`（`Sider.module.css:386-392`）`flex: 1; min-height: 0; margin-top: 8px`，
              `.list`（`:394-400`）`height: 100%; margin: 0 -2px; padding: 0 2px; overflow-y: auto` ——
              RN 侧落成 ScrollView 的 `marginHorizontal: -2 / paddingHorizontal: 2`，滚动条不出边。
              旧版 `.sectionHeader` 是 `position: sticky; top: 0; z-index: 20`（`:412-415`），
              RN 的分组标题无法按 section sticky（见报告 gaps），这里只保留它的静态样式。
            */}
            <ScrollView style={styles.sessionList} keyboardShouldPersistTaps="handled">
              {drawerGroups.length === 0 ? (
                <Text style={[styles.drawerEmpty, { color: tokens.color.textMuted }]}>
                  {drawerLoadFailed
                    ? translateUntrusted('sessionListLoadFailed')
                    : drawerSessions === null
                      ? translateUntrusted('sessionLoading')
                      : // 旧版空列表什么都不画（`base-drawer` 基准该区域零非背景像素）
                        null}
                </Text>
              ) : (
                drawerGroups.map((group, index) => (
                  // `.section`（`:402-410`）：`margin-top: 16px; padding-top: 4px`；`:first-child { margin-top: 0 }`
                  <View key={group.key} style={index === 0 ? styles.sectionFirst : styles.section}>
                    {/* 分组标题（今天 / 昨天 / 7 天内…）：`.sectionHeader`（`:412-423`）+ 手机档（`:651-655`）
                        `padding: 4px 10px 3px; font-size: 14px; line-height: 22px`，字重 500，
                        色 `--dsw-alias-label-tertiary`，底 `--dsw-specific-sidebar-fill`。 */}
                    <Text
                      style={[
                        styles.sectionHeader,
                        { color: tokens.color.textMuted, backgroundColor: tokens.color.sidebarFill },
                      ]}
                      numberOfLines={1}
                    >
                      {group.label}
                    </Text>
                    {group.sessions.map((session) => (
                      <DrawerSessionRow
                        key={session.id}
                        // 旧版 `SessionItem.tsx:46`：`session.title || t('untitledChat')`
                        title={session.title === '' ? translateUntrusted('untitledChat') : session.title}
                        pinned={typeof session.pinnedAt === 'number'}
                        active={session.id === activeSessionId}
                        selecting={selecting}
                        selected={selectedSet.has(session.id)}
                        onPress={() => switchSession(session.id)}
                        onToggleSelected={() => toggleSelected(session.id)}
                        onTogglePin={() => togglePinned(session)}
                        onRename={() => openRename(session)}
                        onDelete={() => openDelete([session.id])}
                      />
                    ))}
                  </View>
                ))
              )}

              {/* 旧版侧栏此处是纯空白：`base-drawer` 基准里「开启新对话」底边（dp 134）到
                  底部「设置」行（dp ~685）之间零非背景像素。整屏会话列表 / 模型 / 钱包 / 账号
                  那四行是 RN 侧的额外导航，旧版没有，已移除。
                  模型与钱包入口由设置页承载（`SettingsScreen` 内 `router.push('/models'|'/wallet')`）；
                  `(main)/profile` 目前无 UI 入口（旧版亦无独立账号页，账号信息在「账户与消费」内）。 */}
            </ScrollView>

            {/*
              多选态底部操作条（旧版 `Sider.tsx:328-366` 的 `.selectionBar`）：
              左「已选 N 条」+ 次要的「导出选中」，右红色「删除」为主操作。
              它是 `.sider` 的 flex 子项、在滚动容器 `.listWrap` **之外**，列表滚到哪一行它都在底部可见。
              两项能力如实标注：
                · 「导出选中」**禁用** —— 内核 `features/history.export({sessionIds})` 确实能产出归档条目，
                  但移动端没有把归档交给用户的端口（`src/services/platform/filePort.ts` 只是应用沙箱逻辑路径，
                  `bootstrap/capabilities.ts:58` 的 `archive-share` 根本没配适配器），
                  所以按钮 disabled + `accessibilityHint` 说明原因，不做「点了没反应」；
                · 「删除」是**真调用**（`confirmDelete` → `features/sessions.deleteSession`，逐条走用例）。
            */}
            {selecting ? (
              <View style={[styles.selectionBar, { borderTopColor: tokens.color.borderSoft }]}>
                <Text style={[styles.selectionCount, { color: tokens.color.textMuted }]} numberOfLines={1}>
                  {translateUntrusted('historyExportSelectedCount', { count: selectedIds.length })}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: true }}
                  accessibilityHint={DRAWER_LABELS.exportUnavailable}
                  disabled
                  style={styles.selectionAction}
                >
                  <Text style={[styles.selectionActionText, { color: tokens.color.brandText }]}>
                    {translateUntrusted('historyExportSelected')}
                  </Text>
                </Pressable>
                <Button
                  testID={SELECTION_DELETE_ID}
                  label={translateUntrusted('delete')}
                  variant="danger"
                  size="m"
                  disabled={selectedIds.length === 0 || sessionBusy}
                  onPress={() => openDelete(selectedIds)}
                />
              </View>
            ) : null}

            {/*
              底部账号 / 设置区（旧版 `.bottom` `Sider.module.css:425-429` + 手机档 `:657-660`：
              `height: auto; padding: 12px 0`；`.settings` `:431-472` + 手机档 `:662-664`
              `padding: 9px 10px`、圆角 12px、hover 底 `--dsw-specific-sidebar-nav-item-hover`、
              按压 `transform: scale(0.97)`；`.settingsIcon` 手机档 20×20（`:666-674`）、
              `.settingsLabel` 手机档 `margin-left: 10px; font-size: 16px; line-height: 22px`（`:676-680`）。
              右端未读公告红点 = `.settingsBadge`（`:686-691`）`margin-left: auto; margin-right: 6px`，
              点 8×8 / 计数 13-18 取 `Announcements.module.css:169-183`（`Sider.tsx:373-379`）。
            */}
            <View style={styles.bottom}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={NAV_LABELS.settings}
                onPress={() => go('/settings')}
                style={({ pressed }) => [
                  styles.settingsRow,
                  {
                    backgroundColor: pressed ? tokens.color.sidebarNavItemHover : 'transparent',
                    transform: [{ scale: pressed ? 0.97 : 1 }],
                  },
                ]}
              >
                <View style={styles.settingsIcon}>
                  <IconSettingsOutline16 size={20} color={tokens.color.text} />
                </View>
                <Text style={[styles.settingsLabel, { color: tokens.color.text }]} numberOfLines={1}>
                  {NAV_LABELS.settings}
                </Text>
                {/* 未读公告徽标：`.settingsBadge`（`Sider.module.css:686-691`）`margin-left: auto;
                    margin-right: 6px` 只负责摆放，点 / 数两件套由 `AnnouncementBadge` 画
                    （旧 `Announcements.module.css:162-183`，点 8×8、数 13/18、色 `danger`）。
                    没有未读时组件自己返回 null，与旧版「不渲染就没有红点」一致。 */}
                <View style={styles.settingsBadge}>
                  <AnnouncementBadge count={unreadAnnouncements} />
                </View>
              </Pressable>
            </View>
          </Animated.View>
        </View>
      ) : null}

      {/* 首次进入的强制阅读弹窗（旧版 `AnnouncementPopup`）：宽度 380 / 内边距 22×24 / 圆角 24
          全部来自共用的 `Modal`；这里只喂数据与 5 秒倒计时状态。 */}
      {popupItem === null ? null : (
        <AnnouncementPopup
          visible={popupOpen}
          title={popupItem.title}
          level={popupItem.level}
          metaText={formatAnnouncementTime(popupItem.publishedAt, Date.now())}
          body={popupItem.body}
          remainingSeconds={popupCountdown.remainingSeconds}
          ready={popupCountdown.ready}
          onConfirm={() => {
            closeAnnouncementPopup(true)
          }}
          onRequestClose={() => {
            closeAnnouncementPopup(false)
          }}
        />
      )}

      {/*
        重命名弹窗（旧版 `SessionItem.tsx:56-72` 是行内输入框；RN 侧改成共用 `Modal`，
        因为手机上没有「Enter / 失焦即提交」之外的收起方式，行内输入在列表里会把行高撑变形）。
        提交走 `commitRename` → `features/sessions.renameSession`（真调用）。
      */}
      <Modal
        visible={renaming !== null}
        title={translateUntrusted('sessionItemMenuRenameOption')}
        confirmLabel={translateUntrusted('confirm')}
        cancelLabel={translateUntrusted('cancel')}
        busy={sessionBusy}
        onConfirm={() => {
          void commitRename()
        }}
        onRequestClose={() => {
          if (!sessionBusy) {
            setRenaming(null)
          }
        }}
      >
        <Input
          testID={RENAME_INPUT_ID}
          label={translateUntrusted('sessionItemMenuRenameOption')}
          value={renameDraft}
          onChangeText={setRenameDraft}
          maxLength={120}
          autoFocus
          returnKeyType="done"
          onSubmitEditing={() => {
            void commitRename()
          }}
        />
      </Modal>

      {/*
        删除确认（旧版 `Sider.tsx:193-206` 的 `Modal`）：单条与多条共用一条通路。
        `dismissible={false}` —— 危险操作不允许点遮罩糊掉确认框（与 `Modal.tsx` 文件头的口径一致）。
      */}
      <Modal
        visible={deletingIds !== null}
        title={translateUntrusted('deleteSessionModalContentTitle')}
        confirmLabel={translateUntrusted('delete')}
        cancelLabel={translateUntrusted('cancel')}
        busy={sessionBusy}
        dismissible={false}
        showCloseButton={false}
        onConfirm={() => {
          void confirmDelete()
        }}
        onRequestClose={() => {
          if (!sessionBusy) {
            setDeletingIds(null)
          }
        }}
      >
        <Text style={[styles.dialogBody, { color: tokens.color.textSecondary }]}>
          {withDeleteSessionBackupNote(translateUntrusted('deleteSessionWithFilesDescription'))}
        </Text>
      </Modal>

      {/* 用户动作失败：如实弹出来（重命名 / 删除 / 复制失败各自带明确的失败文案），不静默吞掉。
          标题就是失败原因，正文不再补一句万能话术（`Modal` 的 children 可省）。
          复制失败这条是 Phase 6 补的：以前 `copyToClipboard` 写的是 `.catch(() => undefined)`，
          点复制没反应、界面看着还像成功了；现在失败会走到这里（`copyTextWithFeedback` 的 notify）。 */}
      <Modal
        visible={actionNotice !== null}
        title={actionNotice ?? ''}
        confirmLabel={translateUntrusted('close')}
        showCancelButton={false}
        onConfirm={() => setActionNotice(null)}
        onRequestClose={() => setActionNotice(null)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  /**
   * 对应旧版 `App.module.css:1-7` `.frame`：
   * `position: absolute; inset: 0; display: flex; overflow: hidden; background-color: var(--dsw-alias-bg-base)`。
   * RN 里根容器本身就是整屏，`inset: 0` 由 `flex: 1` 承接（底色在渲染处给 `tokens.color.bg`）。
   * `display: flex` 的行向在这个壳里只剩 `.main` 一个孩子，纵向下文由 ChatWorkbench 的列容器接手。
   * 顶部安全区 `paddingTop`（渲染处给 `insets.top`）是 RN 新增：旧版由 WebView 视口让开刘海。
   */
  page: { flex: 1, overflow: 'hidden' },
  /**
   * 对应旧版 `MobileHeader.module.css:1-8` `.header`：
   * `display: flex; align-items: center; flex-shrink: 0; box-sizing: border-box; height: 60px;
   *  padding: 12px 10px 4px`。
   * 内容盒高 = 60 − 12 − 4 = 44，正好容下 44×44 的图标按钮（旧版注释 `:10-11` 就是为此）。
   */
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
    height: 60,
    paddingTop: 12,
    paddingBottom: 4,
    paddingHorizontal: 10,
  },
  /**
   * 对应旧版 `MobileHeader.module.css:20-38` `.titleButton`：
   * `display: flex; align-items: center; gap: 6px; flex: 1; min-width: 0; min-height: 44px;
   *  margin: 0 12px; padding: 0 6px; border-radius: 10px; background-color: transparent`。
   * `border: none` / `cursor: pointer` / `outline: none` / `touch-action: manipulation` /
   * `-webkit-tap-highlight-color: transparent` 在 RN 无对应项（`Pressable` 本来就没有边框与 tap 高亮框）。
   * `:focus` / `:focus-visible` 的 `box-shadow: 0 0 0 2px --dsw-alias-button-primary-fill`
   * （`:45-55`，键盘可见性）RN 没有键盘焦点环 —— 见 gaps。
   */
  titleButton: {
    flex: 1,
    minWidth: 0,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginHorizontal: 12,
    paddingHorizontal: 6,
    borderRadius: 10,
  },
  /** 对应 `.title`（`MobileHeader.module.css:64-72`）的 `flex: 1; min-width: 0`
   *  —— 单行截断由渲染处的 `numberOfLines={1}` 承担（RN 默认 `text-overflow: ellipsis`）。 */
  title: { flex: 1, minWidth: 0 },
  /** 提示只占行尾一点点宽度，标题优先：对应 `.titleHint`（`MobileHeader.module.css:74-80`）的 `flex-shrink: 0`。 */
  titleHint: { flexShrink: 0 },
  /**
   * 对应旧版 `base/IconButton` 的 `size="xl"`（`IconButton.module.css:57-65` `.xl` 44×44 +
   * `:1-10` `display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
   *  padding: 0; border: none; border-radius: 50%; background-color: transparent`）。
   * 44 = `theme.css:9` `--ds-control-height-xl`；按压态见 `HeaderIconButton`。
   */
  iconButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 抽屉面板：旧版 `.sider`（`Sider.module.css:1-11`）—— `display: flex; flex-direction: column`、
  // `box-sizing: border-box`、`border-right: 1px solid`、`padding: 6px 12px 0`（左右 12 在这里，
  // 上 6 / 下 0 由安全区拼在渲染处的 `paddingTop / paddingBottom`）。
  drawer: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    // `z-index: 800`（旧版 `.drawer` `:523`），遮罩是 799（`:581`）
    zIndex: 800,
    flexShrink: 0,
    flexDirection: 'column',
    paddingHorizontal: 12,
    borderRightWidth: 1,
  },
  // 顶部品牌区：旧版 `.top`（`Sider.module.css:13-23`）
  // `gap: 8px; height: 48px; margin-bottom: 16px; padding: 15px 0 10px 4px; flex-shrink: 0`
  top: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    height: 48,
    marginBottom: 16,
    paddingTop: 15,
    paddingBottom: 10,
    paddingLeft: 4,
    flexShrink: 0,
  },
  // `.appName`（`Sider.module.css:25-35`）：`padding-left: 4px`、20px/22px/600、单行截断、品牌色
  appName: {
    minWidth: 0,
    flexShrink: 1,
    paddingLeft: 4,
    fontSize: 20,
    lineHeight: 22,
    fontWeight: '600',
  },
  // 收起按钮：旧版 `IconButton size="m"`（`IconButton.module.css:52-55`）34×34、`border-radius: 50%`
  collapseButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 新建对话按钮：旧版 `.newChat`（`Sider.module.css:37-59`）
  // `width: 100%; height: 40px; padding: 0 16px; border-radius: 100px; border: 1px solid`
  newChatButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '100%',
    height: 40,
    paddingHorizontal: 16,
    borderRadius: 100,
    borderWidth: 1,
  },
  // `.newChatIcon`（`:92-95`）：`display: flex; margin-right: 6px`
  newChatIcon: { flexDirection: 'row', marginRight: 6 },
  // `.newChat` 文字档（`:51-53`）：`font-size: 14px; font-weight: 500`（行高继承父级，不另设）
  newChatLabel: { fontSize: 14, fontWeight: '500' },
  // 表头容器：旧版 `.listHeader`（`Sider.module.css:202-212`）
  // `height: 48px; padding: 20px 0 6px 10px`、两端对齐、不收缩
  listHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexShrink: 0,
    height: 48,
    paddingTop: 20,
    paddingBottom: 6,
    paddingLeft: 10,
  },
  // `.listHeaderTitle`（`:220-230`）+ 手机档（`:626-629`）：16px/24px、500、`letter-spacing: .02em`
  // （0.02em × 16px = 0.32px，RN 只认绝对 px）
  listHeaderTitle: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '500',
    letterSpacing: 0.32,
  },
  // 「选择」：`.listHeaderLink`（`:237-253`）+ 手机档（`:631-635`）
  // `height: 22px; padding: 0 6px; border-radius: 8px; font-size: 14px; line-height: 22px`
  listHeaderAction: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
    height: 22,
    paddingHorizontal: 6,
    borderRadius: 8,
  },
  // 多选态三个文字按钮（全选 / 反选 / 取消）成组靠右，与默认态的「标题 + 选择」同一行高
  listHeaderActions: { flexDirection: 'row', alignItems: 'center', flexShrink: 0, gap: 2 },
  // 「选择」在一条会话都没有时禁用：旧版是整行不渲染，这里如实弱化而不是让按钮看着能点
  listHeaderActionDisabled: { opacity: 0.45 },
  listHeaderActionText: { fontSize: 14, lineHeight: 22, fontWeight: '400' },
  // 列表滚动区：`.listWrap`（`:386-392`）`flex: 1; min-height: 0; margin-top: 8px`
  // + `.list`（`:394-400`）`margin: 0 -2px; padding: 0 2px`（滚动条贴着面板边、不出框）
  sessionList: { flex: 1, marginTop: 8, marginHorizontal: -2, paddingHorizontal: 2 },
  // `.section`（`:402-410`）：`margin-top: 16px; padding-top: 4px`；`:first-child { margin-top: 0 }`
  section: { marginTop: 16, paddingTop: 4 },
  sectionFirst: { paddingTop: 4 },
  // 分组标题：`.sectionHeader`（`:412-423`）+ 手机档（`:651-655`）
  // `padding: 4px 10px 3px; font-size: 14px; line-height: 22px`、`font-weight: 500`
  sectionHeader: {
    paddingTop: 4,
    paddingBottom: 3,
    paddingHorizontal: 10,
    fontSize: 14,
    lineHeight: 22,
    fontWeight: '500',
  },
  // 会话行（手机档）：`.item`（`SessionItem.module.css:138-144`）
  // `height: 44px; padding: 11px 6px 11px 12px; border-radius: 16px`
  sessionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 44,
    paddingTop: 11,
    paddingBottom: 11,
    paddingLeft: 12,
    paddingRight: 6,
    borderRadius: 16,
  },
  // `.title`（`:89-96`）+ 手机档（`:146-148`）：`flex: 1; min-width: 0`、16px、行高 22px
  sessionTitle: { flex: 1, minWidth: 0, fontSize: 16, lineHeight: 22 },
  // `.pin`（`:98-103`）+ 触摸档（`:133-135`）：`margin-left: 2px`、不收缩
  sessionPin: { flexDirection: 'row', alignItems: 'center', flexShrink: 0, marginLeft: 2 },
  // `.action`（`:105-109`）+ 触摸档（`:125-131`）：
  // `width: 40px; min-width: 40px; justify-content: flex-end; margin-left: 4px`
  sessionAction: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    flexShrink: 0,
    width: 40,
    minWidth: 40,
    marginLeft: 4,
  },
  // 行内「⋯」按钮：旧版 `IconButton` 默认档 xs = 28×28（`IconButton.module.css:47-51`）、圆角 50%
  sessionActionButton: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  // 多选态的圆形勾选控件（旧版 `SessionItem.module.css` 的 `.check` / `.checkOn`）：
  // 16 图标 + 2×2 描边 = 20；未选中只留描边，选中由渲染处换成品牌蓝底 + 白色对勾
  sessionCheck: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
    flexShrink: 0,
  },
  // 勾选控件与标题之间已用 `marginRight` 留距（旧版 `.title` 在多选态不做额外缩进）
  sessionTitleAfterCheck: { flex: 1, minWidth: 0 },
  // 多选态底栏（旧版 `Sider.tsx:328-366` 的 `.selectionBar`）：与列表之间一条分隔线，
  // 左「已选 N 条」+「导出选中」，右红色「删除」。它是抽屉的 flex 子项，滚动列表不会把它推走。
  selectionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexShrink: 0,
    paddingTop: 10,
    paddingBottom: 10,
    paddingHorizontal: 10,
    borderTopWidth: 1,
  },
  selectionCount: { flexShrink: 1, minWidth: 0, fontSize: 13, lineHeight: 20 },
  selectionAction: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 22,
    paddingHorizontal: 6,
    borderRadius: 8,
    // 导出选中禁用（内核能导、端上无交付端口）：如实弱化
    opacity: 0.45,
  },
  selectionActionText: { fontSize: 13, lineHeight: 20, fontWeight: '400' },
  // 弹窗正文（删除确认的说明文字）：14px/22px，与旧版 `Modal` 的 body 同档
  dialogBody: { fontSize: 14, lineHeight: 22 },
  // 空态提示：`.searchEmpty`（`Sider.module.css:185-190`）`padding: 10px 10px 12px; font-size: 13px`
  // + 手机档（`:621-624`）`font-size: 14px; line-height: 22px`
  drawerEmpty: {
    paddingTop: 10,
    paddingBottom: 12,
    paddingHorizontal: 10,
    fontSize: 14,
    lineHeight: 22,
  },
  // 抽屉里的导航分组：与上方会话列表之间留 `.section` 的同档间距（16 + 4）
  navGroup: { marginTop: 16, paddingTop: 4 },
  // 导航行：几何取同一面旧版导航项的手机档，见 `DrawerRow` 注释（不新造数值）
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 44,
    paddingTop: 11,
    paddingBottom: 11,
    paddingLeft: 12,
    paddingRight: 6,
    borderRadius: 16,
  },
  navIcon: { width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
  navLabel: { flex: 1, minWidth: 0, marginLeft: 10, fontSize: 16, lineHeight: 22 },
  // 底部区：`.bottom`（`:425-429`）`height: 64px` + 手机档（`:657-660`）`height: auto; padding: 12px 0`
  bottom: { flexShrink: 0, paddingTop: 12, paddingBottom: 12 },
  // 设置行：`.settings`（`:431-443`）`width: 100%; border-radius: 12px` + 手机档（`:662-664`）`padding: 9px 10px`
  settingsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    width: '100%',
    paddingTop: 9,
    paddingBottom: 9,
    paddingHorizontal: 10,
    borderRadius: 12,
  },
  // `.settingsIcon` 手机档（`:666-674`）：`width/height: auto` 且内部 `svg { width: 20px; height: 20px }`
  settingsIcon: { width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
  // `.settingsLabel` 手机档（`:676-680`）：`margin-left: 10px; font-size: 16px; line-height: 22px`
  settingsLabel: { minWidth: 0, flexShrink: 1, marginLeft: 10, fontSize: 16, lineHeight: 22 },
  // 未读公告徽标：`.settingsBadge`（`:686-691`）`align-items: center; margin-left: auto; margin-right: 6px`
  // —— 红点 8×8 与未读计数 13/18 已收进 `@jingluo/ui-native` 的 `AnnouncementBadge`
  // （旧 `Announcements.module.css:169-183`），这里只剩摆放。
  settingsBadge: { flexDirection: 'row', alignItems: 'center', marginLeft: 'auto', marginRight: 6 },
})
