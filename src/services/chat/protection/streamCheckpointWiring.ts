/**
 * W9-02 · 把 L2 流式检查点接进生产链路（09-backup-design §5.4、11-platform-chat §7.3、A19 / B02）。
 *
 * 为什么需要这个文件：W8-13 把两件事做完了 —— 判定（`streamCheckpoint.ts`：1s / 4KiB 先到者）
 * 与落盘（`outboxJournal.ts`：幂等 seq + 每行 checksum + 同事务提交），但两者**都没被生产代码调用**。
 * 判定模块是纯函数、journal 只知道自己的键和行格式，中间缺的是「把一次流式回复的 chunk 序列
 * 变成一个可复用的端口对象」这一层：谁持累计量、谁决定 seq、三条收尾路径各自做什么、恢复时怎么
 * 折成「中断、有 N 字已保存」。把这些摊在编排器里，规则会散进 `for await` 循环里再也测不了；
 * 集中在这里，编排器就只剩三次调用（`onChunk` / `commit` / `suspend`）。
 *
 * 本文件只做「组装 + 状态机」，**不做任何 IO 实现、不读时钟、不碰宿主全局**：
 *   - 存储（`OutboxStore`）、校验和（`ChecksumFn`）、事务（`TransactionRunner`）、时钟（`clock`）
 *     全部由装配处注入（生产装配见报告；测试全部用确定性替身）；
 *   - 阈值只有一个来源：`streamCheckpoint.ts` 的 `DEFAULT_CHECKPOINT_THRESHOLDS`（→ `limits.ts`）。
 *
 * 三条收尾路径（对应 09 §5.4「结束/停止时立即提交」与 A19「不伪造终态」）：
 *   ① 正常结束 `commit`：把还没落盘的正文强制落最后一笔 → 在**同一事务**里先写主记录、再清检查点；
 *   ② 用户中断 `suspend`：强制落最后一笔，检查点**保留**（不写终态、不 truncate），返回「已保存 N 字」；
 *   ③ 网络错误 `suspend`：同 ② —— 中断就是中断，不因为「是错误不是用户点的」就少报或改报成完成。
 *
 * 四条失败关闭（`铁律`第四条：不确定就报错，不返回 ok、不静默降级）：
 *   1. 任何一次落盘失败 → 向上抛 `StreamCheckpointFailure`，并把该句柄**关掉**：之后每个方法都直接抛。
 *      不许「这次写不进去，下一次接着写」——那会让 seq 出现空洞，而 journal 用 `seq-gap` 判「上次没落盘」。
 *   2. 报字数只认**磁盘上真有的那条**（`replay` 回来的最后一条），不认内存里的字符串。
 *   3. 恢复遇到坏行 / checksum 不符 → 抛错，不返回「尽力而为的部分条目」（少报一段比报错更糟）。
 *   4. 恢复出来的条目**没有**终态字段，`status` 只有 `interrupted` 一个取值；主记录该落的
 *      `ReplyStatus` 由 `RECOVERED_REPLY_STATUS` 给出（`stopped`），从类型上就没有 `done` 这条路。
 */
import {
  createOutboxJournal,
  type ChecksumFn,
  type OutboxStore,
  type TransactionRunner,
} from '../../../infrastructure/storage/outboxJournal.js'
import {
  DEFAULT_CHECKPOINT_THRESHOLDS,
  decideCheckpoint,
  decideForcedCheckpoint,
  interruptedStreamNotice,
  noCheckpointProgress,
  type CheckpointCounters,
  type CheckpointReason,
  type CheckpointThresholds,
  type InterruptedStreamNotice,
} from './streamCheckpoint.js'

/**
 * 注入的时钟。只要求 `now()`（毫秒）；本文件不 import 任何时间来源 ——
 * 「1 秒到了没有」这类判定必须能在假时钟下复现，否则「1s 节流」永远只能靠真跑等 1 秒。
 */
export type StreamCheckpointClock = { readonly now: () => number }

