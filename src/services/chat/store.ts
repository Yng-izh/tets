/**
 * 聊天 store 的组合根（W8-05 瘦身）。
 *
 * 拆分后的分工（本文件只剩「装配 + 对外兼容签名」）：
 *   - `slices/types.ts`       共享类型（ChatState / 导入摘要 / store 句柄形状）
 *   - `slices/runtime.ts`     共享运行时：会话缓存原语 + 跨域可变状态（世代号、待落盘集合…）
 *   - `slices/sessionsSlice.ts`  会话列表与当前会话（新建 / 选择 / 置顶 / 改名 / 删除 / 加载）
 *   - `slices/messagesSlice.ts`  消息树（追加回复 / 切版本 / 回写 serverId / 刷新请求快照）
 *   - `slices/draftSlice.ts`     草稿 → 待发送消息
 *   - `slices/settingsSlice.ts`  设置 / 模型 / 协议能力的读取口
 *   - `slices/waitHints.ts`      首字等待提示的控制器装配
 *   - `orchestrators/streamOrchestrator.ts`        请求生命周期（send / stop / 重生成 / 续写 / 补传 / 整条流）
 *   - `orchestrators/historyImportCoordinator.ts`  历史导入 / 合并的提交编排
 *
 * **对外契约一个字都没改**：`useChatStore.getState()` 的字段集合、本文件导出的每个名字与签名
 * 都与拆分前逐字一致（`tests/unit/w8-05-store-slices.test.mjs` 拿拆分前的清单做快照比对）。
 * 界面、`backup.ts` 与 30 多个用例都按这些名字读，改名或改形状就是对外行为变更。
 *
 * 装配顺序有讲究：运行时必须最先建立（切片都拿它当底座），会话切片再给导入编排器用；
 * 所有工厂都只是「建闭包」，真正干活发生在调用时，所以这里不存在初始化顺序的时序问题。
 */
import { create } from 'zustand'
import type { ChecksumFn, OutboxStore, TransactionRunner } from '../../infrastructure/storage/outboxJournal.js'
import {
  captureStateSnapshot,
  errorMeta,
  record,
  recordAction,
  recordError,
  recordEvent,
} from '../diagnostics/collector.js'
import { REASON } from '../diagnostics/reasons.js'
import { buildMeta } from '../diagnostics/fields.js'
import type { SessionDamageReporter } from './branches.js'
import * as db from './db.js'
import type { ImportMode } from './history/mergeSessions.js'
import { createHistoryImportCoordinator, PartialHistoryImportError } from './orchestrators/historyImportCoordinator.js'
import {
  createStreamOrchestrator,
  type StreamFirstTokenReporter,
  type StreamCheckpointPort,
  type StreamWaitPorts,
} from './orchestrators/streamOrchestrator.js'
import { LIMITS } from '../limits.js'
import { settleReply } from './reply.js'
import { utf8, webCryptoSha256 } from './protection/canonical.js'
import {
  RECOVERED_REPLY_STATUS,
  StreamCheckpointFailure,
  createStreamCheckpointWiring,
  type StreamCheckpointClock,
  type StreamCheckpointWiring,
} from './protection/streamCheckpointWiring.js'
import { createDraftSlice } from './slices/draftSlice.js'
import { createMessagesSlice } from './slices/messagesSlice.js'
import { createChatRuntime } from './slices/runtime.js'
import { createSessionsSlice, sessionsInitialState } from './slices/sessionsSlice.js'
import { settingsSlice } from './slices/settingsSlice.js'
import type { ChatDiagnostics, HistoryImportSummary, ChatState } from './slices/types.js'
import { createWaitHints, roundFiles } from './slices/waitHints.js'
import type { SessionRepositoryWithFiles } from './storage/sessionRepository.js'
import type { AssistantMessage, ReplyBlock, Session } from './types.js'
import { needsUpload } from './waitStage.js'

