/**
 * 原生（React Native / Expo）网络 + SSE 端口：**真流式**，失败关闭。
 *
 * 为什么单独一个文件：Web 的 `services/net/web.ts` 把全局 `fetch` 包一层就完事，因为浏览器的
 * `response.body` 一定是标准 `ReadableStream`。RN 的 `fetch` 虽然同名，但它的响应体只保证
 * 「有 `getReader()`」——没 body、body 是空壳、读到一半连接被掐、字节不是合法 UTF-8，这四种现场
 * 在移动网络上都是常态。把它们都当成「流读完了」是这一类端口最容易犯的假成功：
 * 界面显示「回答完成」，实际上一帧都没收到。
 *
 * 三条硬约束（本文件的全部意义）：
 *
 * 1. **真流式**：`response.body.getReader()` 逐块读，`TextDecoder`（`stream: true`）增量解码，
 *    UTF-16 半个字符 / CRLF 被切在两块之间都由解码器与帧解析器负责；**不**先 `text()` 再切行
 *    （那等于把整个回答读进内存）。
 * 2. **失败关闭**：非 2xx / 无 body / 非法 UTF-8 / 中途断流 / 未见到约定的收尾帧，一律抛
 *    {@link NetworkError}（沿用 `services/net/port.ts` 的 kind 词汇，不新增对外错误面）。
 * 3. **依赖注入**：`fetch` 与原生模块都从构造参数进来（`openDatabase` 的同一套做法），
 *    单测注入替身就能跑，不需要真机。
 *
 * 本文件**不 import 任何 expo 包**：RN 的 `fetch` 是全局，注入即够。
 *
 * 分工（别把这两层混在一起）：
 *   - 本端口只管「发请求 / 收字节 / 切 SSE 帧 / 把失败归一」。**空闲超时、重试、是否已收到首字**
 *     属于 SSE 语义，由 `services/api/` 的上层判定（`readServerSentEvents` 已有那套逻辑）。
 *   - SSE 帧解析本身不在这里重写：用 `services/api/sse.ts` 的 `ServerSentEventDecoder`
 *     （WHATWG 规范实现 + 单行上限 + 分片累积），少一份实现就少一份跑偏。
 *
 * 真机 / 模拟器验证：**NOT_RUN**（见 W11-03-REPORT.md）。下面的行为全部只在注入替身上验证过。
 */
import { ServerSentEventDecoder } from '../../../services/api/sse.js'
import type { ServerSentEvent } from '../../../services/api/sse.js'
import { beginCall, settleJson, settleStream } from '../../../services/net/call.js'
import type { RawResponse } from '../../../services/net/call.js'
import { BODY_PREVIEW_LIMIT, NetworkError } from '../../../services/net/port.js'
import type {
  NetworkCallOptions,
  NetworkJsonResponse,
  NetworkPort,
  NetworkRequest,
} from '../../../services/net/port.js'

/**
 * RN 响应体的读取器形状。
 *
 * 只写这里真正用到的两个成员（`read` / `cancel`）：真 `ReadableStreamDefaultReader` 结构上满足它，
 * 单测的替身也只要这两个方法。`done` 与 `value` 都当成可能缺省，因为不同 polyfill 在流尾的
 * 返回值不一致（`{done: true}` 与 `{done: true, value: undefined}` 都见过）。
 */
export type NativeStreamReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>
  /** 断开底层连接；返回值同步或异步都接受 */
  cancel(reason?: unknown): Promise<void> | void
}

export type NativeResponseBody = {
  getReader(): NativeStreamReader
}

/** 响应头：标准 `Headers`（有 forEach）或已经摊平的字典，两种都收 */
export type NativeResponseHeaders =
  | { forEach(callback: (value: string, key: string) => void): void }
  | Record<string, string>

export type NativeFetchResponse = {
  status: number
  headers?: NativeResponseHeaders
  /** `null` = 上游给了响应头却没有正文（网关空壳 / 非 SSE 的 HTML 首页），必须当失败处理 */
  body: NativeResponseBody | null
}

export type NativeFetchInit = {
  method?: string
  headers?: Record<string, string>
  body?: unknown
  signal?: AbortSignal
}

/** 注入点：RN 的 `fetch`。签名比 DOM 的窄，只保留端口用得到的字段 */
export type NativeFetch = (url: string, init: NativeFetchInit) => Promise<NativeFetchResponse>

export type NativeNetSseOptions = {
  /** 缺省用全局 fetch（RN / Hermes 提供）。单测注入替身 */
  fetch?: NativeFetch
}

