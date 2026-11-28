/**
 * F04 chat 的真实端口接线（W15-02 子项 A）。
 *
 * 六块依赖（`ChatPorts`）：
 *   · `store: ChatSessionStore` —— 复用 `SessionStorePort`（`loadSession` / `saveSession`）；
 *   · `registry: ChatRoundRegistry` —— 内存同步轮次占用表（`begin` / `end` / `abort`），
 *     保证同一会话并发第二轮在同步阶段被拦截；
 *   · `transport: ChatTransport` —— 基于 `NetworkPort` 发起 SSE 流式或 JSON 请求，
 *     支持 OpenAI `/v1/chat/completions`（通过 `fromOpenAISse` 翻译为 `MessageStreamEvent`）
 *     与 Anthropic `/v1/messages` 事件流；
 *   · `newCancellation: () => Cancellation` —— 每一轮独立的取消句柄；
 *   · `plan: PlanPorts` —— `{ clock, ids, settings, model }`；
 *   · `canContinue` —— 直接复用 `canContinueReply`（`src/services/chat/pure/reply.ts`）。
 */
import type {
  Cancellation,
  ChatPorts,
  ChatRoundRegistry,
  ChatRoundRequest,
  ChatSessionStore,
  ChatStreamEvent,
  ChatTransport,
} from '../../../../../src/features/chat/index.js'
import { translateOpenAIStream } from '../../../../../src/services/api/openaiAdapter.js'
import { readServerSentEvents } from '../../../../../src/services/api/sse.js'
import type { Clock, Ids, ModelPort, PlanPorts, SettingsPort } from '../../../../../src/services/chat/pure/chatPlans.js'
import { canContinueReply, getReplyText } from '../../../../../src/services/chat/pure/reply.js'
import type { MessageStreamEvent } from '../../../../../src/services/contracts/api.js'
import type { AssistantMessage } from '../../../../../src/services/contracts/chat.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'

export type MutableCancellation = Cancellation & {
  cancel(): void
}

export const createChatCancellation = (): MutableCancellation => {
  const listeners: (() => void)[] = []
  let cancelled = false
  return {
    get cancelled(): boolean {
      return cancelled
    },
    onCancel(listener: () => void): () => void {
      if (cancelled) {
        listener()
        return () => undefined
      }
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) {
          listeners.splice(index, 1)
        }
      }
    },
    cancel(): void {
      if (cancelled) {
        return
      }
      cancelled = true
      const pending = listeners.splice(0, listeners.length)
      for (const listener of pending) {
        listener()
      }
    },
  }
}

export const createChatRoundRegistry = (): ChatRoundRegistry => {
  const active = new Map<string, Cancellation>()
  return {
    begin(sessionId: string, cancel: Cancellation): boolean {
      if (active.has(sessionId)) {
        return false
      }
      active.set(sessionId, cancel)
      return true
    },
    end(sessionId: string): void {
      active.delete(sessionId)
    },
    abort(sessionId: string): boolean {
      const current = active.get(sessionId)
      if (current === undefined) {
        return false
      }
      active.delete(sessionId)
      if (typeof (current as { cancel?: unknown }).cancel === 'function') {
        ;(current as MutableCancellation).cancel()
      }
      return true
    },
  }
}

const buildMessagesPayload = (request: ChatRoundRequest): readonly { role: 'user' | 'assistant'; content: string }[] => {
  const messages: { role: 'user' | 'assistant'; content: string }[] = []
  for (const msg of request.context.history) {
    if (msg.role === 'user') {
      messages.push({ role: 'user', content: msg.content })
    } else if (msg.role === 'assistant') {
      messages.push({ role: 'assistant', content: getReplyText(msg) })
    }
  }
  messages.push({ role: 'user', content: request.context.question.content })
  if (request.context.prefix !== undefined) {
    messages.push({ role: 'assistant', content: getReplyText(request.context.prefix) })
  }
  return messages
}