/**
 * 会话存储端口的装配点（P3-i）：store 里所有「读写会话 / 附件原件」的调用都经这一层，
 * 不再把 `chat/db.ts` 当 API 直接调用。默认实现就是 db.ts 模块本身
 * （`chat/sessionRepository.ts` 的 `DbModuleSatisfiesSessionRepository` 已在编译期钉住这件事），
 * 测试与后续 SQLite 适配器用 `configureSessionRepository()` 换掉即可，store 的行为不需要跟着改。
 *
 * 不在端口里的三类：`clearStaging` / `commitStaging` / `mergeStaging`（历史替换的暂存事务，
 * 还没有纳入 repository 合同）、`reportStorageError`（诊断上报，不属于存储语义）、
 * 以及几个只在导入路径里用的暂存写入口。
 */
let repository: SessionRepositoryWithFiles = db

/** 换掉会话存储实现（装配 / 测试用）；不影响 db.ts 自身。 */
export const configureSessionRepository = (next: SessionRepositoryWithFiles): void => {
  repository = next
}

/** 当前生效的会话存储实现（只读视图，便于自检与诊断）。 */
export const getSessionRepository = (): SessionRepositoryWithFiles => repository

/** 端口取值函数：切片每次调用时才取，`configureSessionRepository` 换实现后立即生效 */
const repositoryPort = () => repository

export type { HistoryImportResult, HistoryImportSummary } from './slices/types.js'
export type { StreamRetryDecision } from './orchestrators/streamOrchestrator.js'
export { PartialHistoryImportError }

/** 自动重试的最多次数（不含首次请求）：附件补传、断网、5xx、超时共用这一个上限 */
export const STREAM_RETRY_LIMIT = LIMITS.streamRetryLimit

/**
 * 对外状态。字段集合与拆分前逐字一致（切片各自的初始状态也在这里合成，
 * 因为「初始值」本身就是对外契约的一部分：`ready` / `activeId` 的初值被判空态与首屏依赖）。
 * `waitHints` 是首字等待提示：**不按秒写入**，秒数只活在叶子组件里。
 */
export const useChatStore = create<ChatState>(() => ({
  ...sessionsInitialState,
  streaming: {},
  importSkipped: [],
  importSummary: null,
  waitHints: {},
}))

const { getState: get, setState: set } = useChatStore

/** 共享运行时（会话缓存原语 + 跨域状态）：全仓只有这一份，切片之间共享同一批 Map */
const runtime = createChatRuntime({
  get,
  set,
  subscribe: (listener) => useChatStore.subscribe(listener),
  repository: repositoryPort,
  reportStorageError: db.reportStorageError,
})

/**
 * 诊断写入口：**只在这一处** import 采集器，再注入给切片与编排器。
 * 这样「哪个测试的采集器替身生效」仍由本文件的 import 深度决定，与拆分前完全一致
 * （详见 `slices/types.ts` 的 ChatDiagnostics）。
 */
const diagnostics: ChatDiagnostics = {
  record,
  recordEvent,
  recordAction,
  captureStateSnapshot,
  errorMeta,
}

/**
 * 首字耗时埋点（母单 #301 维度 1「发送 → 首字」关键链路）：写入口只在这里 —— `store.ts` 是
 * 唯一 import 采集器的文件（见上面 `diagnostics` 的说明），编排器只说「首字到了、从点发送
 * 到现在花了多少毫秒」，字段拼装与 `recordEvent` 都留在装配处。
 *
 * `durationMs` 必须是**真实差值**（点发送 → 首个 token 到达，编排器在首字那一刻现算）。
 * 绝不写 0 或常量：一个恒等的耗时字段比没有更糟 —— 它让「首字慢」永远查不出来，却看起来有数据。
 */
const reportFirstToken: StreamFirstTokenReporter = (report) => {
  const timing = report.timing
  recordEvent('chat_first_token', `first token in ${report.durationMs}ms`, {
    ...buildMeta({
      flow: 'chat',
      stage: 'chat.stream',
      attempt: report.attempt,
      status: 'ok',
      endpointKey: report.endpointKey,
      durationMs: report.durationMs,
      ...(timing.prepMs === null ? {} : { prepMs: timing.prepMs }),
      ...(timing.ttfbMs === null ? {} : { ttfbMs: timing.ttfbMs }),
      ...(timing.firstTokenMs === null ? {} : { firstTokenMs: timing.firstTokenMs }),
      chunks: timing.chunks,
    }),
    model: report.model,
  })
}

