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
 *  5. **追加是增量写，但不是「少验一遍」**（W13-01 C）：每行正文的 checksum 口径一字未改，
 *     文件格式（v1 JSONL）也一字未改；额外维护一份**旁路索引**（`…index.json`）记
 *     「整份文件的摘要与长度 + 每行的位置与 checksum」。
 *     追加时不再解析全文件、不再逐行重算历史摘要、不再重新序列化历史行（这三件事叠起来
 *     才是 O(C²·L̄) 的真正来源），改为：整份文件摘要 + 长度与索引一致 ⇒ 帧表直接复用。
 *     完整性口径**一点没松**：整份文件摘要仍然要对上（任何一处被改都能发现），对不上就回落
 *     「解析全文件 + 逐行重算」并重建索引（失败关闭）。「读回来的 journal 与写入时一致」
 *     依旧由两条互补口径同时给出：追加时的整份摘要、读路径（replay / truncate）的逐行重算。
 *
 * 已知成本上界（写在这里，免得下次又当成 bug 查）：`write` 是**整文件原子替换**语义，
 * 所以每次追加仍要写下整份 journal，整体仍是 O(C²) 的字节搬运（每次只多一行内容，
 * 但落盘的是整份）。要再降一个量级，得给 `OutboxStore` 加「尾部追加」能力
 * （append(key, tail)，同时把「整份摘要校验」换成「末行绑定」），那是接口变更 + 真机存储适配，
 * 本 WP 不动（见 W13-01 报告的未覆盖项 / follow-up）。
 *
 * 时间不在这里取：`at` 由调用方传入（本文件不读时钟，也没有定时器/随机）。
 */

/** 磁盘格式版本。**加字段/改字段顺序都必须升它**：v1 的校验和绑定字段顺序。 */
export const OUTBOX_SCHEMA_VERSION = 1

/** 文件头里的类型标记，防止把别的 JSONL（例如迁移 journal）误当成本文件读。 */
export const OUTBOX_KIND = 'stream-outbox'

/** 旁路索引的类型标记（与 journal 文件分开一个键，格式各自独立演进）。 */
export const OUTBOX_INDEX_KIND = 'stream-outbox-index'

/** 旁路索引的格式版本。改帧表结构必须升它（升了只是让旧索引不被信任，会回落全量核验）。 */
export const OUTBOX_INDEX_SCHEMA_VERSION = 1

/** 旁路索引的键：与 `outboxKey` 一一对应，只是扩展名不同。 */
export const outboxIndexKey = (messageId: string): string => `stream-outbox/${messageId}.index.json`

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

/** 索引里的一条「帧」：某一行在文件文本里的位置 + 它自己的 checksum（重放时可以只切这一行）。 */
export type OutboxFrame = {
  readonly seq: number
  readonly checksum: string
  /** 该行在文件文本里的起止**字符**偏移（含起、不含止）。 */
  readonly start: number
  readonly end: number
}

/**
 * 旁路索引（`stream-outbox/<messageId>.index.json`）。**不是第二份真相**：
 * 它是「上次写完时文件长这样」的见证 —— `fileSha256` / `fileBytes` 必须与读回来的整份文件
 * 逐字一致，才允许走快路径；对不上就整体回落全量核验（失败关闭）。
 */
type OutboxIndex = {
  readonly kind: typeof OUTBOX_INDEX_KIND
  readonly schemaVersion: number
  readonly messageId: string
  readonly fileSha256: string
  readonly fileBytes: number
  readonly count: number
  readonly lastSeq: number
  readonly frames: readonly OutboxFrame[]
}

/**
 * 严格解析。**读不懂就是损坏**：不猜字段、不跳过坏行、不返回部分结果。
 * 少读一条检查点会让恢复出来的正文静默变短，而用户看到的是「保存了 1200 字」——
 * 那比报错更糟。
 *
 * 同时产出每行的位置与 checksum（帧表）：追加时靠它判断重复 / 缺口，重放时靠它切片。
 */
const parseFile = (text: string, messageId: string): { entries: OutboxEntry[]; frames: OutboxFrame[] } => {
  const entries: OutboxEntry[] = []
  const frames: OutboxFrame[] = []
  let header: unknown
  let headerSeen = false
  let lastSeq = 0
  let cursor = 0
  let lineNumber = 0
  for (const line of text.split('\n')) {
    const start = cursor
    cursor = start + line.length + 1
    lineNumber += 1
    if (line.trim().length === 0) {
      continue
    }
    if (!headerSeen) {
      header = parseLine(line, lineNumber)
      headerSeen = true
      continue
    }
    const raw = parseLine(line, lineNumber)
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
      return fail(`entry-invalid:${lineNumber}`)
    }
    if (raw.seq <= lastSeq) {
      return fail(`entry-seq-not-increasing:${lineNumber}`)
    }
    lastSeq = raw.seq
    entries.push({ seq: raw.seq, messageId: raw.messageId, text: raw.text, at: raw.at, checksum: raw.checksum })
    frames.push({ seq: raw.seq, checksum: raw.checksum, start, end: start + line.length })
  }
  if (!headerSeen) {
    return fail('empty-file')
  }
  if (!isRecord(header) || header.kind !== OUTBOX_KIND) {
    return fail('header-kind')
  }
  if (header.schemaVersion !== OUTBOX_SCHEMA_VERSION || header.messageId !== messageId) {
    return fail('header-mismatch')
  }
  return { entries, frames }
}

