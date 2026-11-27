/**
 * 主聊天工作台的 hook（W11-06）：**只做接线**，一行判定都不写。
 *
 * 为什么 hook 这么薄：所有行为在 `chatScreenCore.ts`（纯闭包，可被 node 直接驱动），
 * 所有取数在 `chatScreenModel.ts`（纯 reducer + 选择器）。hook 只负责三件事：
 *   1. 拿注入的端口建/复用 core（`useMemo`：端口对象换了才重建 —— 端口身份必须稳定，
 *      否则每次渲染都新建一个 core，订阅与在飞请求都会被反复拆装）；
 *   2. 用 `useSyncExternalStore` 把 core 的快照接到 React（**不复制状态**：
 *      界面读到的就是 core 里那一份，不存在「界面 A、状态机 B」的双状态）；
 *   3. 挂载时 `boot()`（读会话 + 读中断检查点），卸载时 `dispose()`（取消增量订阅与 tick）。
 *
 * `ports === null`（根布局没注入）时不做任何事：界面显示「本机装配未完成」，发送入口关闭。
 * 这也是失败关闭的一部分 —— 没有端口就没有「看起来能发」的假象。
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react'

import {
  createChatScreenCore,
  type ChatScreenActions,
  type ChatScreenCore,
  type ChatScreenPorts,
} from './chatScreenCore.js'
import type { WorkbenchView } from './chatScreenModel.js'

export type UseChatScreenResult = {
  readonly view: WorkbenchView
  readonly actions: ChatScreenActions
  readonly core: ChatScreenCore
}

export const useChatScreen = (ports: ChatScreenPorts | null): UseChatScreenResult => {
  const core = useMemo<ChatScreenCore>(() => createChatScreenCore(ports), [ports])
  const view = useSyncExternalStore(core.subscribe, core.getSnapshot, core.getSnapshot)

  useEffect(() => {
    void core.boot()
    return () => {
      core.dispose()
    }
  }, [core])

  return { view, actions: core.actions, core }
}