const { armWaitHints, setWaitStage, clearWaitHints } = createWaitHints(set)
/**
 * 等待提示的阶段端口。阶段名与挂表调用留在这里（而不是编排器里）：
 * 分档规则在 `pure/streamNotice.ts`，定时器在 `slices/waitHints.ts`，装配只此一处；
 * 编排器只说「现在进入哪个阶段」，不认识 `WaitStage` 的取值表。
 */
const streamWait: StreamWaitPorts = {
  arm: (sessionId, startedAt) => armWaitHints(sessionId, startedAt),
  preparing: (sessionId, request) =>
    setWaitStage(sessionId, needsUpload(roundFiles(request)) ? 'uploading' : 'preparing'),
  connecting: (sessionId) => setWaitStage(sessionId, 'connecting'),
  awaitingFirstToken: (sessionId) => setWaitStage(sessionId, 'awaitingFirstToken'),
  thinking: (sessionId) => setWaitStage(sessionId, 'thinking'),
  retrying: (sessionId, retry) => setWaitStage(sessionId, 'retrying', retry),
  clear: (sessionId) => clearWaitHints(sessionId),
}

/**
 * 读到损坏数据时记一条诊断（issue #28）：只记字段 / 动作 / 条数，**不记正文**。
 * stage 固定 session.normalize，便于在日志里和会话加载失败区分开。
 * 放在装配处（而不是切片里）是为了让采集器的引用只出现在本文件的深度上：
 * 切片对 `../../diagnostics/collector.js` 的引用会撞上既有用例按说明符精确匹配的替身。
 */
const reportSessionDamage: SessionDamageReporter = (damage) => {
  const first = damage[0]
  recordError('session data repaired', {
    stage: 'session.normalize',
    // 取值来自 reasons.ts 的字典（#301 维度 3），不是就地写的裸字符串
    reason: REASON.corruptStorage,
    'damage.count': damage.length,
    'damage.fields': Array.from(new Set(damage.map((item) => `${item.field}:${item.action}`)))
      .sort()
      .join(','),
    ...(first === undefined ? {} : { 'damage.firstField': `${first.field}:${first.action}` }),
    ...(first?.received === undefined ? {} : { 'damage.received': first.received }),
    ...(first?.dropped === undefined ? {} : { 'damage.dropped': first.dropped }),
    ...(first?.messageId === undefined ? {} : { 'damage.messageId': first.messageId }),
  })
}

const sessions = createSessionsSlice({
  get,
  set,
  runtime,
  repository: repositoryPort,
  reportStorageError: db.reportStorageError,
  reportSessionDamage,
  diagnostics,
})

const messages = createMessagesSlice({ runtime })
const drafts = createDraftSlice({ runtime })

// ── L2 流式检查点的接线（W10-03 / 09 §5.4 / A19 / B02）────────────────────────────────
//
// 最后一跳：把 W9-02 的接线模块真正装进组合根（此前它只在测试里被调用，生产一律「不落检查点」）。
// 装配面只有这里一处，编排器只认一个端口；判定（1 秒 / 4 KiB）与 journal（序号 / 校验和 / 重放）
// 都在各自模块里，本文件不重复实现其中任何一条。
//
// 依赖全部注入（`configureStreamCheckpoint` 可整体换掉）：时钟、outbox 文本存储、校验和、
// 可选的**真**事务。组合根只提供一处生产默认：Web Storage 单键文本存储（`setItem` 是原子替换 /
// 整键覆盖，与 `db.ts` 里迁移 journal 的 `migrationTextStore` 同一口径）+ SHA-256 + `Date.now`。
//
// **事务边界说清楚，不许冒充**：主记录在 IDB（`sessions`），outbox 正文在文本存储里，两者没有
// 共同的提交边界，所以这里给的不是原子回滚，而是「写前意图 + 严格顺序 + 恢复侧失败关闭」：
//   ① 提交前先把一条意图（哪条消息、什么时候）原子写进 outbox 存储；
//   ② 再跑真正的提交（`journal.commitWith` 保证「先主记录、后清检查点」）；
//   ③ 提交成功才清意图。中途崩了意图还在 —— 下次启动的 `recoverInterruptedCheckpoints()`
//      看到它就**跳过该消息、拒绝声称「已保存 N 字」**（那一刻主记录可能已经写成 done，
//      再按中断态覆盖回去就是把已完成说成半截）。
// 装配处若提供了真事务（例如后续把 outbox 挪进 IDB 后的单库事务），会被原样套在里面执行。
// 绝不写 `async (run) => run()`：那种 runner 只是把「没有事务」写成「有事务」。

