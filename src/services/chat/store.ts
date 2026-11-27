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
  type StreamWaitPorts,
} from './orchestrators/streamOrchestrator.js'
import { LIMITS } from '../limits.js'
import { createDraftSlice } from './slices/draftSlice.js'
import { createMessagesSlice } from './slices/messagesSlice.js'
import { createChatRuntime } from './slices/runtime.js'
import { createSessionsSlice, sessionsInitialState } from './slices/sessionsSlice.js'
import { settingsSlice } from './slices/settingsSlice.js'
import type { ChatDiagnostics, HistoryImportSummary, ChatState } from './slices/types.js'
import { createWaitHints, roundFiles } from './slices/waitHints.js'
import type { SessionRepositoryWithFiles } from './storage/sessionRepository.js'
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
})

/** 重试判定（上限与可重试分类已注入；`tests/unit/chat-retry-retryable.test.mjs` 直接驱动它） */
export const decideStreamRetry = stream.decideStreamRetry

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
