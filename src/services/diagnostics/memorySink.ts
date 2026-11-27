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
import { createRedactorPort } from './ports.js'
import { redact } from './redact.js'
import { createRingBuffer } from './ringBuffer.js'

export type MemorySinkOptions = {
  capacity: number
  clock: () => number
  /** 记录 / 导出前必须过的脱敏器。语义上必填：工厂对 `undefined` / 形状不对的端口直接拒收。 */
  redactor: RedactorPort
  /** 外部写入器（落盘 / 上传）；缺省时 flush 不做事 */
  writer?: (events: DiagnosticsEvent[]) => Promise<void>
}

/**
 * 生产装配用的脱敏器（G7）：`createRedactorPort(redact)` —— 字符串走文本规则
 * （sk-/Bearer/token/api_key/手机号…）、对象走 `redactDeep`（密钥类键名整条替换）、
 * 循环引用 / 超深 / 不可读降级成占位串。
 *
 * 为什么要在装配处给默认值：T4 链路 6-c 已经证明 sink 自身**零脱敏**，
 * 导出包的强度完全取决于注入的 RedactorPort —— 谁都可以顺手塞一个恒等实现，
 * 结果是 sk-/邮箱/token 原样进诊断包。所以「不传」在这里的语义只能是「用真的」。
 */
export const defaultDiagnosticsRedactor = (): RedactorPort => createRedactorPort(redact)

/**
 * 弱脱敏器的探针样本：一段必然被真实规则命中、且命中后必然改变形态的文本
 * （`sk-` + 40 位密钥体）。恒等 redactor、空实现、只过一遍无关规则的都是原样吐回来。
 */
const REDACTION_CANARY = `sk-${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'}`

const hasRedactorShape = (candidate: unknown): candidate is RedactorPort =>
  typeof candidate === 'object' &&
  candidate !== null &&
  typeof (candidate as Partial<RedactorPort>).redact === 'function'

const portRedacts = (candidate: unknown): candidate is RedactorPort => {
  if (!hasRedactorShape(candidate)) {
    return false
  }
  try {
    // 形状对还不够：必须**真的**改写了样本，否则等于没脱敏（恒等 redactor / 坏实现）。
    const probe = candidate.redact({ t: 0, level: 'info', msg: REDACTION_CANARY, meta: { apiKey: REDACTION_CANARY } })
    return JSON.stringify(probe ?? null).includes(REDACTION_CANARY) === false
  } catch {
    return false
  }
}

/**
 * 诊断 sink 的**装配入口**（生产 / 应用层用这个，不用下面的纯实现）。
 *
 * 与 `createMemorySink` 的分工：
 *   - 这里（装配处）：`redactor` 可以省略 → 注入 `createRedactorPort(redact)`；
 *     显式传进来的必须**真的脱敏**（探针不过就抛），杜绝恒等 redactor 混进生产。
 *   - `createMemorySink`（纯实现）：只做形状校验，不做强度判定 —— 它的用例里有
 *     「恒等 redactor 时导出必然带出敏感串」的负控断言，那是对实现的定点测试，不是装配路径。
 */
export const createDiagnosticsMemorySink = (
  options: Omit<MemorySinkOptions, 'redactor'> & { redactor?: RedactorPort }
): DiagnosticsSinkPort => {
  const redactor = options.redactor ?? defaultDiagnosticsRedactor()
  if (!portRedacts(redactor)) {
    throw new TypeError('diagnostics sink requires a real RedactorPort: the injected port did not redact the canary')
  }
  return createMemorySink({ ...options, redactor })
}

export const createMemorySink = (options: MemorySinkOptions): DiagnosticsSinkPort => {
  if (!hasRedactorShape(options.redactor)) {
    // 工厂拒收未装配 / 形状不对的脱敏器（fail-closed）：宁可不采集，也不把原文写进缓冲。
    // 「够不够强」的判定在装配入口 createDiagnosticsMemorySink；这里只保证不会漏成裸奔。
    throw new TypeError('diagnostics sink requires a RedactorPort')
  }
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
