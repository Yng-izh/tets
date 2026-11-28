/**
 * 移动端主聊天工作台（W11-06 + W15-06 入口合龙）：真页面，接真组件、真状态机与真用例端口。
 *
 * 这个文件里**没有业务判定**：视图来自 `useChatScreen()`（core 的快照），动作来自同一个 core，
 * 页面只做三件事 —— 把端口交给 hook、把文案与安全区交给组件、在顶栏提供各功能页的可达导航入口。
 *
 * 端口从哪来：`ChatScreenPortsProvider`（由 `app/_layout.tsx` 在 `mayRenderMainUi` 为真且容器就绪时注入）。
 *   · 容器就绪时，根布局用 `createChatScreenPorts(container, { sessionId })` 注入真端口，
 *     本页面直接拿到真端口，输入框自动开启；
 *   · 若端口未注入或处于只读/未装配态，`useChatScreenPortsOptional()` 返回 `null`，
 *     界面如实显示「本机装配未完成，输入已关闭」（失败关闭）。
 *
 * 顶栏导航入口（W15-06）：
 *   · 会话列表：`/sessions`
 *   · 模型配置：`/models`
 *   · 钱包：`/wallet`
 *   · 账号/登录：未登录去 `/login`，已登录去 `/profile`（同时保留直达链接）
 *   · 设置：`/settings`
 */
import { Link } from 'expo-router'
import type { ReactNode } from 'react'
import { View } from 'react-native'

import { AppText, useTokens } from '@jingluo/ui-native'

import { ChatWorkbench, ZERO_INSETS, type ChatWorkbenchLabels } from '../src/presentation/chat/ChatWorkbench.js'
import { useChatScreenPortsOptional } from '../src/presentation/chat/chatScreenPortsContext.js'
import { useChatScreen } from '../src/presentation/chat/useChatScreen.js'
import { useShellRuntime } from '../src/shell/providers.js'

/**
 * 这一屏的文案与导航标签（zh / en 双语集中管理，i18n 归 presentation 拥有，业务模块不持有文案）。
 */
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
    labels: {
      placeholder: '说点什么…（回车发送，Shift+回车换行）',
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
    } satisfies ChatWorkbenchLabels,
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
    labels: {
      placeholder: 'Ask anything… (Enter to send, Shift+Enter for newline)',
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
    } satisfies ChatWorkbenchLabels,
  },
} as const

const LABELS: ChatWorkbenchLabels = WORKBENCH_I18N.zh.labels
const NAV_LABELS = WORKBENCH_I18N.zh.nav

export default function ChatWorkbenchRoute(): ReactNode {
  const tokens = useTokens()
  const runtime = useShellRuntime()
  const ports = useChatScreenPortsOptional()
  const { view, actions } = useChatScreen(ports)
  const insets = ports?.insets ?? ZERO_INSETS
  const accountSnap = runtime.container?.features.accounts.service.getSnapshot() ?? null
  const isSignedIn = accountSnap?.phase === 'signedIn'

  return (
    <View style={{ flex: 1, backgroundColor: tokens.color.bg }}>
      <View
        style={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          paddingHorizontal: 16,
          paddingVertical: 8,
          gap: 12,
        }}
      >
        <AppText variant="bodyStrong" accessibilityRole="header" numberOfLines={1}>
          {view.title === '' ? WORKBENCH_I18N.zh.appTitle : view.title}
        </AppText>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <Link href="/sessions">
            <AppText variant="caption" tone="secondary">
              {NAV_LABELS.sessions}
            </AppText>
          </Link>
          <Link href="/models">
            <AppText variant="caption" tone="secondary">
              {NAV_LABELS.models}
            </AppText>
          </Link>
          <Link href="/wallet">
            <AppText variant="caption" tone="secondary">
              {NAV_LABELS.wallet}
            </AppText>
          </Link>
          {isSignedIn ? (
            <Link href="/profile">
              <AppText variant="caption" tone="secondary">
                {NAV_LABELS.profile}
              </AppText>
            </Link>
          ) : (
            <Link href="/login">
              <AppText variant="caption" tone="secondary">
                {NAV_LABELS.login}
              </AppText>
            </Link>
          )}
          <Link href="/settings">
            <AppText variant="caption" tone="secondary">
              {NAV_LABELS.settings}
            </AppText>
          </Link>
        </View>
      </View>
      <ChatWorkbench view={view} labels={LABELS} insets={insets} actions={actions} />
    </View>
  )
}
