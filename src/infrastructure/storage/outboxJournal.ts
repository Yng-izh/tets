/**
 * W8-13 · L2 outbox / journal：流式检查点的落盘与重放（09-backup-design.md §5.3–5.4、B02）。
 *
 * 09:8 要求「核心写入 journal/outbox 与主记录同事务、流式正文有序检查点、幂等 ID/序号/校验与重放」。
 * 本模块只做其中「检查点序号 + 校验和 + 重放 + 同事务提交」这一段；正文阈值判定在
 * `src/services/chat/protection/streamCheckpoint.ts`，主记录怎么落盘归 w8-05 的 store。
 *
 * 四条硬约束（都是「宁可报错也不许假装成功」的形态）：
 *  1. **幂等**：同一个 seq 重复 append（同一份 payload）不再写第二行，返 `duplicate`。
 *     重试、进程重启后重放同一个 tick 都会走到这里，它必须是 no-op 而不是追加。
 *  2. **单调且连续**：seq ≤ 已有最大值的（且不是同内容重复）= `seq-regress`；
 *     seq 跳号 = `seq-gap`。缺号意味着上一次检查点没落盘 —— 这种情况让上层显示「未保存」，
 *     不许把不连续的流水当连续读回来（否则恢复出来的正文静默少一段）。
 *  3. **校验和逐行核验**：每个条目的 checksum 是它**不带 checksum 的正文 JSON** 的摘要；
 *     重放时逐行重算，对不上判损坏并抛错（不返回「尽力而为的部分条目」）。
 *  4. **同事务提交**：`commitWith` 把「写主记录」与「清理已提交检查点」放进调用方注入的
 *     单事务 runner 里 —— 顺序反过来（先清 journal）在崩溃时会丢掉唯一副本。
 *
 * 时间不在这里取：`at` 由调用方传入（本文件不读时钟，也没有定时器/随机）。
 */

/** 磁盘格式版本。**加字段/改字段顺序都必须升它**：v1 的校验和绑定字段顺序。 */
export const OUTBOX_SCHEMA_VERSION = 1

/** 文件头里的类型标记，防止把别的 JSONL（例如迁移 journal）误当成本文件读。 */
export const OUTBOX_KIND = 'stream-outbox'

/** 一个检查点条目。`text` 是**截至本检查点的累计正文全文**，不是增量。 */
export type OutboxEntry = {
  readonly seq: number
  readonly messageId: string
  readonly text: string
  /** 由调用方传入的毫秒时间戳；本模块只透传与校验，不生产。 */
  readonly at: number
  /** 正文 JSON 的小写十六进制摘要。 */
  readonly checksum: string
}

/**
 * 键值文本存储。`write` 必须是**原子替换**语义（真实实现是应用私有目录下的单键 put / 整文件替换）：
 * 要么写成功、要么保留旧值，不许出现半截文件 —— 否则「截断 = 掉检查点」这条会变成「截断 = 判损坏」。
 */
export type OutboxStore = {
  read(key: string): Promise<string | undefined>
  write(key: string, text: string): Promise<void>
}

export type ChecksumFn = (text: string) => Promise<string>

/**
 * 单事务 runner，由上层（w8-05 的 store）注入。合同：`run` 里所有写要么一起可见、要么一起不可见。
 * 本模块不自己实现事务，也不假设它可重入。
 */
export type TransactionRunner = <T>(run: () => Promise<T>) => Promise<T>

export type OutboxJournalDeps = {
  readonly store: OutboxStore
  readonly checksum: ChecksumFn
  readonly transaction: TransactionRunner
}

export type AppendOutcome =
  /** 真的写了一行。 */
  | { readonly kind: 'appended'; readonly entry: OutboxEntry }
  /** 同 seq 同内容已经在了，什么都没写。 */
  | { readonly kind: 'duplicate'; readonly entry: OutboxEntry }

export type TruncateOutcome = { readonly removed: number }