/** 检查点正文在存储里的键前缀（journal 自己的键是 `stream-outbox/<messageId>.jsonl`） */
const CHECKPOINT_KEY_PREFIX = 'chat-demo:l2:'
const CHECKPOINT_JOURNAL_PREFIX = 'stream-outbox/'
const CHECKPOINT_JOURNAL_SUFFIX = '.jsonl'
const CHECKPOINT_INTENT_PREFIX = 'stream-outbox-intent/'
const CHECKPOINT_INTENT_SUFFIX = '.json'

/**
 * 检查点装配依赖：时钟 / 存储 / 校验和必填，`transaction` 可省（省 = 用下面的提交守卫，
 * 依旧不是 `run => run()`）。`listPendingMessageIds` 只给启动恢复用，缺省 = 扫 Web Storage 的
 * journal 键；注入别的存储时必须一并注入它，否则恢复按失败关闭处理（`recovery.read` 抛错）。
 */
export type StreamCheckpointDeps = {
  readonly clock: StreamCheckpointClock
  readonly store: OutboxStore
  readonly checksum: ChecksumFn
  readonly transaction?: TransactionRunner
  readonly listPendingMessageIds?: () => Promise<readonly string[]>
}

/** 生产默认的 outbox 文本存储：单键覆盖，写成功即整份生效（不允许半截文件） */
const webStorageOutbox: OutboxStore = {
  read: async (key) => {
    const value = globalThis.localStorage.getItem(CHECKPOINT_KEY_PREFIX + key)
    return value === null ? undefined : value
  },
  write: async (key, text) => {
    globalThis.localStorage.setItem(CHECKPOINT_KEY_PREFIX + key, text)
  },
}

/**
 * 生产默认校验和：`sha256:<hex>`，与 `db.ts` 的迁移 journal 同一算法来源（`canonical.ts`）。
 *
 * 取不到 WebCrypto 时**抛错**而不是退化成本地弱哈希：写与核验必须是同一个实现，
 * 换算法的后果是「旧检查点一律判成损坏」（恢复报错）或「坏行判成好行」（少报正文）。
 * 亮红灯比悄悄换算法好 —— 这一条与 `03 §2.2` 的失败关闭同源。
 */
const checkpointChecksum: ChecksumFn = async (text) => `sha256:${await webCryptoSha256(utf8(text))}`

const checkpointIntentKey = (messageId: string): string =>
  `${CHECKPOINT_INTENT_PREFIX}${messageId}${CHECKPOINT_INTENT_SUFFIX}`

/**
 * 提交守卫（生产默认的事务 runner）。合同与 `TransactionRunner` 一致，但**保证的只是它真能保证的东西**：
 * 意图先落盘 → 跑提交 → 清意图。`run` 抛错时意图故意留着（恢复侧据此拒绝声称已保存）。
 */
const guardedTransaction =
  (deps: StreamCheckpointDeps, messageId: string): TransactionRunner =>
  async (run) => {
    const key = checkpointIntentKey(messageId)
    await deps.store.write(key, JSON.stringify({ messageId, at: deps.clock.now() }))
    const result = deps.transaction === undefined ? await run() : await deps.transaction(run)
    // 提交走完了才清意图：清不掉就抛（说不清提交是否完成，不许当成功）
    await deps.store.write(key, '')
    return result
  }