/** 按帧切出一行并还原成条目（只解析这一行，不碰其余行）。 */
const entryAtFrame = (text: string, frame: OutboxFrame, messageId: string): OutboxEntry => {
  const raw = parseLine(text.slice(frame.start, frame.end), frame.seq)
  if (
    !isRecord(raw) ||
    raw.seq !== frame.seq ||
    raw.messageId !== messageId ||
    typeof raw.text !== 'string' ||
    typeof raw.at !== 'number' ||
    !Number.isFinite(raw.at) ||
    raw.checksum !== frame.checksum
  ) {
    return fail(`frame-mismatch:${frame.seq}`)
  }
  return { seq: frame.seq, messageId, text: raw.text, at: raw.at, checksum: frame.checksum }
}

/**
 * 严格解析旁路索引。**读不懂就当没有**（返回 `undefined`）：索引只是加速器，
 * 不可信时回落全量核验是安全方向；而「跳过校验」不是，所以这里绝不返回半份帧表。
 */
const parseIndex = (text: string, messageId: string): OutboxIndex | undefined => {
  let raw: unknown
  try {
    raw = JSON.parse(text) as unknown
  } catch {
    return undefined
  }
  if (!isRecord(raw) || raw.kind !== OUTBOX_INDEX_KIND || raw.schemaVersion !== OUTBOX_INDEX_SCHEMA_VERSION) {
    return undefined
  }
  if (raw.messageId !== messageId || typeof raw.fileSha256 !== 'string' || typeof raw.fileBytes !== 'number') {
    return undefined
  }
  if (typeof raw.count !== 'number' || typeof raw.lastSeq !== 'number' || !Array.isArray(raw.frames)) {
    return undefined
  }
  const frames: OutboxFrame[] = []
  for (const item of raw.frames) {
    if (
      !isRecord(item) ||
      !isSeq(item.seq) ||
      typeof item.checksum !== 'string' ||
      typeof item.start !== 'number' ||
      typeof item.end !== 'number'
    ) {
      return undefined
    }
    frames.push({ seq: item.seq, checksum: item.checksum, start: item.start, end: item.end })
  }
  if (frames.length !== raw.count) {
    return undefined
  }
  const expectedLast = frames.length === 0 ? 0 : (frames[frames.length - 1] as OutboxFrame).seq
  if (raw.lastSeq !== expectedLast) {
    return undefined
  }
  return {
    kind: OUTBOX_INDEX_KIND,
    schemaVersion: OUTBOX_INDEX_SCHEMA_VERSION,
    messageId,
    fileSha256: raw.fileSha256,
    fileBytes: raw.fileBytes,
    count: raw.count,
    lastSeq: raw.lastSeq,
    frames,
  }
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
  const indexKey = outboxIndexKey(messageId)

  /** 全量核验（慢路径）：解析整份文件 + 逐行重算 checksum。任何一处对不上就抛（失败关闭）。 */
  const verifyFile = async (text: string): Promise<{ entries: OutboxEntry[]; frames: OutboxFrame[] }> => {
    const parsed = parseFile(text, messageId)
    for (const entry of parsed.entries) {
      const expected = await deps.checksum(bodyText(entry))
      if (expected !== entry.checksum) {
        throw new Error(`outbox-journal: checksum-mismatch:${entry.seq}`)
      }
    }
    return parsed
  }

  const readIndex = async (): Promise<OutboxIndex | undefined> => {
    const text = await deps.store.read(indexKey)
    return text === undefined ? undefined : parseIndex(text, messageId)
  }

  /** 索引是否**正好**描述这份文件：长度 + 整份摘要都对上才可信（`digest` 可省掉一次重复计算）。 */
  const indexMatches = async (index: OutboxIndex | undefined, text: string, digest?: string): Promise<boolean> =>
    index !== undefined &&
    index.fileBytes === text.length &&
    index.fileSha256 === (digest ?? (await deps.checksum(text)))

  const writeIndex = async (text: string, frames: readonly OutboxFrame[], digest?: string): Promise<OutboxIndex> => {
    const index: OutboxIndex = {
      kind: OUTBOX_INDEX_KIND,
      schemaVersion: OUTBOX_INDEX_SCHEMA_VERSION,
      messageId,
      fileSha256: digest ?? (await deps.checksum(text)),
      fileBytes: text.length,
      count: frames.length,
      lastSeq: frames.length === 0 ? 0 : (frames[frames.length - 1] as OutboxFrame).seq,
      frames,
    }
    await deps.store.write(indexKey, JSON.stringify(index))
    return index
  }

  /**
   * 取「当前文件文本 + 每行帧」。两条路殊途同归，都回答同一个问题：
   * **读回来的内容与写入时是否一致**。
   *  · 快路径（追加用）：索引里的整份摘要 + 长度与现在读到的完全一致 ⇒ 文件正是上次写完的那份，
   *    帧表直接复用（不解析、不逐行重算、不重新序列化）；
   *  · 慢路径（索引缺失 / 崩在两次写之间 / 文件被改过）：解析全文件 + 逐行重算并重建索引。
   */
  const loadState = async (): Promise<{ text: string; frames: readonly OutboxFrame[] }> => {
    const text = await deps.store.read(key)
    if (text === undefined) {
      // 还没有 journal 文件：文件头的空 journal 就是基准（写入时整份落地，不依赖磁盘上有什么）。
      return { text: `${headerText(messageId)}\n`, frames: [] }
    }
    const index = await readIndex()
    if (await indexMatches(index, text)) {
      return { text, frames: (index as OutboxIndex).frames }
    }
    const parsed = await verifyFile(text)
    await writeIndex(text, parsed.frames)
    return { text, frames: parsed.frames }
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
    const state = await loadState()
    const checksum = await deps.checksum(
      bodyText({ seq, messageId, text: payload.text, at: payload.at })
    )
    const existing = state.frames.find((frame) => frame.seq === seq)
    if (existing !== undefined) {
      if (existing.checksum !== checksum) {
        // 同号不同内容：不是重试，是两段不同的正文抢一个序号。写下去就是静默覆盖，必须拒绝。
        return fail(`append: seq-conflict:${seq}`)
      }
      // 幂等命中：只切出那一行还回去（不重算全表摘要，也不重写文件）。
      return { kind: 'duplicate', entry: entryAtFrame(state.text, existing, messageId) }
    }
    const lastSeq = state.frames.length === 0 ? 0 : (state.frames[state.frames.length - 1] as OutboxFrame).seq
    if (seq < lastSeq + 1) {
      return fail(`append: seq-regress:${seq}（已有更大的 ${lastSeq}）`)
    }
    if (seq > lastSeq + 1) {
      return fail(`append: seq-gap:${seq}（上一条是 ${lastSeq}，缺号说明上次没落盘）`)
    }
    const entry: OutboxEntry = { seq, messageId, text: payload.text, at: payload.at, checksum }
    const line = lineText(entry)
    // 增量追加：老行一个字都不重写、不重新序列化，只在末尾接一行。
    const text = `${state.text}${line}\n`
    const digest = await deps.checksum(text)
    // 顺序：先正文行、后索引。反过来的话，崩在中间会留下「索引指着一份还不存在的文件」；
    // 这个方向崩，下次只是因为摘要对不上而回落全量核验 —— 偏安全的一侧。
    await deps.store.write(key, text)
    await writeIndex(
      text,
      [...state.frames, { seq, checksum, start: state.text.length, end: state.text.length + line.length }],
      digest,
    )
    return { kind: 'appended', entry }
  }

  const replay: OutboxJournal['replay'] = async (fromSeq = 1) => {
    if (!isSeq(fromSeq) && fromSeq !== 0) {
      return fail(`replay: fromSeq 必须是 >= 0 的整数（收到 ${String(fromSeq)}）`)
    }
    const text = await deps.store.read(key)
    if (text === undefined) {
      return []
    }
    const parsed = parseFile(text, messageId)
    // 读路径**一律逐行重算**（与 W8-13 的口径逐字一致）：重放是「拿回正文」的那一步，
    // 它自己必须证明每一行的内容和写入时一致，不能拿索引的信用来替代。
    // 顺带把索引补齐/重建，让后续追加能走快路径。
    for (const entry of parsed.entries) {
      const expected = await deps.checksum(bodyText(entry))
      if (expected !== entry.checksum) {
        throw new Error(`outbox-journal: checksum-mismatch:${entry.seq}`)
      }
    }
    if (!(await indexMatches(await readIndex(), text, await deps.checksum(text)))) {
      await writeIndex(text, parsed.frames)
    }
    return parsed.entries.filter((entry) => entry.seq >= fromSeq)
  }

  const truncateCommitted: OutboxJournal['truncateCommitted'] = async () => {
    const text = await deps.store.read(key)
    let removed = 0
    if (text !== undefined) {
      const index = await readIndex()
      // 这里要「删掉几条」，先全量核验一遍再动手：清空是不可逆的，
      // 唯一该被清掉的是「已经提交进主记录的那几条」。
      if (await indexMatches(index, text)) {
        removed = (index as OutboxIndex).count
      } else {
        removed = (await verifyFile(text)).entries.length
      }
    }
    // 保留文件头：文件仍存在、仍是本 schema 的空 journal，下次 append 直接续写。
    const empty = serialize(messageId, [])
    await deps.store.write(key, empty)
    await writeIndex(empty, [])
    return { removed }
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
