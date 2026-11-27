/**
 * W8-13 · L2 流式正文持久化检查点（10-recovery-safety.md:28、09-backup-design.md:8、B02 / A19）。
 *
 * 为什么要有这个模块：流式回复先在内存里累积，进程被杀 / WebView 被系统回收 / 用户点停止时，
 * **已经显示在界面上的正文会整段蒸发**。用户看见过内容、重进却什么都没有，比「回复失败」更糟：
 * 前者让人以为自己做错了什么，后者至少说得清。10:28 定的口径是「每 1 秒或 4 KiB（先达到者）
 * 落一次检查点，结束/停止时立即提交；失败显示未保存状态」。
 *
 * 这个文件是**纯判定**，不做 IO、不读时钟、不碰定时器：
 *   - 时间以「距上次检查点的毫秒增量」由调用方传入（注入，不在这里取时间；本文件连命名空间
 *     形式的时钟读取都不许出现，否则「纯」这件事就没法测）；
 *   - 体积以「本次新收到的字节增量」传入；
 *   - 真正落盘（journal / outbox、幂等 seq、校验和、同事务提交）在
 *     `src/infrastructure/storage/outboxJournal.ts`。
 *
 * 接线点（w8-05 正在改 store，本包**只提供模块与端口、不接线到 store**）：
 *   ① 流式回调里（`content_block_delta` 正文累积之后）：
 *        const decision = decideCheckpoint(state.checkpoint, { bytes: deltaBytes, elapsedMs: now - state.lastTickAt })
 *        if (decision.write) { await journal.append(seq, { text: accumulated, at: now }); state.lastTickAt = now }
 *        state.checkpoint = decision.counters   // ← 无论写不写都要接回去，否则永远攒不到 1s / 4 KiB
 *      `now` 由 store 侧取一次（store 不是纯文件），本模块只吃增量。
 *   ② `message_stop` / 用户停止 / abort：`decideForcedCheckpoint(...)`（还有未落盘字节就落一次），
 *      然后 `journal.commitWith(() => writeMainRecord(...))`，让终态与 journal 清理落在**同一事务**里。
 *   ③ 启动恢复：`journal.replay(0)` 非空 ⇒ `interruptedStreamNotice(text)` 把该消息标成
 *      「中断、有 N 字已保存」，**不写终态**（A19：不伪造完成，也不把半截正文当完整回复）。
 *
 * 阈值只有一个来源：`src/services/limits.ts` 的 `STREAM_CHECKPOINT_MS` / `STREAM_CHECKPOINT_BYTES`。
 */
import { STREAM_CHECKPOINT_BYTES, STREAM_CHECKPOINT_MS } from '../../limits.js'

/** 一次判定要用的两条阈值（毫秒 / 字节）。测试可以传更小的值，但生产默认只有一处来源。 */
export type CheckpointThresholds = {
  readonly ms: number
  readonly bytes: number
}

/** 生产阈值：1000ms 或 4096 字节，先到者有效。 */
export const DEFAULT_CHECKPOINT_THRESHOLDS: CheckpointThresholds = {
  ms: STREAM_CHECKPOINT_MS,
  bytes: STREAM_CHECKPOINT_BYTES,
}

/**
 * 自上次检查点以来累计的量。**调用方必须持有它并在每次判定后接回 `decision.counters`**，
 * 否则「1 秒」和「4 KiB」两条件都攒不起来（这是最容易被写错的一处）。
 */
export type CheckpointCounters = {
  readonly pendingMs: number
  readonly pendingBytes: number
}

export const noCheckpointProgress = (): CheckpointCounters => ({ pendingMs: 0, pendingBytes: 0 })

/** 一个流式 tick 带来的增量：新收到的字节数 + 距上次判定的毫秒数。 */
export type CheckpointTick = {
  readonly bytes: number
  readonly elapsedMs: number
}

/**
 * 触发原因。`forced` 只由 `decideForcedCheckpoint` 产生（结束/停止时的强制落盘）。
 * 单列出来是给调用方的日志与「未保存」提示用：能回答「这次为什么落盘/为什么没落」。
 */
export type CheckpointReason = 'none' | 'bytes' | 'ms' | 'forced'

export type CheckpointDecision = {
  readonly write: boolean
  readonly reason: CheckpointReason
  /** 判定之后应该被接回去的累计量（真落盘时清零，否则继续攒）。 */
  readonly counters: CheckpointCounters
}

const fail = (detail: string): never => {
  throw new Error(`stream-checkpoint: ${detail}`)
}

const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

const isPositiveFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

const assertCounters = (counters: unknown, where: string): CheckpointCounters => {
  if (typeof counters !== 'object' || counters === null) {
    return fail(`${where}: counters 不是对象`)
  }
  const { pendingMs, pendingBytes } = counters as Record<string, unknown>
  if (!isNonNegativeFinite(pendingMs) || !isNonNegativeFinite(pendingBytes)) {
    // 负数/NaN 的累计量只可能来自调用方 bug；吞掉它会算出「永远不落盘」，所以失败关闭。
    return fail(`${where}: counters 含非法值`)
  }
  return { pendingMs, pendingBytes }
}

