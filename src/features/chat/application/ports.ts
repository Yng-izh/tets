import type { AssistantMessage } from '../../../services/contracts/chat.js'
import type { PlanPorts } from '../../../services/chat/pure/chatPlans.js'
import type { ChatRoundRegistry } from '../ports/chatRoundRegistry.js'
import type { ChatSessionStore } from '../ports/chatSessionStore.js'
import type { Cancellation, ChatTransport } from '../ports/chatTransport.js'

/**
 * chat 用例的全部依赖。三个 send / regenerate / continue 共用同一份：
 * 编排上的差别只在「用哪个计划函数算出这一轮的会话与请求」，之后的落盘 / 流式 / 收尾完全一样。
 */
export type ChatPorts = {
  store: ChatSessionStore
  registry: ChatRoundRegistry
  transport: ChatTransport
  /** 每一轮一个新的取消句柄；装配层用它接 AbortController */
  newCancellation: () => Cancellation
  /**
   * 计划函数要的四个端口（时钟 / id / 设置快照 / 当前模型）。
   * 类型直接取 `pure/chatPlans` 的 `PlanPorts`：计划函数是既有真源，
   * 在这里另立一份结构相同的类型只会让两边慢慢漂开。
   */
  plan: PlanPorts
  /**
   * 能否续写。`canContinueReply` 在 `services/chat/reply.ts`（依赖链带 i18n），
   * 由装配层注入 —— 与 pure/chatPlans 对 ContinuePorts 的约定一致。
   */
  canContinue: (reply: AssistantMessage) => boolean
}
