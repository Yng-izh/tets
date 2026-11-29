/**
 * 聊天工作台的端口注入点（W11-06）。
 *
 * 为什么要有这一层 Provider，而不是让页面自己去 `composeRoot`：
 *   · 组合根（`src/shell/composeRoot.ts`）只允许有一个，且它的产出由根布局在启动五态里持有
 *     （`app/_layout.tsx` 是 W11-08 / P4 的文件，本 WP 不许改）；
 *   · 页面因此只能「向上要端口」。Provider 缺席 = 装配未完成，必须能被**渲染出来**，
 *     而不是抛异常被全局错误边界换成一句「出错了」—— 后者既不说缺什么，也不说能不能用。
 *
 * 所以这里给两个入口：
 *   `useChatScreenPortsOptional()` 给页面用（缺席返回 null，页面如实显示「本机装配未完成」）；
 *   `useChatScreenPorts()` 给「必须有端口」的场景用（缺席直接抛：失败关闭，不许默认值顶上）。
 */
import type { ReactNode } from 'react'
import { createContext, useContext } from 'react'

import type { ChatScreenPorts } from './chatScreenCore.js'
import type { ChatScreenPortsExtras } from './chatScreenWiring.js'

/** 生产端口（`createChatScreenPorts`）带的附加能力；测试里手搓的端口可能没有，所以全部可选。 */
export type ChatScreenPortsWithExtras = ChatScreenPorts & Partial<ChatScreenPortsExtras>

/** undefined = 没有 Provider；null = Provider 显式声明「本机装配未完成」。两者对界面等价。 */
const ChatScreenPortsContext = createContext<ChatScreenPorts | null | undefined>(undefined)

export interface ChatScreenPortsProviderProps {
  /** 装配好的端口；传 null 表示「这台机器装配不了」（绝不用假端口顶替） */
  readonly ports: ChatScreenPorts | null
  readonly children: ReactNode
}

export function ChatScreenPortsProvider(props: ChatScreenPortsProviderProps): ReactNode {
  return <ChatScreenPortsContext.Provider value={props.ports}>{props.children}</ChatScreenPortsContext.Provider>
}

export const useChatScreenPortsOptional = (): ChatScreenPorts | null => useContext(ChatScreenPortsContext) ?? null

export const useChatScreenPorts = (): ChatScreenPorts => {
  const ports = useContext(ChatScreenPortsContext)
  if (ports === null || ports === undefined) {
    throw new Error(
      '聊天工作台端口缺失：需要 ChatScreenPortsProvider 注入用例 / 时钟 / ID / 会话读取（装配点在 app/_layout.tsx）'
    )
  }
  return ports
}