export type OutboxJournal = {
  readonly messageId: string
  /** 追加一个检查点（幂等，见模块头第 1 条）。 */
  append(seq: number, payload: { readonly text: string; readonly at: number }): Promise<AppendOutcome>
  /** 按 seq 升序重放 `seq >= fromSeq` 的条目（用于重启后恢复「有 N 字已保存」）。 */
  replay(fromSeq?: number): Promise<readonly OutboxEntry[]>
  /** 主记录已经拿走了这些正文，清掉已提交的检查点（保留文件头）。 */
  truncateCommitted(): Promise<TruncateOutcome>
  /** 在**同一个事务**里：先让调用方写主记录，成功了再清检查点；主记录写失败则检查点原样保留。 */
  commitWith(runFinalWrite: () => Promise<void>): Promise<TruncateOutcome>
}

const fail = (detail: string): never => {
  throw new Error(`outbox-journal: ${detail}`)
}

/** 每条消息一个 journal 文件：重启后按 messageId 就能找到「这条流到哪了」，不用扫全表。 */
export const outboxKey = (messageId: string): string => `stream-outbox/${messageId}.jsonl`

type EntryBody = Omit<OutboxEntry, 'checksum'>

/**
 * 校验和的被摘要文本。**字段顺序是格式的一部分**（v1）：用显式字面量而不是
 * `canonicalJson`，一是本层不引 services 的实现，二是这里的顺序必须冻结、不能随通用
 * 序列化器的策略漂移（漂移一次，所有旧 journal 都会被判成损坏）。
 */
const bodyText = (body: EntryBody): string =>
  JSON.stringify({ seq: body.seq, messageId: body.messageId, text: body.text, at: body.at })

const lineText = (entry: OutboxEntry): string =>
  JSON.stringify({
    seq: entry.seq,
    messageId: entry.messageId,
    text: entry.text,
    at: entry.at,
    checksum: entry.checksum,
  })

const headerText = (messageId: string): string =>
  JSON.stringify({ kind: OUTBOX_KIND, schemaVersion: OUTBOX_SCHEMA_VERSION, messageId })

const serialize = (messageId: string, entries: readonly OutboxEntry[]): string =>
  `${[headerText(messageId), ...entries.map(lineText)].join('\n')}\n`

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isSeq = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1

/** 单行 JSON 解析：语法坏行统一折算成「第 N 行不是 JSON」，不把引擎原始报错漏出去。 */
const parseLine = (line: string, lineNumber: number): unknown => {
  try {
    return JSON.parse(line) as unknown
  } catch {
    return fail(`line-not-json:${lineNumber}`)
  }
}

/**
 * 严格解析。**读不懂就是损坏**：不猜字段、不跳过坏行、不返回部分结果。
 * 少读一条检查点会让恢复出来的正文静默变短，而用户看到的是「保存了 1200 字」——
 * 那比报错更糟。
 */
const parseFile = (text: string, messageId: string): OutboxEntry[] => {
  const lines = text.split('\n').filter((line) => line.trim().length > 0)
  if (lines.length === 0) {
    return fail('empty-file')
  }
  const decoded = parseLine(lines[0] as string, 1)
  if (!isRecord(decoded) || decoded.kind !== OUTBOX_KIND) {
    return fail('header-kind')
  }
  if (decoded.schemaVersion !== OUTBOX_SCHEMA_VERSION || decoded.messageId !== messageId) {
    return fail('header-mismatch')
  }
  const entries: OutboxEntry[] = []
  let lastSeq = 0
  for (const line of lines.slice(1)) {
    const raw = parseLine(line, entries.length + 2)
    if (
      !isRecord(raw) ||
      !isSeq(raw.seq) ||
      typeof raw.messageId !== 'string' ||
      raw.messageId !== messageId ||
      typeof raw.text !== 'string' ||
      typeof raw.at !== 'number' ||
      !Number.isFinite(raw.at) ||
      typeof raw.checksum !== 'string'
    ) {
      return fail(`entry-invalid:${entries.length + 2}`)
    }
    if (raw.seq <= lastSeq) {
      return fail(`entry-seq-not-increasing:${entries.length + 2}`)
    }
    lastSeq = raw.seq
    entries.push({ seq: raw.seq, messageId: raw.messageId, text: raw.text, at: raw.at, checksum: raw.checksum })
  }
  return entries
}