/** 装配依赖：全部注入，本文件不自己 new 任何实现、不读全局。 */
export type StreamCheckpointWiringDeps = {
  readonly clock: StreamCheckpointClock
  /** 检查点正文的落盘存储（原子替换语义，见 `OutboxStore`）。 */
  readonly store: OutboxStore
  /** 逐行校验和（同一实现必须同时用于写与核验，否则重放会判损坏）。 */
  readonly checksum: ChecksumFn
  /** 单事务 runner：`commitWith` 的「写主记录 + 清检查点」一起可见 / 一起不可见。 */
  readonly transaction: TransactionRunner
  /** 测试可以传更小的阈值；生产不传，走 `limits.ts` 的唯一来源。 */
  readonly thresholds?: CheckpointThresholds
  /**
   * 列出「可能有未提交检查点」的消息 id（**只给启动恢复用**，流式路径不需要）。
   *
   * 为什么是注入的：键前缀之后的世界（localStorage / 私有目录 / 未来的 SQLite）属于装配处，
   * 本模块不扫全局存储、不猜键空间。不注入时 `recovery.read()` **失败关闭**（抛错），
   * 不返回空数组 —— 「读不到」和「没有未提交的检查点」是两件完全相反的事。
   *
   * 合同：只列未提交检查点所在的消息；本模块对每条都重新核验校验和，坏数据一律抛错。
   */
  readonly listPendingMessageIds?: () => Promise<readonly string[]>
}

/** 一次 chunk 之后的落盘结论。`seq` 为 `null` 表示这次没写（供日志区分「没到阈值」与「写了第几条」）。 */
export type ChunkOutcome = {
  readonly wrote: boolean
  readonly reason: CheckpointReason
  readonly seq: number | null
}

/**
 * 正常结束的提交结论。
 * `forced`：收尾时是否真的补写了一笔（没有未落盘字节时为 false，省一次无收益的 IO）；
 * `removed`：被清掉的检查点条目数（主记录已经接走这些正文）。
 */
export type CommitOutcome = {
  readonly forced: boolean
  readonly seq: number | null
  readonly removed: number
}

/**
 * 中断（用户停止 / 网络错误）的收尾结论。
 * `notice` 是给界面与启动恢复用的「中断，有 N 字已保存」——**N 来自磁盘**，不是内存里的正文。
 */
export type SuspendOutcome = {
  readonly notice: InterruptedStreamNotice
  readonly forced: boolean
  readonly seq: number | null
  /** 磁盘上最后一条检查点的序号；0 表示一条都没落过。 */
  readonly savedSeq: number
}

/** 一轮流式回复的检查点句柄（由 `open` 产生，一次性使用）。 */
export type StreamCheckpointSink = {
  readonly messageId: string
  /** 每个正文 chunk 之后调用：累计量 + 注入时钟判定这一次该不该落盘。 */
  onChunk(input: { readonly text: string; readonly bytes: number }): Promise<ChunkOutcome>
  /** 正常结束：补落最后一笔 → 同事务提交（先主记录、后清检查点）。 */
  commit(input: {
    readonly text: string
    readonly writeMainRecord: () => Promise<void>
  }): Promise<CommitOutcome>
  /** 用户中断 / 网络错误：补落最后一笔，检查点保留，返回「已保存 N 字」。 */
  suspend(input: { readonly text: string }): Promise<SuspendOutcome>
}

/** 编排器用的端口：一轮开一个句柄。 */
export type StreamCheckpointPorts = {
  open(input: { readonly messageId: string }): StreamCheckpointSink
}

/**
 * 恢复出来的消息在主记录里该落的 `ReplyStatus`：**只有 `stopped`（中断态）这一个**。
 * 单独成常量是为了让「不许写成 done」有一处可测的锚点：A19 的违约形态就是把它顺手改成 `done`，
 * 那种改动在界面上的表现是「半截正文被当成完整回复」，事后极难发现。
 */
export const RECOVERED_REPLY_STATUS = 'stopped' as const

/**
 * 启动恢复读到的一条未提交检查点。**刻意没有 `completed` / `status: 'done'` 之类的字段**：
 * 恢复出来的正文一律是中断态，想写终态只能走正常结束的 `commit`。
 */