/** 盘上有没有「上一次提交没走完」的意图：只有空串 / 读不到才算没有 */
const hasCommitIntent = async (deps: StreamCheckpointDeps, messageId: string): Promise<boolean> => {
  const raw = await deps.store.read(checkpointIntentKey(messageId))
  return typeof raw === 'string' && raw !== ''
}

/** 生产默认的「可能有未提交检查点」枚举：扫文本存储里本应用前缀下的 journal 键 */
const webStorageJournalMessageIds = async (): Promise<readonly string[]> => {
  const storage = globalThis.localStorage
  const prefix = CHECKPOINT_KEY_PREFIX + CHECKPOINT_JOURNAL_PREFIX
  const ids: string[] = []
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (
      typeof key !== 'string' ||
      !key.startsWith(prefix) ||
      !key.endsWith(CHECKPOINT_JOURNAL_SUFFIX)
    ) {
      continue
    }
    const id = key.slice(prefix.length, key.length - CHECKPOINT_JOURNAL_SUFFIX.length)
    if (id !== '') {
      ids.push(id)
    }
  }
  // 排序只为让恢复顺序确定（同一个启动跑两次结果一致），不代表优先级
  return ids.sort()
}

const productionCheckpointDeps: StreamCheckpointDeps = {
  clock: { now: () => Date.now() },
  store: webStorageOutbox,
  checksum: checkpointChecksum,
  listPendingMessageIds: webStorageJournalMessageIds,
}

/**
 * 当前生效的检查点装配依赖。默认就是上面那份生产实现；`configureStreamCheckpoint(null)`
 * 表示**整条链路不接**（不落盘、不声称已保存），`open` 会返回 null 让编排器走「没有检查点」那条路。
 */
let checkpointDeps: StreamCheckpointDeps | null = productionCheckpointDeps

/** 换掉检查点装配依赖（测试 / 后续 outbox 进 IDB 时用）；传 null = 整条链路关掉 */
export const configureStreamCheckpoint = (next: StreamCheckpointDeps | null): void => {
  checkpointDeps = next
}

/** 当前生效的检查点装配依赖（只读视图，便于自检与诊断） */
export const getStreamCheckpointDeps = (): StreamCheckpointDeps | null => checkpointDeps

const requireCheckpointDeps = (): StreamCheckpointDeps => {
  if (checkpointDeps === null) {
    throw new StreamCheckpointFailure('检查点未接线：装配处已关闭检查点')
  }
  return checkpointDeps
}

/** 一轮 / 一次恢复的接线实例：事务按消息绑定（意图键要能落到具体那条消息上） */
const checkpointWiringFor = (messageId: string): StreamCheckpointWiring => {
  const deps = requireCheckpointDeps()
  return createStreamCheckpointWiring({
    clock: deps.clock,
    store: deps.store,
    checksum: deps.checksum,
    transaction: guardedTransaction(deps, messageId),
    ...(deps.listPendingMessageIds === undefined
      ? {}
      : { listPendingMessageIds: deps.listPendingMessageIds }),
  })
}

/** 恢复的读路径不需要事务：真有人从这条接线走到 `commitWith` 就红，不许拿「没有事务」冒充已提交 */
const noTransaction: TransactionRunner = async () => {
  throw new StreamCheckpointFailure('恢复读路径不接受提交：缺少真实事务边界')
}

/**
 * 编排器拿的端口：一轮一个句柄。装配处关掉检查点时返回 null（编排器据此整轮不做检查点），
 * 这是「不落盘也不声称已保存」的唯一开关。
 */
const checkpointPorts: StreamCheckpointPort = {
  open: ({ messageId }) =>
    checkpointDeps === null ? null : checkpointWiringFor(messageId).ports.open({ messageId }),
}

