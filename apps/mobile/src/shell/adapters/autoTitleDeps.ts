/**
 * 会话自动标题：移动端接线。
 *
 * 旧版规则（见 `src/services/chat/autoTitle.ts` 文件头）：DeepSeek 官方模式由服务端生成
 * （请求带 `title:{enabled:true}`，响应 `message_delta.delta.title` 回标题）；Anthropic / OpenAI
 * 兼容协议没有这个字段，于是首轮回答正常结束后本地补一次很小的标题请求，失败就回退本地截取
 * 首条消息。本文件做的是后一半，**清洗与回退直接复用旧版那三个函数**，规则不另写一套。
 *
 * 为什么不直接调 `generateSessionTitle`：它读的是旧前端全局单例（`apiConfig` / `client`），
 * 移动端没有那套全局；这里只借它的提示词与清洗规则，传输走注入的 `NetworkPort`。
 *
 * 三条纪律：
 *  1. 任何失败（没 Key、超时、非 2xx、非 JSON、finish 原因异常、清洗后为空）都回退本地截取，
 *     既不抛错也不影响对话主链路 —— 标题只是让会话可辨识，不值得为它给用户报错。
 *  2. 一次会话只生成一次，由调用方（页面）判断「还是默认标题」后才调，本函数不做幂等。
 *  3. 不读、不写会话存储：只把标题字符串交回去，写回由调用方走 `renameSession`。
 */
import {
  AUTO_TITLE_MAX_INPUT_BYTES,
  AUTO_TITLE_MAX_OUTPUT_TOKENS,
  AUTO_TITLE_TIMEOUT_MS,
  fallbackTitle,
  sanitizeTitle,
} from '../../../../../src/services/chat/autoTitle.js'
import type { NetworkPort } from '../../../../../src/services/net/port.js'

/**
 * 标题提示词。
 *
 * 不用旧版那个 `autoTitleSystemPrompt()`：它是从 i18n 词典拼出来的，而这一层要能在
 * 任何语言环境 / 任何定位下都给出稳定指令。这里把要求写死成最短的一组约束
 * （只输出标题、不要引号标点、限定字数），与旧版意图一致。
 */
const TITLE_SYSTEM_PROMPT = [
  '你是一个会话标题生成器。',
  '把用户的第一条消息概括成一个简短的会话标题。',
  '只输出标题本身：不要引号、不要句号问号、不要解释、不要换行。',
  '用与用户消息相同的语言，不超过 12 个字。',
].join('\n')

/** 模型给的东西什么时候可以直接当标题用（否则回退本地截取） */
const TITLE_MAX_ACCEPT_CHARS = 24
/** 句末/句中句读：出现就说明它写的是句子，不是标题 */
const SENTENCE_LIKE = /[。！？!?；;，,、]/

export interface MobileTitleEndpoint {
  readonly baseUrl: string
  readonly protocol?: 'openai' | 'anthropic'
  readonly auth?: 'bearer' | 'x-api-key'
  readonly apiKey?: string | null
  readonly model?: string | null
}

export interface MobileTitleDeps {
  readonly network: NetworkPort
  /** 没有选中来源时的兜底 base（与聊天 transport 同一个 `baseUrl`） */
  readonly baseUrl: string
  readonly resolveEndpoint?: () => Promise<MobileTitleEndpoint | null>
  readonly readApiKey?: () => Promise<string | null> | string | null
  /** 模型名：端点没给就用这个（页面上当前选中的模型） */
  readonly fallbackModel?: string
  readonly log?: (event: string, detail: Record<string, unknown>) => void
}

/** 按字节截断（旧版 `clampBytes` 的等价实现）：超长首条消息不能把标题请求顶爆 */
const clampToBytes = (text: string, maxBytes: number): string => {
  if (text.length <= maxBytes) {
    return text
  }
  let out = ''
  let used = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    const width = code > 0xffff ? 4 : code > 0x7f ? 3 : 1
    if (used + width > maxBytes) {
      break
    }
    out += char
    used += width
  }
  return out
}

/** 与聊天 transport 同一套路径拼法：`/v1` 结尾的 base 不再重复加 `/v1` */
const messagesPath = (base: string, protocol: 'openai' | 'anthropic'): string => {
  if (protocol === 'anthropic') {
    return base.endsWith('/v1') ? '/messages' : '/v1/messages'
  }
  return base.endsWith('/v1') ? '/chat/completions' : '/v1/chat/completions'
}

/** OpenAI 形响应取标题：`finish_reason` 非 stop 或给了 tool_calls 一律当失败 */
const readOpenAiTitle = (data: unknown): string | null => {
  const body = data as {
    choices?: { finish_reason?: string | null; message?: { content?: unknown; tool_calls?: unknown[] } }[]
  } | null
  const choice = body?.choices?.[0]
  if (choice === undefined) {
    return null
  }
  if (Array.isArray(choice.message?.tool_calls) && choice.message.tool_calls.length > 0) {
    return null
  }
  if (choice.finish_reason != null && choice.finish_reason !== 'stop') {
    return null
  }
  const content = choice.message?.content
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const item = part as { type?: string; text?: string }
        return item?.type === 'text' && typeof item.text === 'string' ? item.text : ''
      })
      .join('')
  }
  return null
}

