import type { MessageStreamEvent } from '../../../services/contracts/api.js'
import type { AssistantMessage, Message, UserMessage } from '../../../services/contracts/chat.js'
import type { ReplySwitches } from '../domain/switches.js'

/**
 * 取消句柄。业务只读 `cancelled` 与订阅通知，**不拥有** AbortController ——
 * 那是装配层（含平台差异）的事，业务层拿着它就能顺手 abort 别人的请求。
 */
export type Cancellation = {
  readonly cancelled: boolean
  onCancel(listener: () => void): () => void
}

/**
 * 上下文装配结果：本轮可用的历史、本轮提问、续写前缀。
 *
 * 为什么装配结果由外部给进来：请求体怎么拼（上下文预算裁剪、提醒文案、附件引用的
 * image/document 块、工具声明）属于已有的装配逻辑（contextBudget / requestBody / reply.ts）。
 * F03 只编排「什么时候发、怎么收」，拿到装配结果就够；在这里再算一遍就是第二份真源。
 */
export type ChatContext = {
  /** 不含本轮提问的可用历史（已按预算裁过） */
  history: readonly Message[]
  question: UserMessage
  /** 续写时作为前缀的旧回复；非续写为 undefined */
  prefix?: AssistantMessage
}

export type ChatRoundRequest = {
  context: ChatContext
  /** 本轮请求的开关快照（见 domain/switches.ts：来自回复对象，不再读设置） */
  switches: ReplySwitches
}

/** 流式事件：直接沿用协议层的事件类型（F03 只消费标准事件，不认识 SSE 字节）。 */
export type ChatStreamEvent = MessageStreamEvent

/**
 * 聊天传输端口。实现方（infrastructure / providers）负责协议适配、SSE、AbortController
 * 与错误映射；本模块只认这个接口，因此测试可以用脚本化的假流跑完整编排。
 */
export type ChatTransport = {
  stream(request: ChatRoundRequest, cancel: Cancellation): AsyncIterable<ChatStreamEvent>
}