const stream = createStreamOrchestrator({
  get,
  set,
  runtime,
  messages,
  drafts,
  settings: settingsSlice,
  wait: streamWait,
  repository: repositoryPort,
  diagnostics,
  firstToken: reportFirstToken,
  retry: { limit: STREAM_RETRY_LIMIT, baseDelayMs: LIMITS.retryBaseDelayMs },
  // L2 流式检查点（W10-03）：上面那块装配出来的端口，一轮一个句柄
  checkpoint: checkpointPorts,
})

/** 重试判定（上限与可重试分类已注入；`tests/unit/chat-retry-retryable.test.mjs` 直接驱动它） */
export const decideStreamRetry = stream.decideStreamRetry

/**
 * 启动恢复读到的一条：`replyStatus` 恒为 `stopped`（A19：恢复出来的正文一律是中断态），
 * `savedChars` 只认盘上那条检查点的字数（不认内存、不补估）。
 */
export type RecoveredCheckpoint = {
  readonly messageId: string
  readonly sessionId: string
  readonly replyStatus: typeof RECOVERED_REPLY_STATUS
  readonly savedChars: number
  readonly savedSeq: number
  readonly savedAt: number
}

/** 消息 id → 它所在的会话（恢复要写回主记录，而检查点里只存了消息 id） */
const locateSessionOfMessage = async (
  messageId: string
): Promise<{ readonly sessionId: string; readonly session: Session } | undefined> => {
  const summaries = await repositoryPort().loadSessionSummaries()
  for (const summary of summaries) {
    const session = await repositoryPort().loadSession(summary.id)
    if (session?.messages.some((message) => message.id === messageId)) {
      return { sessionId: summary.id, session }
    }
  }
  return undefined
}

/**
 * 启动恢复（W10-03，09 §5.4）：读未提交的 outbox 检查点，把消息恢复成中断态并写回主记录。
 *
 * 供 bootstrap 在 `initChat()` 之前/之后调用（调用点不在本 WP 的写入范围）。四条口径：
 *   ① `replyStatus` 恒为 `stopped` —— 恢复出来的正文没有终态，A19 的违约形态就是把这里写成 done；
 *   ② 字数**只认盘上那条**（`savedChars` 来自 `recovery.read()` 的 notice），一个字都不补估；
 *   ③ 写主记录与清检查点走同一个提交守卫：主记录写不进去，检查点就保留，下一轮启动还能再说一次；
 *   ④ 恢复不出来的（提交意图没走完 / 消息已不在 / 盘上一个字都没有）**跳过并如实记 error 诊断**，
 *      不进返回值 —— 不伪造终态、不声称「已保存」。
 */
