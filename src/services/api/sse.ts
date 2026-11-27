/**
 * SSE（text/event-stream）解析，按 WHATWG 规范实现：
 * https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation
 *
 * 字节流 → UTF-8 解码 → 按 CRLF / LF / CR 切行 → 字段累积 → 空行派发事件。
 * 注释行（如服务端保活的 `: keep-alive`）直接忽略；`retry` 只对 EventSource 重连有意义，这里不处理。
 *
 * 三条失败面（W4-D 修的已特征化缺陷）：
 * - 中止：进入循环前、每次 `await` 之后、每产出一个事件之前都看 `signal.aborted`（C1/C2）；
 * - 单行长度：未完成行累计超过 `MAX_LINE_LENGTH` → 结构化协议错误、失败关闭，不静默截断（C3）；
 * - 复杂度：未完成行按**分片数组**累积，只在遇到换行时 join 一次（小分片喂长行曾是二次方）。
 */

import { LIMITS } from '../limits.js'

export type ServerSentEvent = {
  /** `event` 字段，缺省为 `message` */
  event: string
  /** 多行 `data` 以 `\n` 连接 */
  data: string
  /** 最近一次 `id` 字段 */
  lastEventId: string
}

/**
 * 单行上限（UTF-16 码元）。超限按协议错误失败关闭 —— 恶意 / 损坏的超长单行不许吃满内存。
 *
 * 口径：只约束**尚未遇到换行的当前行**；正常 SSE 行（含流式 JSON 的单个 `data:` 行）远小于它。
 * 数值的单一来源是 `src/services/limits.ts` 的 `LIMITS.streamMaxLineLength`（#275 的纪律：
 * 阈值只在那一处写数字）；这里只做转出，保持本模块对外的 `MAX_LINE_LENGTH` 不变。
 */
export const MAX_LINE_LENGTH = LIMITS.streamMaxLineLength

export type StreamProtocolErrorKind = 'line-too-long'

/**
 * 流内容本身不合规、无法安全继续：一律**失败关闭**（抛出，而不是截断或跳过）。
 * 上层拿到它就当协议错误处理，已产出的事件仍由调用方保留。
 */
export class StreamProtocolError extends Error {
  readonly kind: StreamProtocolErrorKind
  /** 触发失败关闭的阈值（`line-too-long` 时为允许的最大行长，单位 UTF-16 码元） */
  readonly limit: number

  constructor(kind: StreamProtocolErrorKind, limit: number) {
    super(`SSE protocol error: ${kind} (limit ${limit})`)
    this.name = 'StreamProtocolError'
    this.kind = kind
    this.limit = limit
  }
}

const LF = 0x0a
const CR = 0x0d

export class ServerSentEventDecoder {
  /** 当前未完成行的分片；**只在遇到换行时 join 一次**，避免小分片拼长行的反复字符串拼接 */
  private pending: string[] = []
  /** 当前未完成行的累计长度（UTF-16 码元），用于单行上限判定 */
  private pendingLength = 0
  /** 上一段以 CR 结尾：那是完整的行尾，紧跟的 LF 属于同一个 CRLF（CRLF 被切在 CR|LF 之间的情形） */
  private afterCr = false
  private data = ''
  private hasData = false
  private eventType = ''
  private lastEventId = ''

  /** 输入一段已解码的文本，返回其中完整的事件 */
  push(text: string): ServerSentEvent[] {
    const events: ServerSentEvent[] = []
    const length = text.length
    let start = 0
    if (this.afterCr && length > 0) {
      this.afterCr = false
      if (text.charCodeAt(0) === LF) {
        start = 1
      }
    }
    let index = start
    while (index < length) {
      const code = text.charCodeAt(index)
      if (code !== LF && code !== CR) {
        index += 1
        continue
      }
      this.append(text, start, index)
      index += 1
      if (code === CR) {
        if (index === length) {
          // CR 落在分片末尾：可能是 CRLF 的前半，留给下一片判断（这一行本身已经结束）
          this.afterCr = true
        } else if (text.charCodeAt(index) === LF) {
          index += 1
        }
      }
      start = index
      this.completeLine(events)
    }
    this.append(text, start, length)
    return events
  }

  /** 流结束：结尾的 CR 已在 push 里结算，其余未以空行结尾的事件按规范丢弃 */
  end(): ServerSentEvent[] {
    this.pending = []
    this.pendingLength = 0
    this.afterCr = false
    this.data = ''
    this.hasData = false
    this.eventType = ''
    return []
  }

  /** 追加当前行的下一片；超限直接抛（不截断、也不把超长内容留在缓冲里） */
  private append(text: string, from: number, to: number): void {
    if (to <= from) {
      return
    }
    const next = this.pendingLength + (to - from)
    if (next > MAX_LINE_LENGTH) {
      throw new StreamProtocolError('line-too-long', MAX_LINE_LENGTH)
    }
    this.pending.push(text.slice(from, to))
    this.pendingLength = next
  }

