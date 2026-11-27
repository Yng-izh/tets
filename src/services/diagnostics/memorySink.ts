/**
 * 内存诊断 sink（P3-e）：环形缓冲 + 注入的 clock / redactor / writer，纯实现。
 *
 * - record：进缓冲前先脱敏（缓冲里从不留原文）；任何异常都吞掉，采集坏了不能拖业务；
 * - flush：把缓冲快照交给 writer；失败（reject / throw）→ ok=false，缓冲原样保留；
 *   成功才移除已交付的条目（期间被溢出挤掉的旧条目不会重复扣除）；
 * - export：每行一条 JSON；纵深防御的第二次脱敏在**结构化事件**上做（序列化之前），
 *   不对已序列化的文本再跑文本规则 —— 见下面 export() 的注释（G3）。
 */
import type {
  DiagnosticsEvent,
  DiagnosticsSinkPort,
  FlushResult,
  RedactorPort,
} from './ports.js'
import { createRingBuffer } from './ringBuffer.js'

export type MemorySinkOptions = {
  capacity: number
  clock: () => number
  redactor: RedactorPort
  /** 外部写入器（落盘 / 上传）；缺省时 flush 不做事 */
  writer?: (events: DiagnosticsEvent[]) => Promise<void>
}

export const createMemorySink = (options: MemorySinkOptions): DiagnosticsSinkPort => {
  const buffer = createRingBuffer<DiagnosticsEvent>(options.capacity)
  let inflight: Promise<FlushResult> | null = null

  const doFlush = async (): Promise<FlushResult> => {
    const batch = buffer.toArray()
    if (!options.writer || batch.length === 0) {
      return { ok: true, flushed: 0 }
    }
    const droppedBefore = buffer.droppedCount
    try {
      await options.writer(batch)
    } catch {
      return { ok: false, flushed: 0 }
    }
    const evicted = buffer.droppedCount - droppedBefore
    buffer.removeOldest(Math.max(0, batch.length - evicted))
    return { ok: true, flushed: batch.length }
  }

  return {
    record(input) {
      try {
        const t = typeof input.t === 'number' ? input.t : options.clock()
        const event: DiagnosticsEvent = { t, level: input.level, msg: input.msg }
        if (input.meta) {
          event.meta = input.meta
        }
        buffer.push(options.redactor.redact(event))
      } catch {
        // 采集失败静默：诊断不能影响业务
      }
    },
    flush() {
      inflight ??= doFlush().finally(() => {
        inflight = null
      })
      return inflight
    },
    export() {
      // 纵深防御的第二次脱敏放在**序列化之前**（结构化对象上），不能对已经成型的 JSON 文本再跑
      // 文本规则：`token=` / `api_key=` 一类规则的值集合是 `[^&\s]*`，会一路吃到行尾的 `"}`，
      // 让导出包不再是合法 JSON（G3：`…"msg":"upload failed: api_key=***` 缺闭合引号与花括号）。
      // 脱敏强度不变：字符串值仍逐个过文本规则，密钥类键名仍整条替换（redactDeep 的口径）。
      const rows = buffer.toArray().map((event) => JSON.stringify(options.redactor.redact(event)))
      return {
        format: 'diagnostics-text-bundle',
        text: rows.join('\n'),
        count: buffer.size,
        dropped: buffer.droppedCount,
      }
    },
  }
}