export const recoverInterruptedCheckpoints = async (): Promise<readonly RecoveredCheckpoint[]> => {
  if (checkpointDeps === null) {
    // 整条链路没接：本进程不可能留下检查点，如实返回空，不声称任何「已保存」
    return []
  }
  const deps = checkpointDeps
  const pending = await createStreamCheckpointWiring({
    clock: deps.clock,
    store: deps.store,
    checksum: deps.checksum,
    transaction: noTransaction,
    ...(deps.listPendingMessageIds === undefined
      ? {}
      : { listPendingMessageIds: deps.listPendingMessageIds }),
  }).recovery.read()
  const restored: RecoveredCheckpoint[] = []
  for (const item of pending) {
    if (await hasCommitIntent(deps, item.messageId)) {
      // 上一次「写主记录 + 清检查点」没有走完：那时主记录可能已经是 done，按中断态覆盖回去就是说谎
      record('chat_send', 'error', 'stream checkpoint recovery skipped', {
        reason: 'commit-intent-unfinished',
        'checkpoint.messageId': item.messageId,
        'checkpoint.savedChars': item.savedChars,
      })
      continue
    }
    if (item.savedChars <= 0) {
      // 盘上没有一个可展示的字：没有可恢复的内容，也就不声称「已保存 0 字」
      continue
    }
    const located = await locateSessionOfMessage(item.messageId)
    const message = located?.session.messages.find((entry) => entry.id === item.messageId)
    if (!located || message === undefined || message.role !== 'assistant') {
      record('chat_send', 'error', 'stream checkpoint recovery skipped', {
        reason: located === undefined ? 'message-not-found' : 'message-not-assistant',
        'checkpoint.messageId': item.messageId,
        'checkpoint.savedChars': item.savedChars,
      })
      continue
    }
    // 思考块原样保留（它们从来没进检查点，删掉只会丢得更多），正文换成盘上那条
    const blocks: ReplyBlock[] = [
      ...message.blocks.filter((block) => block.type !== 'text'),
      { type: 'text', text: item.text },
    ]
    const recovered: AssistantMessage = settleReply(
      { ...message, blocks },
      'stopped',
      item.savedAt
    )
    const next: Session = {
      ...located.session,
      messages: located.session.messages.map((entry) =>
        entry.id === recovered.id ? recovered : entry
      ),
    }
    await createStreamCheckpointWiring({
      clock: deps.clock,
      store: deps.store,
      checksum: deps.checksum,
      transaction: guardedTransaction(deps, item.messageId),
    }).recovery.clear(item.messageId, async () => {
      await repositoryPort().saveSession(next, runtime.pendingFiles.get(located.sessionId))
    })
    // 已加载进缓存的会话也要跟着变成中断态，否则界面继续显示「流式中」
    runtime.updateReply(located.sessionId, recovered)
    record('chat_send', 'info', 'stream checkpoint recovered', {
      'checkpoint.status': item.status,
      'checkpoint.replyStatus': item.replyStatus,
      'checkpoint.savedChars': item.savedChars,
      'checkpoint.seq': item.savedSeq,
    })
    restored.push({
      messageId: item.messageId,
      sessionId: located.sessionId,
      replyStatus: item.replyStatus,
      savedChars: item.savedChars,
      savedSeq: item.savedSeq,
      savedAt: item.savedAt,
    })
  }
  return restored
}

const history = createHistoryImportCoordinator({
  get,
  set,
  runtime,
  sessions,
  repository: repositoryPort,
  storage: db,
  diagnostics,
})

// ── 对外签名（与拆分前逐一对应，名字 / 参数 / 返回类型都不改）────────────────────────

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = runtime.bindChatPersistence

export const retrySaveSessions = runtime.retrySaveSessions

export const initChat = sessions.initChat

export const newChat = sessions.newChat

export const selectSession = sessions.selectSession

export const pinSession = sessions.pinSession

export const renameSession = sessions.renameSession

/** 删除会话；失败返回 false（界面据此弹 toast），不抛错 */
export const removeSession = sessions.removeSession

/** 侧栏分组视图：今天 / 昨天 / 7 天内 / 30 天内 / 按月（规则在 `pureSessions.ts`） */
export const groupedSessions = sessions.groupedSessions

export const sendMessage = stream.sendMessage

export const stopReply = stream.stopReply

export const regenerateReply = stream.regenerateReply

export const editMessage = stream.editMessage

export const continueReply = stream.continueReply

export const retryUpload = stream.retryUpload

export const selectMessageVersion = messages.selectMessageVersion

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录（语义见编排器内的详细说明）。
 * 返回写入的会话数；**不传 guard 直接拒绝**（快照守卫必填，失败关闭）。
 */
export const replaceHistory = (
  write: () => Promise<unknown>,
  guardOverwrite: <T>(run: () => Promise<T>) => Promise<T>
): Promise<number> => history.replaceHistory(write, guardOverwrite)

/**
 * 历史导入（整包替换 / 合并 / 跳过）：只在提交这一步按 mode 分叉，解析与暂存共用一条路径。
 * `guardOverwrite` 是提交前的快照保护点（`protection/guard.ts`），必填——
 * 漏传在进入占锁之前就抛 `TypeError`，不退化成无保护覆盖。
 */
export const importHistoryInto = (
  write: () => Promise<unknown>,
  mode: ImportMode = 'overwrite',
  guardOverwrite: <T>(run: () => Promise<T>) => Promise<T>
): Promise<HistoryImportSummary> => history.importHistoryInto(write, mode, guardOverwrite)
