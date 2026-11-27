/**
 * 移动端主聊天工作台（W11-06）：真页面，接真组件、真状态机与真用例端口。
 *
 * 这个文件里**没有判定**：视图来自 `useChatScreen()`（core 的快照），动作来自同一个 core，
 * 页面只做两件事 —— 把端口交给 hook、把文案与安全区交给组件。
 *
 * 端口从哪来：`ChatScreenPortsProvider`（根布局注入）。**当前根布局还没有注入**
 * （`app/_layout.tsx` 属 W11-08：它现在只在启动就绪时渲染 `<Slot/>`，也没有容器 Provider），
 * 因此本页面今天会如实显示「本机装配未完成」横幅 + 关闭的输入区 ——
 * 这是失败关闭的正确表现，不是没做完：装配点接线见 `chatScreenWiring.ts` 的
 * `createChatScreenPorts(container, { sessionId })`，由 W11-08 在拿到容器后塞进 Provider。
 *
 * 路由：本仓库的主页面是 `app/index.tsx`（没有 `app/(main)/` 分组），所以工作台落在这一层。
 */
import { Link } from 'expo-router'
import type { ReactNode } from 'react'
import { View } from 'react-native'

import { AppText, useTokens } from '@jingluo/ui-native'

import { ChatWorkbench, ZERO_INSETS, type ChatWorkbenchLabels } from '../src/presentation/chat/ChatWorkbench.js'
import { useChatScreenPortsOptional } from '../src/presentation/chat/chatScreenPortsContext.js'
import { useChatScreen } from '../src/presentation/chat/useChatScreen.js'

/**
 * 这一屏的文案。i18n 归 presentation 拥有（业务模块不许持有文案），
 * 现在先集中在这一处，接 i18n 时只换这张表，不动逻辑与组件。
 */
const LABELS: ChatWorkbenchLabels = {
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
}

export default function ChatWorkbenchRoute(): ReactNode {
  const tokens = useTokens()
  const ports = useChatScreenPortsOptional()
  const { view, actions } = useChatScreen(ports)
  const insets = ports?.insets ?? ZERO_INSETS
  return (
    <View style={{ flex: 1, backgroundColor: tokens.color.bg }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 8 }}>
        <AppText variant="bodyStrong" accessibilityRole="header" numberOfLines={1}>
          {view.title === '' ? '鲸落' : view.title}
        </AppText>
        <Link href="/settings">
          <AppText variant="caption" tone="secondary">
            设置
          </AppText>
        </Link>
      </View>
      <ChatWorkbench view={view} labels={LABELS} insets={insets} actions={actions} />
    </View>
  )
}