/**
 * 建一个绑定到单条消息的 outbox journal。
 *
 * 为什么不给「全局 journal + 手动传 messageId」：键里带 messageId 才能让恢复时按消息直接读；
 * 而 `append(seq, payload)` 的签名里也就不必再重复一个必然会与键不一致的字段。
 */
export const createOutboxJournal = (messageId: string, deps: OutboxJournalDeps): OutboxJournal => {
  if (typeof messageId !== 'string' || messageId.trim() === '') {
    return fail('createOutboxJournal: messageId 为空')
  }
  if (typeof deps.checksum !== 'function' || typeof deps.transaction !== 'function') {
    return fail('createOutboxJournal: 缺少 checksum / transaction 端口')
  }
  const key = outboxKey(messageId)

  /** 读 + 逐行核验校验和。任何一处对不上都抛错（失败关闭）。 */
  const readEntries = async (): Promise<OutboxEntry[]> => {
    const text = await deps.store.read(key)
    if (text === undefined) {
      return []
    }
    const entries = parseFile(text, messageId)
    for (const entry of entries) {
      const expected = await deps.checksum(bodyText(entry))
      if (expected !== entry.checksum) {
        throw new Error(`outbox-journal: checksum-mismatch:${entry.seq}`)
      }
    }
    return entries
  }

  const append: OutboxJournal['append'] = async (seq, payload) => {
    if (!isSeq(seq)) {
      return fail(`append: seq 必须是 >= 1 的整数（收到 ${String(seq)}）`)
    }
    if (typeof payload !== 'object' || payload === null) {
      return fail('append: payload 不是对象')
    }
    if (typeof payload.text !== 'string') {
      return fail('append: payload.text 不是字符串')
    }
    if (typeof payload.at !== 'number' || !Number.isFinite(payload.at)) {
      return fail('append: payload.at 不是有限数')
    }
    const entries = await readEntries()
    const checksum = await deps.checksum(
      bodyText({ seq, messageId, text: payload.text, at: payload.at })
    )
    const existing = entries.find((entry) => entry.seq === seq)
    if (existing) {
      if (existing.checksum !== checksum) {
        // 同号不同内容：不是重试，是两段不同的正文抢一个序号。写下去就是静默覆盖，必须拒绝。
        return fail(`append: seq-conflict:${seq}`)
      }
      return { kind: 'duplicate', entry: existing }
    }
    const lastSeq = entries.length === 0 ? 0 : (entries[entries.length - 1] as OutboxEntry).seq
    if (seq < lastSeq + 1) {
      return fail(`append: seq-regress:${seq}（已有更大的 ${lastSeq}）`)
    }
    if (seq > lastSeq + 1) {
      return fail(`append: seq-gap:${seq}（上一条是 ${lastSeq}，缺号说明上次没落盘）`)
    }
    const entry: OutboxEntry = { seq, messageId, text: payload.text, at: payload.at, checksum }
    await deps.store.write(key, serialize(messageId, [...entries, entry]))
    return { kind: 'appended', entry }
  }

  const replay: OutboxJournal['replay'] = async (fromSeq = 1) => {
    if (!isSeq(fromSeq) && fromSeq !== 0) {
      return fail(`replay: fromSeq 必须是 >= 0 的整数（收到 ${String(fromSeq)}）`)
    }
    const entries = await readEntries()
    return entries.filter((entry) => entry.seq >= fromSeq)
  }

  const truncateCommitted: OutboxJournal['truncateCommitted'] = async () => {
    const entries = await readEntries()
    // 保留文件头：文件仍存在、仍是本 schema 的空 journal，下次 append 直接续写。
    await deps.store.write(key, serialize(messageId, []))
    return { removed: entries.length }
  }

  const commitWith: OutboxJournal['commitWith'] = async (runFinalWrite) => {
    if (typeof runFinalWrite !== 'function') {
      return fail('commitWith: 缺少主记录写入函数')
    }
    return deps.transaction(async () => {
      // 顺序不可换：先主记录、后清检查点。反过来的话，崩在中间就是「正文只剩检查点也被清了」。
      await runFinalWrite()
      return truncateCommitted()
    })
  }

  return { messageId, append, replay, truncateCommitted, commitWith }
}
