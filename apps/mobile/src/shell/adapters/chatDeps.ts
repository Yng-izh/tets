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
import { reasoningFields, translateOpenAIStream } from '../../../../../src/services/api/openaiAdapter.js'
import { getSpec, thinkingAvailable, type ProviderKind } from '../../../../../src/services/api/providers.js'
import { readServerSentEvents } from '../../../../../src/services/api/sse.js'
import { serverTools } from '../../../../../src/services/chat/pure/requestBody.js'
import type { Clock, Ids, ModelPort, PlanPorts, SettingsPort } from '../../../../../src/services/chat/pure/chatPlans.js'
import { canContinueReply, getReplyText } from '../../../../../src/services/chat/pure/reply.js'
import type { MessageStreamEvent } from '../../../../../src/services/contracts/api.js'
import type { AssistantMessage } from '../../../../../src/services/contracts/chat.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'
import { composeUserTextWithAttachments, type AttachmentTextReader } from './chatAttachmentContext.js'
import { chatRequestPreferences, effectiveThinking } from './chatRequestPreferences.js'
import { chatStreamBus, type ChatStreamBus } from './chatStreamBus.js'

/** 没有任何模型选择时的默认模型（与旧实现写死的值一致，只在「什么都没选」时才用） */
export const DEFAULT_CHAT_MODEL = 'deepseek-v4.1-flash'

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

/**
 * 比 `ChatRoundRegistry` 多一个 `abortAll`：新会话的**第一轮**，界面这一侧还不知道会话 id
 * （id 是 `planSend` 在用例里才生成的），停止键只能「中止当前在飞的所有轮」。
 * 聊天工作台同一时刻只有一轮在飞，所以这等价于「停掉这一轮」。
 */
export type MobileChatRoundRegistry = ChatRoundRegistry & { abortAll(): number }

export const createChatRoundRegistry = (): MobileChatRoundRegistry => {
  const active = new Map<string, Cancellation>()
  const abortOne = (sessionId: string): boolean => {
    const current = active.get(sessionId)
    if (current === undefined) {
      return false
    }
    active.delete(sessionId)
    if (typeof (current as { cancel?: unknown }).cancel === 'function') {
      ;(current as MutableCancellation).cancel()
    }
    return true
  }
  return {
    abortAll(): number {
      let count = 0
      for (const sessionId of [...active.keys()]) {
        if (abortOne(sessionId)) {
          count += 1
        }
      }
      return count
    },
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
    abort: abortOne,
  }
}

/**
 * 请求体里的 messages。提问落盘只存用户文字，附件正文在这里按 `files[].id` 取回再拼进去
 *（历史里的提问、本轮提问、重新生成复用的原提问走同一条路径，所以每一轮模型都看得到附件）。
 * 取不到正文只发文字并 warn；旧数据（content 已拼好）原样发送，不重复注入。
 */
const buildMessagesPayload = async (
  request: ChatRoundRequest,
  attachments: AttachmentTextReader | undefined,
  log: (event: string, detail: Record<string, unknown>) => void
): Promise<readonly { role: 'user' | 'assistant'; content: string }[]> => {
  const messages: { role: 'user' | 'assistant'; content: string }[] = []
  const userText = (msg: { content: string; files?: readonly { id: string; name: string }[] | null }) =>
    composeUserTextWithAttachments({
      content: msg.content,
      files: msg.files,
      reader: attachments,
      onMissing: (detail) => log('attachment-text-missing', detail),
    })
  for (const msg of request.context.history) {
    if (msg.role === 'user') {
      messages.push({ role: 'user', content: await userText(msg) })
    } else if (msg.role === 'assistant') {
      messages.push({ role: 'assistant', content: getReplyText(msg) })
    }
  }
  messages.push({ role: 'user', content: await userText(request.context.question) })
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
    /** 模型选择里的模型名（`models.selection.model`）：给了就覆盖 `request.switches.model` */
    readonly model?: string | null
    /** 渠道种类：决定思考字段怎么翻译（`reasoningFields`）；缺省 = 按协议猜（anthropic→deepseek，openai→ours） */
    readonly providerKind?: ProviderKind
  }>
  /** 当前会话的自定义提示词（同步读；空串 = 没有）。作为 system 消息进请求体。 */
  readonly readCustomPrompt?: () => string
  /** 把「没有 Key」之类的预检提示翻成界面语言；缺省用中文兜底文案 */
  readonly translate?: (key: string) => string
  /** 正文增量的旁路广播（聊天页订阅它做流式显示）；缺省用全局总线 */
  readonly streamBus?: ChatStreamBus
  /** 附件库的读口：按 `files[].id` 取回解析正文拼进请求；缺省 = 不注入（只发文字） */
  readonly attachments?: AttachmentTextReader
  /** 诊断日志（取不到附件正文等）；缺省 `console.warn` */
  readonly log?: (event: string, detail: Record<string, unknown>) => void
}