export type RecoveredStream = {
  readonly messageId: string
  readonly status: InterruptedStreamNotice['status']
  readonly interrupted: true
  /** 主记录该落的回复状态（恒为 `stopped`，见 `RECOVERED_REPLY_STATUS`）。 */
  readonly replyStatus: typeof RECOVERED_REPLY_STATUS
  /** 已保存的**字符数**（码点数；与 `interruptedStreamNotice` 同一口径）。 */
  readonly savedChars: number
  /** 已保存到第几条检查点（seq）。 */
  readonly savedSeq: number
  /** 该条检查点的落盘时间（由原先调用方传入的 `at`，恢复侧只透传）。 */
  readonly savedAt: number
  /** 已保存的正文全文（截至最后一条检查点；**不含**未落盘的那部分）。 */
  readonly text: string
  readonly detail: string
}

/**
 * 启动恢复入口（供 bootstrap 调用）。
 *
 * `read()` 逐个读盘并核验，`clear()` 在同事务里「写主记录 + 清检查点」——恢复出来的消息
 * 要按中断态写进主记录之后才清，否则下一次启动就再也说不出「有 N 字已保存」。
 */
export type StreamCheckpointRecovery = {
  /** 读出所有未提交检查点。坏行 / checksum 不符 → 抛错（不返回部分结果）。 */
  read(): Promise<readonly RecoveredStream[]>
  /** 把恢复出来的消息按中断态写进主记录之后，清掉检查点（与主记录同事务）。 */
  clear(messageId: string, writeMainRecord: () => Promise<void>): Promise<{ removed: number }>
}

/** 装配结果：编排器拿 `ports`，bootstrap 拿 `recovery`。 */
export type StreamCheckpointWiring = {
  readonly ports: StreamCheckpointPorts
  readonly recovery: StreamCheckpointRecovery
}

/**
 * 检查点链路自己的错误。**不复用 ApiError**：落盘失败不是上游错误，
 * 上层按上游错误分类会把它误判成可重试的网络故障，白白重发一轮请求。
 */
export class StreamCheckpointFailure extends Error {
  constructor(detail: string, cause?: unknown) {
    super(`stream-checkpoint-wiring: ${detail}`)
    this.name = 'StreamCheckpointFailure'
    if (cause !== undefined) {
      this.cause = cause
    }
  }

  override readonly cause?: unknown
}

const fail = (detail: string, cause?: unknown): never => {
  throw new StreamCheckpointFailure(detail, cause)
}

const messageOf = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message
  }
  return String(error)
}

const isNonNegativeFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0

