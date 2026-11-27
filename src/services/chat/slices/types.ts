/**
 * 聊天 store 拆分后的共享类型（W8-05）。
 *
 * 为什么单独一个文件：`store.ts` 拆成「域切片 + 编排器」之后，`ChatState`、对外导出的事件载荷
 * （导入结果摘要 / 跳过清单）和 store 句柄的形状会被 5 个以上模块同时引用。把类型放在最底层的
 * 这个文件里，依赖方向只有「切片 → types」，不会出现 `types → 切片 → types` 的环
 * （`scripts/check-architecture.mjs` 的 ARCH-CYCLE 连 type-only 边也算，环会直接红）。
 *
 * 这里**只有类型**：没有任何运行时代码，也没有对 zustand / IndexedDB 的依赖。
 */
import type {
  captureStateSnapshot,
  errorMeta,
  record,
  recordAction,
  recordEvent,
} from '../../diagnostics/collector.js'
import type { ImportMode } from '../history/mergeSessions.js'
import type { ImportSkip } from '../history/toLocal.js'
import type { AssistantMessage, Message, Session, SessionSummary, UserMessage } from '../types.js'
import type { WaitHint } from '../waitStage.js'

/**
 * 一次历史导入的结果（#390）：模式 + 条数统计 + 明细。
 *
 * `count` 是本次**写入**的会话数（新增 + 覆盖）：整包覆盖模式下它就是包内会话数，
 * 增量模式下「跳过」的不算进 count，界面据此显示「新增 N / 覆盖 M / 跳过 K」。
 */
export type HistoryImportSummary = {
  mode: ImportMode
  count: number
  added: number
  overwritten: number
  skipped: number
  /** 因冲突被跳过的会话标题（本地版本胜出），用于导入结果明细 */
  skippedTitles: string[]
}

/** write() 的返回值：本次导入被跳过的条目（损坏会话 / 消息），正常返回即「部分成功」。 */
export type HistoryImportResult = { skipped?: ImportSkip[] }

/**
 * 对外状态（`useChatStore.getState()` 的字段集合）。
 *
 * **字段名与拆分前逐字一致**：界面、测试替身与 `backup.ts` 都按名字读，多一个 / 少一个
 * 都是对外契约变更（`tests/unit/w8-05-store-slices.test.mjs` 拿拆分前的清单做快照对比）。
 */
export type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成回复的会话 */
  streaming: Record<string, AbortController>
  /** 最近一次历史导入被跳过的条目（损坏的会话 / 消息），供「导入详情」展示（#49） */
  importSkipped: ImportSkip[]
  /** 最近一次历史导入的结果摘要（模式 + 新增/覆盖/跳过），供「导入详情」展示（#390）；没导过为 null */
  importSummary: HistoryImportSummary | null
  /**
   * 还在等首字的会话：当前该显示的等待提示（阶段 + 分档）；收到首字或本轮结束就删掉。
   * **不按秒写入**：秒数只活在叶子组件里（1Hz 只重渲染那一行），避免整棵消息列表每秒重渲染。
   */
  waitHints: Record<string, WaitHint>
}

/** 一轮请求的形状：历史 + 本轮提问 + 续写前缀（拆分前是 store.ts 内部的 `Request`）。 */
export type RoundRequest = {
  history: Message[]
  question: UserMessage
  prefix?: AssistantMessage
}

/**
 * 诊断写入口（原 `store.ts` 直接 import 的那 5 个函数）。
 *
 * 为什么经端口注入：切片与编排器比 store.ts 深一层，它们对
 * `../../diagnostics/collector.js` 的引用会被既有用例里「按说明符精确匹配」的采集器替身命中
 * ——那些替身缺少 `recordError`、且要求测试先建好 `globalThis.__log`。注入之后，
 * 「谁拿到真采集器、谁拿到替身」与拆分前完全一致（仍由 store.ts 的那一行 import 决定），
 * 用例的替身边界不会被这次搬家挪动。
 */
export type ChatDiagnostics = {
  record: typeof record
  recordEvent: typeof recordEvent
  recordAction: typeof recordAction
  captureStateSnapshot: typeof captureStateSnapshot
  errorMeta: typeof errorMeta
}

export type StoreGet = () => ChatState

/** zustand `setState` 的可赋值形状：整份 / 部分 / 更新函数三种写法（与拆分前一致）。 */
export type StoreSet = (
  partial: ChatState | Partial<ChatState> | ((state: ChatState) => ChatState | Partial<ChatState>)
) => void

export type StoreSubscribe = (listener: (state: ChatState) => void) => () => void