const assertThresholds = (thresholds: CheckpointThresholds): CheckpointThresholds => {
  if (typeof thresholds !== 'object' || thresholds === null) {
    return fail('thresholds 不是对象')
  }
  const { ms, bytes } = thresholds
  if (!isPositiveFinite(ms) || !isPositiveFinite(bytes)) {
    // 阈值 <= 0 等于「每个 tick 都落盘」或「永不落盘」，两种都不是本条设计，宁可炸掉。
    return fail('thresholds 必须为正的有限数')
  }
  return thresholds
}

/**
 * 核心判定：累计量加上本 tick 的增量，看两条阈值谁先到。
 *
 * 优先级口径（**别改成只看时间**）：
 *   1. 字节先到 → `bytes`。一次灌进来的大块（4 KiB）比「过了 1 秒」更能说明「已经有很多正文
 *      只活在内存里」，所以字节条件单独成立时立刻落盘，不等时间攒够；
 *   2. 时间先到 → `ms`。慢速小包（每 tick 几十字节）靠它兜底，避免长回复长时间无落盘；
 *   3. **同一 tick 内两条都到**（例如隔了 1.2s 才来一块 8 KiB）→ 判 `bytes`：字节是这里唯一
 *      可守恒的量化指标，按大的那块落盘能把「丢了但说不清丢多少」的窗口压到最小。
 *      这条 tie-break 只是选择，不是定理；要改的话 `bytes` 用例会一起变，改之前先看用例。
 */
export const decideCheckpoint = (
  counters: CheckpointCounters,
  tick: CheckpointTick,
  thresholds: CheckpointThresholds = DEFAULT_CHECKPOINT_THRESHOLDS
): CheckpointDecision => {
  const base = assertCounters(counters, 'decideCheckpoint')
  assertThresholds(thresholds)
  if (typeof tick !== 'object' || tick === null) {
    return fail('decideCheckpoint: tick 不是对象')
  }
  if (!isNonNegativeFinite(tick.bytes) || !isNonNegativeFinite(tick.elapsedMs)) {
    return fail('decideCheckpoint: tick 含非法值')
  }
  const pendingBytes = base.pendingBytes + tick.bytes
  const pendingMs = base.pendingMs + tick.elapsedMs
  if (pendingBytes >= thresholds.bytes) {
    return { write: true, reason: 'bytes', counters: noCheckpointProgress() }
  }
  if (pendingMs >= thresholds.ms) {
    return { write: true, reason: 'ms', counters: noCheckpointProgress() }
  }
  return { write: false, reason: 'none', counters: { pendingMs, pendingBytes } }
}

/** 只要布尔结果的便捷入口（语义与 `decideCheckpoint(...).write` 完全一致，不另立规则）。 */
export const shouldCheckpoint = (
  counters: CheckpointCounters,
  tick: CheckpointTick,
  thresholds: CheckpointThresholds = DEFAULT_CHECKPOINT_THRESHOLDS
): boolean => decideCheckpoint(counters, tick, thresholds).write

/**
 * 结束 / 停止时的强制落盘判定：**还有未落盘字节就落一次，没有就不写**。
 *
 * 为什么不无条件写：`message_stop` 紧跟在一次检查点之后时再写一次，只有一条内容相同的
 * journal 行；幂等靠 seq 也能挡住，但每轮多一次 IO 没有收益。反过来「没有未落盘字节」
 * 意味着内存与磁盘已经一致，此时不写不等于丢数据。
 */
export const decideForcedCheckpoint = (counters: CheckpointCounters): CheckpointDecision => {
  const base = assertCounters(counters, 'decideForcedCheckpoint')
  if (base.pendingBytes === 0) {
    return { write: false, reason: 'none', counters: base }
  }
  return { write: true, reason: 'forced', counters: noCheckpointProgress() }
}

/** 恢复后该消息的状态值：**只有这一个**，不带 `completed` 之类的终态（A19）。 */
export const INTERRUPTED_STREAM_STATUS = 'interrupted'

/**
 * 恢复语义（A19）：重启后发现未提交检查点，就按「中断、有 N 字已保存」标出来。
 *
 * 只回三个字段，是因为调用方最容易顺手补一个 `status: 'completed'`——那等于把半截正文当完整
 * 回复交给用户，是本条最容易犯也最难发现的错。这里刻意**不提供终态字段**：
 * 想写终态只能走正常结束路径（`commitWith`）。
 */
export type InterruptedStreamNotice = {
  readonly status: typeof INTERRUPTED_STREAM_STATUS
  readonly interrupted: true
  /** 已保存的**字符数**（码点数，不是 UTF-16 码元数，也不是字节数）。 */
  readonly savedChars: number
  /** 给用户看的一句话（含 N）；文案由 UI 决定是否使用，但 N 必须来自实际保存的正文。 */
  readonly detail: string
}

/**
 * 把重放出来的检查点正文折算成「中断、有 N 字已保存」。
 *
 * `savedChars` 用码点数（`Array.from`）而不是 `text.length`：`length` 是 UTF-16 码元数，
 * 一个 emoji 算 2，用户数出来的是 1 个字。数字对不上会被当成「又丢了一段」。
 */
export const interruptedStreamNotice = (savedText: string): InterruptedStreamNotice => {
  if (typeof savedText !== 'string') {
    return fail('interruptedStreamNotice: 正文不是字符串')
  }
  const savedChars = Array.from(savedText).length
  return {
    status: INTERRUPTED_STREAM_STATUS,
    interrupted: true,
    savedChars,
    detail: `中断，有 ${savedChars} 字已保存`,
  }
}