export type NativeSseOptions = NetworkCallOptions & {
  /** 每解析出完整一帧就回调一次，顺序与线上一致 */
  onEvent: (event: ServerSentEvent) => void
  /**
   * 约定必须出现的收尾帧事件名（对话链路是 `message_stop`，`[DONE]` 由上层按需映射）。
   * 给了它而流结束时没见到 → `protocol`：半截流不许被当成「正常结束」。
   */
  expectEndEvent?: string
}

export type NativeSseSummary = {
  status: number
  headers: Record<string, string>
  /** 解析出的帧数（0 帧 + 2xx 是否算失败由上层按 SSE 语义判） */
  events: number
  lastEventId: string
}

/** 网络端口的原生实现：除了 `NetworkPort` 两个方法，再给一个逐帧回调的 SSE 入口 */
export type NativeNetworkPort = NetworkPort & {
  openSse(request: NetworkRequest, options: NativeSseOptions): Promise<NativeSseSummary>
}

const hostFetch: NativeFetch = async (url, init) => {
  const response = await fetch(url, init as unknown as RequestInit)
  return response as unknown as NativeFetchResponse
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** 响应头归一成小写键的字典（端口合同要求小写键）；Headers 与已摊平的字典两种形状都收 */
const normalizeHeaders = (headers: NativeResponseHeaders | undefined): Record<string, string> => {
  const out: Record<string, string> = {}
  if (headers === undefined) {
    return out
  }
  // 先按「有点像 Headers」看：真 Headers 有 forEach，摊平字典走下面的 Object.entries
  const iterable = headers as { forEach?: (callback: (value: string, key: string) => void) => void }
  if (typeof iterable.forEach === 'function') {
    iterable.forEach((value, key) => {
      out[key.toLowerCase()] = value
    })
    return out
  }
  for (const [key, value] of Object.entries(headers)) {
    out[key.toLowerCase()] = value
  }
  return out
}

/**
 * 拿 `ReadableStream` 构造器：端口合同（`NetworkStreamResponse.body`）要求它，RN 也提供。
 * 拿不到就**抛**，不返回一个假的空流 —— 空流会让上层把「宿主没有流式能力」误判成「上游没数据」。
 */
const requireReadableStream = (): typeof ReadableStream => {
  const ctor = (globalThis as { ReadableStream?: typeof ReadableStream }).ReadableStream
  if (typeof ctor !== 'function') {
    throw new NetworkError('protocol', 'ReadableStream is not available in this runtime')
  }
  return ctor
}

/** RN 的读取器 → 端口合同要的字节流；读取失败沿流错误传下去（`settleStream` 会归一成 NetworkError） */
const toByteStream = (body: NativeResponseBody): ReadableStream<Uint8Array> => {
  const Stream = requireReadableStream()
  const reader = body.getReader()
  return new Stream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read()
      if (done) {
        controller.close()
        return
      }
      controller.enqueue(value === undefined ? new Uint8Array(0) : value)
    },
    async cancel(reason) {
      await reader.cancel(reason)
    },
  })
}

/** 读正文前 `limit` 字节后断开；读不到就返回已读到的部分（错误页预览是尽力而为，不掩盖主错误） */
const readPreview = async (body: NativeResponseBody, limit: number): Promise<string> => {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < limit) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (value !== undefined) {
        text += decoder.decode(value, { stream: true })
      }
    }
  } catch (error) {
    // 预览读不到不影响主错误（非 2xx 的正文本来就可能是坏的）
    void error
  }
  await Promise.resolve(reader.cancel()).catch(() => undefined)
  return text.slice(0, limit)
}