export type MobileChatTransportInput = {
  readonly network: NetworkPort
  readonly baseUrl: string
  readonly readApiKey?: () => Promise<string | null> | string | null
  readonly resolveEndpoint?: () => Promise<{
    readonly baseUrl: string
    readonly protocol?: 'openai' | 'anthropic'
    readonly auth?: 'bearer' | 'x-api-key'
    readonly apiKey?: string | null
  }>
}

const isAnthropicEvent = (value: unknown): value is MessageStreamEvent =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { type?: unknown }).type === 'string' &&
  [
    'message_start',
    'content_block_start',
    'content_block_delta',
    'content_block_stop',
    'message_delta',
    'message_stop',
    'ping',
  ].includes((value as { type: string }).type)

export const createMobileChatTransport = (input: MobileChatTransportInput): ChatTransport => ({
  stream: (request: ChatRoundRequest, cancel: Cancellation): AsyncIterable<ChatStreamEvent> => ({
    async *[Symbol.asyncIterator](): AsyncGenerator<ChatStreamEvent> {
      const controller = new AbortController()
      const unsubscribe = cancel.onCancel(() => controller.abort())
      try {
        if (cancel.cancelled) {
          return
        }
        const endpoint = input.resolveEndpoint ? await input.resolveEndpoint() : null
        const base = (endpoint?.baseUrl ?? input.baseUrl).trim().replace(/\/+$/, '')
        const protocol = endpoint?.protocol ?? 'openai'
        const auth = endpoint?.auth ?? (protocol === 'anthropic' ? 'x-api-key' : 'bearer')
        const rawKey = endpoint?.apiKey !== undefined ? endpoint.apiKey : await input.readApiKey?.()
        const key = typeof rawKey === 'string' ? rawKey.trim() : ''

        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
        }
        if (key !== '') {
          if (auth === 'x-api-key') {
            headers['x-api-key'] = key
          } else {
            headers.Authorization = `Bearer ${key}`
          }
        }

        const path =
          protocol === 'anthropic'
            ? base.endsWith('/v1')
              ? '/messages'
              : '/v1/messages'
            : base.endsWith('/v1')
              ? '/chat/completions'
              : '/v1/chat/completions'

        const body = JSON.stringify({
          model: request.switches.model,
          messages: buildMessagesPayload(request),
          stream: true,
        })

        const response = await input.network.fetchStream(
          {
            url: `${base}${path}`,
            method: 'POST',
            headers,
            body,
          },
          { signal: controller.signal },
        )

        const rawEvents: { event: string; data: string }[] = []
        for await (const sse of readServerSentEvents(response.body, controller.signal)) {
          if (cancel.cancelled) {
            return
          }
          let parsed: unknown = null
          if (sse.data !== '[DONE]') {
            try {
              parsed = JSON.parse(sse.data)
            } catch {
              parsed = null
            }
          }
          if (isAnthropicEvent(parsed)) {
            yield parsed
          } else {
            rawEvents.push(sse)
          }
        }

        if (rawEvents.length > 0 && !cancel.cancelled) {
          for await (const event of translateOpenAIStream(rawEvents)) {
            if (cancel.cancelled) {
              return
            }
            yield event
          }
        }
      } finally {
        unsubscribe()
      }
    },
  }),
})

export type MobileChatDepsInput = MobileChatTransportInput & {
  readonly store: ChatSessionStore
  readonly clock: Clock
  readonly ids: Ids
  readonly settings?: SettingsPort
  readonly model?: ModelPort
  readonly registry?: ChatRoundRegistry
  readonly newCancellation?: () => Cancellation
  readonly canContinue?: (reply: AssistantMessage) => boolean
}

export const createMobileChatDeps = (input: MobileChatDepsInput): ChatPorts => {
  const plan: PlanPorts = {
    clock: input.clock,
    ids: input.ids,
    settings: input.settings ?? { read: () => ({ thinking: false, search: false }) },
    model: input.model ?? { current: () => 'deepseek-v4.1-flash' },
  }
  return {
    store: input.store,
    registry: input.registry ?? createChatRoundRegistry(),
    transport: createMobileChatTransport(input),
    newCancellation: input.newCancellation ?? (() => createChatCancellation()),
    plan,
    canContinue: input.canContinue ?? canContinueReply,
  }
}