/** 一个消息的水平：一句柄一份 state，各自持有累计量 / seq / 已落盘正文。 */
const createSink = (
  messageId: string,
  deps: StreamCheckpointWiringDeps,
  thresholds: CheckpointThresholds
): StreamCheckpointSink => {
  const journal = createOutboxJournal(messageId, {
    store: deps.store,
    checksum: deps.checksum,
    transaction: deps.transaction,
  })
  /** 自上次落盘以来的累计量（**每次判定后必须接回**，否则 1s / 4KiB 永远攒不起来） */
  let counters: CheckpointCounters = noCheckpointProgress()
  /** 上次判定的时刻（注入时钟）：本 tick 的 `elapsedMs` 由它算差值，本文件不自己取时间 */
  let lastTickAt = deps.clock.now()
  /** 下一条要写的 seq；**懒取**：第一次真要写时才 `replay` 一次，断开「开流即读盘」 */
  let nextSeq: number | null = null
  /** 磁盘上最后一条检查点的正文（A19：报字数只认它，不认内存） */
  let persisted = ''
  /** 一次落盘失败之后关掉：之后每个方法都直接抛（见文件头失败关闭第 1 条） */
  let closed = false

  /** 一次成功写入之后推进序号与「已落盘正文」 */
  const advance = (seq: number, text: string): number => {
    nextSeq = seq + 1
    persisted = text
    return seq
  }

  /** 第一次写之前补一个 seq：同一条消息续写（中断后重来）要接在上次的序号后面 */
  const ensureSeq = async (): Promise<number> => {
    if (nextSeq === null) {
      const entries = await journal.replay()
      const last = entries.length === 0 ? 0 : (entries[entries.length - 1] as { seq: number }).seq
      nextSeq = last + 1
    }
    return nextSeq
  }

  /** 落一条检查点（`text` 是截至此刻的累计正文全文） */
  const write = async (text: string): Promise<number> => {
    const seq = await ensureSeq()
    const outcome = await journal.append(seq, { text, at: deps.clock.now() })
    // duplicate = 同号同内容已经在了（重试 / 重放同一个 tick）：仍然算作「这一份正文已在盘上」
    return advance(outcome.entry.seq, text)
  }

  /** 所有落盘动作都过这一层：失败即关句柄并抛错，绝不吞掉后继续假装在检查点 */
  const attempt = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
    if (closed) {
      return fail(`${what}: 本句柄已经因落盘失败关闭，不再假装检查点成功`)
    }
    try {
      return await run()
    } catch (error) {
      closed = true
      return fail(`${what}: ${messageOf(error)}`, error)
    }
  }

  const onChunk: StreamCheckpointSink['onChunk'] = async ({ text, bytes }) => {
    if (typeof text !== 'string') {
      return fail('onChunk: text 不是字符串')
    }
    if (!isNonNegativeFinite(bytes)) {
      return fail('onChunk: bytes 必须是 >= 0 的有限数')
    }
    const now = deps.clock.now()
    // 注入时钟倒退（NTP 回拨 / 假时钟写错）时按 0 计：负增量会被判定层拒绝，而这里唯一
    // 正确的解读是「这段时间不能算进 1 秒」。
    const elapsedMs = Math.max(0, now - lastTickAt)
    const decision = decideCheckpoint(counters, { bytes, elapsedMs }, thresholds)
    counters = decision.counters
    lastTickAt = now
    if (!decision.write) {
      return { wrote: false, reason: decision.reason, seq: null }
    }
    const seq = await attempt('onChunk', () => write(text))
    return { wrote: true, reason: decision.reason, seq }
  }

  /**
   * 收尾时到底要不要补一笔：判定层说「还有未落盘字节」，或者内存正文与磁盘最后一条不一致
   * （后者理论上由前者覆盖，但这里宁可多写一笔：少一份正文比多一行 journal 糟得多）。
   */
  const needsFinalWrite = (text: string): boolean => decideForcedCheckpoint(counters).write || persisted !== text

  const commit: StreamCheckpointSink['commit'] = async ({ text, writeMainRecord }) => {
    if (typeof text !== 'string') {
      return fail('commit: text 不是字符串')
    }
    if (typeof writeMainRecord !== 'function') {
      return fail('commit: 缺少主记录写入函数')
    }
    let seq: number | null = null
    let forced = false
    if (needsFinalWrite(text)) {
      forced = true
      seq = await attempt('commit', () => write(text))
      counters = noCheckpointProgress()
    }
    // 顺序由 `commitWith` 保证：先主记录、后清检查点。反过来的话崩在中间就是正文唯一副本被抹掉。
    const truncated = await attempt('commit', () => journal.commitWith(writeMainRecord))
    return { forced, seq, removed: truncated.removed }
  }

  const suspend: StreamCheckpointSink['suspend'] = async ({ text }) => {
    if (typeof text !== 'string') {
      return fail('suspend: text 不是字符串')
    }
    let seq: number | null = null
    let forced = false
    if (needsFinalWrite(text)) {
      forced = true
      seq = await attempt('suspend', () => write(text))
      counters = noCheckpointProgress()
    }
    // 检查点保留（不清、不写终态）：下一次启动由 `recovery.read()` 折成「中断，有 N 字已保存」。
    const entries = await attempt('suspend', () => journal.replay())
    const last = entries.length === 0 ? null : entries[entries.length - 1]
    return {
      notice: interruptedStreamNotice(last?.text ?? ''),
      forced,
      seq,
      savedSeq: last?.seq ?? 0,
    }
  }

  return { messageId, onChunk, commit, suspend }
}