/** 没有可用 Key 时的预检失败：形状是回复错误（`kind` + `message`），`toReplyError` 会原样落盘。 */
const NO_KEY_FALLBACK = '请先在 设置→账户 登录，或在 模型 页配置 Key 后再发送'
const noApiKeyError = (translate: ((key: string) => string) | undefined): Error & { kind: 'http' } => {
  const translated = translate?.('chatNoApiKeyHint')
  const message = translated !== undefined && translated !== '' && translated !== 'chatNoApiKeyHint' ? translated : NO_KEY_FALLBACK
  return Object.assign(new Error(message), { kind: 'http' as const })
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

/** `ChatTransport` + 正文增量订阅口（聊天页用结构检测接上流式；不改 `ChatTransport` 契约本身）。 */
export type MobileChatTransport = ChatTransport & {
  subscribeDeltas(listener: (text: string) => void): () => void
}

export const createMobileChatTransport = (input: MobileChatTransportInput): MobileChatTransport => ({
  subscribeDeltas: (listener) => (input.streamBus ?? chatStreamBus).subscribe(listener),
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
        // 预检：没有 Key 就别发请求（否则用户只会看到一行裸的 `HTTP 401`）
        if (key === '') {
          throw noApiKeyError(input.translate)
        }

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

        const model = (endpoint?.model ?? '').trim() !== '' ? (endpoint?.model as string) : request.switches.model
        const customPrompt = (input.readCustomPrompt?.() ?? '').trim()
        const spec = getSpec(endpoint?.providerKind ?? (protocol === 'anthropic' ? 'deepseek' : 'ours'))
        const thinking = request.switches.thinking === true && thinkingAvailable(spec)
        const messages = await buildMessagesPayload(
          request,
          input.attachments,
          input.log ?? ((event, detail) => console.warn(`[chat] ${event}`, detail))
        )
        const payload =
          protocol === 'anthropic'
            ? {
                model,
                // Anthropic 协议必填；开思考时要大于预算
                max_tokens: Math.max(8192, (spec.thinkingBudget ?? 0) + 4096),
                ...(customPrompt === '' ? {} : { system: customPrompt }),
                messages,
                stream: true,
                ...(thinking
                  ? {
                      thinking: {
                        type: 'enabled' as const,
                        ...(spec.thinkingBudget ? { budget_tokens: spec.thinkingBudget } : {}),
                      },
                    }
                  : {}),
                ...(request.switches.search === true && spec.caps.search ? { tools: serverTools(true) } : {}),
              }
            : {
                model,
                messages: customPrompt === '' ? messages : [{ role: 'system' as const, content: customPrompt }, ...messages],
                stream: true,
                ...reasoningFields(spec, thinking),
              }
        const body = JSON.stringify(payload)

        const response = await input.network.fetchStream(
          {
            url: `${base}${path}`,
            method: 'POST',
            headers,
            body,
          },
          { signal: controller.signal },
        )

        const bus = input.streamBus ?? chatStreamBus
        const parseData = (data: string): unknown => {
          if (data === '[DONE]') {
            return null
          }
          try {
            return JSON.parse(data)
          } catch {
            return null
          }
        }
        // 增量读取：不再把 OpenAI 事件攒到流结束才翻译。先看第一条事件判定是 Anthropic 形还是 OpenAI 形
        // （同一条流不会混用），然后边读边翻、边 yield，界面才能一段一段看到回答。
        const source = readServerSentEvents(response.body, controller.signal)[Symbol.asyncIterator]()
        const first = await source.next()
        if (first.done === true || cancel.cancelled) {
          return
        }
        const firstEvent = first.value
        const anthropicShaped = isAnthropicEvent(parseData(firstEvent.data))
        const replay = (async function* () {
          yield firstEvent
          for (;;) {
            if (cancel.cancelled) {
              return
            }
            const next = await source.next()
            if (next.done === true) {
              return
            }
            yield next.value
          }
        })()

        const emitIfText = (event: MessageStreamEvent): void => {
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            bus.emit(event.delta.text)
          }
        }
        if (anthropicShaped) {
          for await (const sse of replay) {
            const parsed = parseData(sse.data)
            if (isAnthropicEvent(parsed)) {
              emitIfText(parsed)
              yield parsed
            }
          }
        } else {
          for await (const event of translateOpenAIStream(replay)) {
            if (cancel.cancelled) {
              return
            }
            emitIfText(event)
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
    // 默认读运行期偏好持有者：深度思考 / 智能搜索 / 专家模式随本轮提交进请求（`createReply` 同步读）
    settings: input.settings ?? {
      read: () => {
        const prefs = chatRequestPreferences.get()
        return { thinking: effectiveThinking(prefs), search: prefs.search }
      },
    },
    // 模型：跟随 `models.selection`（持有者里的同步缓存）；什么都没选才回落默认
    model: input.model ?? { current: () => chatRequestPreferences.get().model ?? DEFAULT_CHAT_MODEL },
  }
  return {
    store: input.store,
    registry: input.registry ?? createChatRoundRegistry(),
    transport: createMobileChatTransport({
      ...input,
      readCustomPrompt: input.readCustomPrompt ?? (() => chatRequestPreferences.get().customPrompt),
    }),
    newCancellation: input.newCancellation ?? (() => createChatCancellation()),
    plan,
    canContinue: input.canContinue ?? canContinueReply,
  }
}