export const createNativeNetworkPort = (
  options: NativeNetSseOptions = {}
): NativeNetworkPort => {
  const doFetch: NativeFetch = options.fetch ?? hostFetch

  const send = async (request: NetworkRequest, callOptions?: NetworkCallOptions) => {
    const guard = beginCall(request, callOptions?.signal)
    try {
      const response = await doFetch(request.url, {
        method: request.method ?? 'GET',
        headers: request.headers,
        body: request.body as unknown,
        signal: guard.signal,
      })
      return { guard, response }
    } catch (error) {
      guard.release()
      throw guard.classify(error)
    }
  }

  const toRaw = (response: NativeFetchResponse): RawResponse => ({
    status: response.status,
    headers: normalizeHeaders(response.headers),
    body: response.body === null ? null : toByteStream(response.body),
  })

  return {
    async fetchStream(request, callOptions) {
      const { guard, response } = await send(request, callOptions)
      return settleStream(guard, toRaw(response))
    },

    async fetchJson<T = unknown>(
      request: NetworkRequest,
      callOptions?: NetworkCallOptions
    ): Promise<NetworkJsonResponse<T>> {
      const { guard, response } = await send(request, callOptions)
      return settleJson<T>(guard, toRaw(response))
    },

    async openSse(request, sseOptions) {
      if (sseOptions.signal?.aborted === true) {
        throw new NetworkError('aborted', 'request aborted before start', {
          original: sseOptions.signal.reason,
        })
      }
      const { guard, response } = await send(request, sseOptions)
      // 建连预算只覆盖「拿到响应头」：长回答的正文不受它限制（端口合同 §NetworkRequest.timeoutMs）
      guard.clearBudget()
      const status = response.status
      const headers = normalizeHeaders(response.headers)
      const aborted = (): boolean => sseOptions.signal?.aborted === true
      const abortedError = (original?: unknown): NetworkError =>
        new NetworkError('aborted', 'stream aborted by caller', { original })
      try {
        if (status < 200 || status > 299) {
          const bodyText =
            response.body === null ? '' : await readPreview(response.body, BODY_PREVIEW_LIMIT)
          throw new NetworkError('http-status', `HTTP ${status}`, { status, headers, bodyText })
        }
        const body = response.body
        if (body === null) {
          throw new NetworkError('protocol', 'response has no body (expected text/event-stream)', {
            status,
            headers,
          })
        }
        const reader = body.getReader()
        // 拿到读取器时信号可能已经中止（abort 发生在等响应头的那一段）：先断连再抛，
        // 否则 addEventListener 不会为「已经中止的 signal」补发事件，挂起的 read() 永远不结算
        if (aborted()) {
          await Promise.resolve(reader.cancel(sseOptions.signal?.reason)).catch(() => undefined)
          throw abortedError(sseOptions.signal?.reason)
        }
        // fatal：非法 UTF-8 直接抛。默认的宽松模式会把坏字节换成 U+FFFD，等于把乱码当正文收下
        const textDecoder = new TextDecoder('utf-8', { fatal: true })
        const framer = new ServerSentEventDecoder()
        let events = 0
        let lastEventId = ''
        let sawEndEvent = false
        // 调用方取消时主动断开底层：否则挂起中的 `read()` 永远不结算，取消就成了「等它自己结束」
        const onAbort = (): void => {
          Promise.resolve(reader.cancel(sseOptions.signal?.reason)).catch(() => undefined)
        }
        sseOptions.signal?.addEventListener('abort', onAbort, { once: true })
        const emit = (batch: ServerSentEvent[]): void => {
          for (const event of batch) {
            if (aborted()) {
              throw abortedError(sseOptions.signal?.reason)
            }
            events += 1
            lastEventId = event.lastEventId
            if (sseOptions.expectEndEvent !== undefined && event.event === sseOptions.expectEndEvent) {
              sawEndEvent = true
            }
            sseOptions.onEvent(event)
          }
        }
        const frame = (text: string): ServerSentEvent[] => {
          try {
            return framer.push(text)
          } catch (error) {
            // 单行超限（StreamProtocolError）等帧级失败：转成端口的 protocol，原文放进 cause
            throw new NetworkError('protocol', `SSE framing failed: ${messageOf(error)}`, {
              status,
              headers,
              original: error,
            })
          }
        }
        try {
          for (;;) {
            let chunk: { done: boolean; value?: Uint8Array | undefined }
            try {
              chunk = await reader.read()
            } catch (error) {
              // 中途断流：读取失败一律 network（调用方取消则是 aborted）
              if (aborted()) {
                throw abortedError(error)
              }
              throw guard.classify(error)
            }
            if (aborted()) {
              throw abortedError(sseOptions.signal?.reason)
            }
            if (chunk.done) {
              let tail: string
              try {
                tail = textDecoder.decode()
              } catch (error) {
                throw new NetworkError(
                  'protocol',
                  'response body ended mid-character (invalid UTF-8)',
                  { status, headers, original: error }
                )
              }
              emit(frame(tail))
              framer.end()
              if (sseOptions.expectEndEvent !== undefined && !sawEndEvent) {
                throw new NetworkError(
                  'protocol',
                  `stream ended before "${sseOptions.expectEndEvent}" (${events} events)`,
                  { status, headers }
                )
              }
              return { status, headers, events, lastEventId }
            }
            if (chunk.value === undefined) {
              continue
            }
            let text: string
            try {
              text = textDecoder.decode(chunk.value, { stream: true })
            } catch (error) {
              throw new NetworkError('protocol', 'response body is not valid UTF-8', {
                status,
                headers,
                original: error,
              })
            }
            emit(frame(text))
          }
        } finally {
          sseOptions.signal?.removeEventListener('abort', onAbort)
          if (aborted()) {
            await Promise.resolve(reader.cancel(sseOptions.signal?.reason)).catch(() => undefined)
          }
        }
      } finally {
        guard.release()
      }
    },
  }
}