const assertDeps = (deps: StreamCheckpointWiringDeps): CheckpointThresholds => {
  if (typeof deps !== 'object' || deps === null) {
    return fail('createStreamCheckpointWiring: 缺少装配依赖')
  }
  if (typeof deps.clock?.now !== 'function') {
    return fail('createStreamCheckpointWiring: 缺少 clock（时间必须注入）')
  }
  if (typeof deps.store?.read !== 'function' || typeof deps.store?.write !== 'function') {
    return fail('createStreamCheckpointWiring: 缺少 store 端口')
  }
  if (typeof deps.checksum !== 'function') {
    return fail('createStreamCheckpointWiring: 缺少 checksum 端口')
  }
  if (typeof deps.transaction !== 'function') {
    return fail('createStreamCheckpointWiring: 缺少 transaction 端口（主记录与检查点清理必须同事务）')
  }
  return deps.thresholds ?? DEFAULT_CHECKPOINT_THRESHOLDS
}

/**
 * 装配点：把判定 + journal 组装成「编排器可用的端口对象」与「bootstrap 可用的恢复入口」。
 *
 * 生产上由装配处把 `store`（应用私有目录 / 单键文本存储）、`checksum`（WebCrypto SHA-256）、
 * `transaction`（跨主记录与 outbox 的单事务 runner）、`clock`（`Date.now`）注入进来；
 * 本模块自己 `new` 任何实现都算违约（那样测试就只能靠猜装配，接线也再也没法换实现）。
 */
export const createStreamCheckpointWiring = (
  deps: StreamCheckpointWiringDeps
): StreamCheckpointWiring => {
  const thresholds = assertDeps(deps)

  const ports: StreamCheckpointPorts = {
    open: ({ messageId }) => {
      if (typeof messageId !== 'string' || messageId.trim() === '') {
        return fail('open: messageId 为空')
      }
      return createSink(messageId, deps, thresholds)
    },
  }

  const recovery: StreamCheckpointRecovery = {
    read: async () => {
      if (typeof deps.listPendingMessageIds !== 'function') {
        return fail('recovery.read: 缺少 listPendingMessageIds 端口')
      }
      const ids = await deps.listPendingMessageIds()
      if (!Array.isArray(ids)) {
        return fail('recovery.read: listPendingMessageIds 没有返回数组')
      }
      const recovered: RecoveredStream[] = []
      for (const messageId of ids) {
        const journal = createOutboxJournal(messageId, {
          store: deps.store,
          checksum: deps.checksum,
          transaction: deps.transaction,
        })
        // 坏行 / checksum 不符在这里抛错并中断整个恢复：宁可启动就报错，也不静默少恢复一段正文。
        const entries = await journal.replay()
        const last = entries.length === 0 ? null : entries[entries.length - 1]
        if (last === null) {
          // 已经被正常结束提交并清空的 journal：没有可恢复的正文，也就不对外声称任何事。
          continue
        }
        const notice = interruptedStreamNotice(last.text)
        recovered.push({
          messageId: last.messageId,
          status: notice.status,
          interrupted: true,
          replyStatus: RECOVERED_REPLY_STATUS,
          savedChars: notice.savedChars,
          savedSeq: last.seq,
          savedAt: last.at,
          text: last.text,
          detail: notice.detail,
        })
      }
      return recovered
    },
    clear: async (messageId, writeMainRecord) => {
      if (typeof messageId !== 'string' || messageId.trim() === '') {
        return fail('recovery.clear: messageId 为空')
      }
      if (typeof writeMainRecord !== 'function') {
        return fail('recovery.clear: 缺少主记录写入函数')
      }
      const journal = createOutboxJournal(messageId, {
        store: deps.store,
        checksum: deps.checksum,
        transaction: deps.transaction,
      })
      const truncated = await journal.commitWith(writeMainRecord)
      return { removed: truncated.removed }
    },
  }

  return { ports, recovery }
}
