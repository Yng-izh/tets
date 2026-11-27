/**
 * 消息树切片（W8-05）：会话内消息的版本与分支操作。
 *
 * 范围：追加/替换某条回复（流式增量写回同一处）、切版本（分支选择）、把补传得到的
 * serverId 写回消息、用会话里的最新消息刷新请求快照。
 *
 * 「追加」的两种来源：`planSend` / `planEdit` 等计划函数（新回复由用例层算出）与
 * 流式 `applyEvent` 的增量（由 streamOrchestrator 折叠）。本切片只负责**写回会话**这一步，
 * 所以两个来源都经同一个口（`applyReply`），保证「回复在树里的位置」只有一套规则。
 *
 * 依赖只有共享运行时（`runtime.ts`），不 import store.ts，也不会和切片之间形成环。
 */
import { selectVersion } from '../branches.js'
import { applyServerIds, refreshRequest as planRefreshRequest } from '../pure/attachmentPlan.js'
import type { AssistantMessage } from '../types.js'
import type { ChatRuntime } from './runtime.js'
import type { RoundRequest } from './types.js'

export type MessagesSlicePorts = {
  runtime: ChatRuntime
}

export const createMessagesSlice = (ports: MessagesSlicePorts) => {
  const { runtime } = ports

  /**
   * 追加 / 替换一条回复：按 id 换掉会话里的那条，保留它在树里的 parentId / selectedChildId。
   * 流式的每一帧、收尾、以及计划函数算出的新回复都走这里（拆分前是 store 的 updateReply）。
   */
  const applyReply = (sessionId: string, reply: AssistantMessage) =>
    runtime.updateReply(sessionId, reply)

  /**
   * 切版本：把当前路径切到该消息的另一个版本。流式中 / 导入中 / 删除中的会话不允许切换，
   * 守卫口径与发送入口共用 `canStartRound`。
   */
  const selectMessageVersion = (sessionId: string, messageId: string) => {
    if (!runtime.canStartRound(sessionId)) {
      return
    }
    runtime.updateSession(sessionId, (session) => selectVersion(session, messageId))
    runtime.persist(sessionId)
  }

  /** 把补传得到的 serverId 写回会话里所有引用同一附件的消息（编辑、重新生成会共用附件） */
  const saveServerIds = (sessionId: string, serverIds: Map<string, string>) => {
    if (serverIds.size === 0) {
      return
    }
    runtime.updateSession(sessionId, (session) => ({
      ...session,
      messages: applyServerIds(session.messages, serverIds),
    }))
    runtime.persist(sessionId)
  }

  /** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
  const refreshRequest = (sessionId: string, request: RoundRequest): RoundRequest => {
    const session = runtime.getSession(sessionId)
    if (!session) {
      return request
    }
    return planRefreshRequest(session.messages, request)
  }

  return { applyReply, selectMessageVersion, saveServerIds, refreshRequest }
}

export type MessagesSlice = ReturnType<typeof createMessagesSlice>