/** Anthropic 形响应取标题：带 tool_use 或 max_tokens 截断都算失败 */
const readAnthropicTitle = (data: unknown): string | null => {
  const body = data as { content?: { type?: string; text?: string }[]; stop_reason?: string | null } | null
  const blocks = Array.isArray(body?.content) ? body.content : []
  if (blocks.some((block) => block?.type === 'tool_use')) {
    return null
  }
  if (body?.stop_reason === 'max_tokens') {
    return null
  }
  return blocks
    .map((block) => (block?.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .join('')
}

/**
 * 这个标题是不是「还没被人取过名」。
 *
 * 会话在落盘那一刻就会带上一个占位标题：要么是词典里的「新对话」，要么是首条消息的
 * 原文截断（旧版 `fallbackTitle` 那一套）。所以判断「能不能覆盖」不能只看它是不是
 * 「新对话」—— 必须把「原文截断」也算作未取名，否则自动标题永远不会生效。
 * 反过来，用户手动改过的名字基本不会是首条消息的开头，这条判定也就不会误伤。
 */
export const isUntouchedSessionTitle = (
  currentTitle: string,
  firstText: string,
  untitledLabel: string,
): boolean => {
  const current = currentTitle.trim()
  if (current === '' || current === untitledLabel.trim()) {
    return true
  }
  // 占位标题可能带省略号（`abc…` / `abc...`）：去掉尾巴再比，否则永远对不上原文开头
  const head = current.replace(/[.．。…]+$/u, '').trim()
  if (head === '') {
    return true
  }
  return firstText.trim().startsWith(head)
}

/**
 * 返回一个「文本 → 标题」的生成器。**永远给得出一个标题**：
 * 模型那头不成，就走旧版同一套本地截取；连本地截取都空（例如只发了附件），返回空串，
 * 调用方保持「新对话」不动。
 */
export const createMobileTitleGenerator = (deps: MobileTitleDeps): ((text: string) => Promise<string>) => {
  const log = deps.log ?? (() => undefined)

  return async (text: string): Promise<string> => {
    const trimmed = text.trim()
    if (trimmed === '') {
      return ''
    }
    const localFallback = fallbackTitle(trimmed)
    try {
      const endpoint = deps.resolveEndpoint === undefined ? null : await deps.resolveEndpoint()
      const base = (endpoint?.baseUrl ?? deps.baseUrl).trim().replace(/\/+$/, '')
      const rawKey = endpoint?.apiKey !== undefined && endpoint.apiKey !== null ? endpoint.apiKey : await deps.readApiKey?.()
      const key = typeof rawKey === 'string' ? rawKey.trim() : ''
      const model = (endpoint?.model ?? '').trim() !== '' ? (endpoint?.model as string) : (deps.fallbackModel ?? '')
      if (base === '' || key === '' || model === '') {
        // 没选来源 / 没 Key / 没模型：不发注定 401 的请求，直接用本地截取
        log('title.skip', { reason: base === '' ? 'no-base' : key === '' ? 'no-key' : 'no-model' })
        return localFallback
      }
      const protocol: 'openai' | 'anthropic' = endpoint?.protocol === 'anthropic' ? 'anthropic' : 'openai'
      const auth = endpoint?.auth ?? (protocol === 'anthropic' ? 'x-api-key' : 'bearer')
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      }
      if (auth === 'x-api-key') {
        headers['x-api-key'] = key
      } else {
        headers.Authorization = `Bearer ${key}`
      }
      // 用户文本包成 JSON 数组：模型看到的是数据而不是新指令（旧版同一手法，防注入）
      const user = JSON.stringify([clampToBytes(trimmed, AUTO_TITLE_MAX_INPUT_BYTES)])
      const body =
        protocol === 'anthropic'
          ? {
              model,
              max_tokens: AUTO_TITLE_MAX_OUTPUT_TOKENS,
              stream: false,
              system: TITLE_SYSTEM_PROMPT,
              messages: [{ role: 'user', content: user }],
            }
          : {
              model,
              max_tokens: AUTO_TITLE_MAX_OUTPUT_TOKENS,
              stream: false,
              messages: [
                { role: 'system', content: TITLE_SYSTEM_PROMPT },
                { role: 'user', content: user },
              ],
            }
      const response = await deps.network.fetchJson<unknown>({
        url: `${base}${messagesPath(base, protocol)}`,
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        timeoutMs: AUTO_TITLE_TIMEOUT_MS,
      })
      const raw = protocol === 'anthropic' ? readAnthropicTitle(response.data) : readOpenAiTitle(response.data)
      const cleaned = sanitizeTitle(raw)
      if (cleaned === null) {
        log('title.empty', { protocol, status: response.status })
        return localFallback
      }
      // 模型不一定听话：写成一句话（带句读）或太长，就不是标题，宁可回退本地截取
      if (cleaned.length > TITLE_MAX_ACCEPT_CHARS || SENTENCE_LIKE.test(cleaned)) {
        log('title.rejected', { reason: 'sentence-like', length: cleaned.length })
        return localFallback
      }
      return cleaned
    } catch (error) {
      // 超时 / 网络 / 非 2xx / 非 JSON 一律回退：标题失败不该冒泡到聊天主链路
      log('title.failed', { reason: error instanceof Error ? error.message : String(error) })
      return localFallback
    }
  }
}