  /** 取走当前行（唯一一次 join）并重置缓冲 */
  private takeLine(): string {
    const line = this.pending.length === 0 ? '' : this.pending.join('')
    this.pending = []
    this.pendingLength = 0
    return line
  }

  private completeLine(events: ServerSentEvent[]): void {
    const event = this.processLine(this.takeLine())
    if (event) {
      events.push(event)
    }
  }

  private processLine(line: string): ServerSentEvent | null {
    if (line === '') {
      return this.dispatch()
    }
    if (line.startsWith(':')) {
      return null
    }
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) {
      value = value.slice(1)
    }
    switch (field) {
      case 'data':
        this.data = this.hasData ? `${this.data}\n${value}` : value
        this.hasData = true
        break
      case 'event':
        this.eventType = value
        break
      case 'id':
        if (!value.includes('\0')) {
          this.lastEventId = value
        }
        break
      default:
        break
    }
    return null
  }

  private dispatch(): ServerSentEvent | null {
    const event: ServerSentEvent | null = this.hasData
      ? { event: this.eventType || 'message', data: this.data, lastEventId: this.lastEventId }
      : null
    this.data = ''
    this.hasData = false
    this.eventType = ''
    return event
  }
}

/**
 * 「一个字节都没来」已经超过约定时长（#150）。
 * 单独一类错误：它既不是连接断了（interrupted），也不是请求没发出去（timeout），
 * 上层要能自己判断（保留已收内容、允许重试）。
 */
export class StreamIdleTimeoutError extends Error {
  /** 判定为空闲超时用的阈值（毫秒） */
  readonly idleMs: number

  constructor(idleMs: number) {
    super(`no data received for ${idleMs}ms`)
    this.name = 'StreamIdleTimeoutError'
    this.idleMs = idleMs
  }
}

/**
 * 逐个产出字节流中的 SSE 事件；流读完即结束。
 * 中止或调用方提前退出时取消读取以释放连接，不依赖底层网络把中止传到响应体。
 *
 * 中止的判定点固定三处（缺一处就是「已取消还在读 / 已取消还在产出」）：
 * 进入循环前、每次 `await` 之后、每产出一个事件之前。中止时**静默结束**（不抛错）——
 * 上层靠 `signal.aborted` 判断「是用户取消」还是「流异常结束」。
 *
 * `idleTimeoutMs` 是「空闲」口径，不是总时长：每收到一段新数据就重新计时，
 * 所以长回答慢一点也不会被掐；只有上游不断也不动（#150 的 S3）才会到点。
 * 不传 / 非正数表示不启用（autoTitle 等短请求不需要）。
 */
export async function* readServerSentEvents(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  idleTimeoutMs = 0
): AsyncGenerator<ServerSentEvent> {
  const reader = stream.getReader()
  // 取消原因在 abort 发生的**那一刻**读取：调用时就已中止的 signal 也有自己的 reason
  const onAbort = () => {
    reader.cancel(signal?.reason).catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  const aborted = (): boolean => signal?.aborted === true
  // TextDecoder 默认会去掉开头的 BOM；stream: true 保证多字节字符跨分片时不被截断
  const textDecoder = new TextDecoder()
  const decoder = new ServerSentEventDecoder()
  const idleBudget =
    Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? Math.round(idleTimeoutMs) : 0
  /**
   * 读下一段数据，同时给这次等待套一个空闲预算。
   * 到点先取消读取（真正断开连接，不留悬挂 socket），再抛空闲超时。
   */
  const readWithinIdleBudget = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (!idleBudget) {
      return reader.read()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const idle = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // 先判定超时，再断开连接：反过来会让 cancel 先把挂起的 read 结算成 done，
        // 上层会把它当成「流正常结束」而不是空闲超时。
        reject(new StreamIdleTimeoutError(idleBudget))
        reader.cancel().catch(() => {})
      }, idleBudget)
    })
    try {
      return await Promise.race([reader.read(), idle])
    } finally {
      clearTimeout(timer)
    }
  }
  let finished = false
  try {
    // 调用时就已中止：一个字节都不读，先断开连接再静默结束
    if (aborted()) {
      await reader.cancel(signal?.reason).catch(() => {})
      return
    }
    for (;;) {
      const { done, value } = await readWithinIdleBudget()
      // 每次 await 之后都重新确认：中止之后不再解析、不再产出
      if (aborted()) {
        return
      }
      if (done) {
        finished = true
        for (const event of decoder.push(textDecoder.decode())) {
          if (aborted()) {
            return
          }
          yield event
        }
        for (const event of decoder.end()) {
          if (aborted()) {
            return
          }
          yield event
        }
        return
      }
      // 一片可以解出多个事件：逐个产出前都再看一眼，abort 之后一条都不多给（C2）
      for (const event of decoder.push(textDecoder.decode(value, { stream: true }))) {
        if (aborted()) {
          return
        }
        yield event
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (!finished) {
      reader.cancel().catch(() => {})
    }
    reader.releaseLock()
  }
}
