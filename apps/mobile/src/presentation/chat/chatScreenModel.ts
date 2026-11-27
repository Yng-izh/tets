/**
 * 移动端主聊天工作台的状态模型（W11-06）：**一个 reducer + 一组选择器**，纯函数、纯数据。
 *
 * 分工（11-platform-chat §7.1「UI 不拥有另一套独立状态」）：
 *   · `chatViewModel.ts`（W8-18）已经是消息状态机的真源：单一状态机、三重校验、30–60ms 合并刷新、
 *     上滑锚点、组合态守门 —— 本文件**不重写**这些语义，只把它包成「工作台」多出来的一层：
 *       ① 盘上会话（分支结构 + 可见路径）—— 分支切换器要的兄弟版本数只有它会话树里有；
 *       ② 中断检查点（`checkpointRecovery.ts`）—— 「未保存多少字」的唯一来源；
 *       ③ 用例层面的失败（会话读不出来 / 切版本被拒）与装配就绪态。
 *   · 渲染层（`ChatWorkbench.tsx`）只吃 `selectWorkbench()` 的产物，不做任何判定。
 *
 * 为什么消息列表仍以 `chat.messages` 为准：那是**界面已展示的快照**（流式增量已经合并进去了）。
 * 盘上会话只在两个时刻重灌界面（`snapshotLoaded`：初次打开 / 切分支 / 重试落地），
 * 其它时候只刷新分支结构（`sessionRefreshed`）—— 两条路分开，才不会出现「流式打着打着被盘上数据抹掉」。
 *
 * 纯性：本文件没有时钟、没有定时器、没有随机数（`nowMs` 一律由事件携带），
 * 因此可直接被 node:test 加载（见 tests/unit/w11-06-mobile-chat-screen.test.mjs）。
 */
import type { sendRound } from '../../../../../src/features/chat/index.js'
import {
  buildMessageVersions,
  getVisibleMessages,
} from '../../../../../src/services/chat/pureMessages.js'
import { getReplyText } from '../../../../../src/services/chat/pure/reply.js'
import type { RecoveryState } from './checkpointRecovery.js'
import { IDLE_RECOVERY } from './checkpointRecovery.js'
import {
  createChatState,
  reduceChat,
  selectComposerView,
  selectMessageItems,
  selectRestoreView,
  selectScrollView,
  type ChatError,
  type ChatEvent,
  type ChatMessageView,
  type ChatScrollView,
  type ChatState,
  type ComposerView,
  type MessageItemView,
  type MessageStatus,
  type RestoreView,
  type SendBlockedReason,
  type MessageRole,
} from './chatViewModel.js'

/**
 * 会话 / 消息的类型**从公开用例的参数推出来**，不 import `src/services/contracts/*`：
 * 结构类型保证 `container.features.sessions.open()` 的返回值可以直接喂进来，
 * 而 presentation 不必认识契约包的物理路径（D01：只用公开 API）。
 */
export type ChatSession = NonNullable<Parameters<typeof sendRound>[1]['session']>
export type ChatMessage = ChatSession['messages'][number]

/** 一条消息在界面上要显示的文字：提问取正文，回复取文本块拼接（与 `getReplyText` 同一口径）。 */
export const messageTextOf = (message: ChatMessage): string =>
  message.role === 'user' ? message.content : getReplyText(message)

const REPLY_STATUSES: readonly MessageStatus[] = ['pending', 'streaming', 'done', 'stopped', 'error']

/** 回复状态直接透传（`ReplyStatus` 与 UI 的 `MessageStatus` 是同一组字面量）。读不懂的不许猜成 done。 */
const statusOf = (message: ChatMessage): MessageStatus => {
  if (message.role === 'user') {
    return 'done'
  }
  const status = message.status as MessageStatus
  return REPLY_STATUSES.includes(status) ? status : 'error'
}

/**
 * 盘上会话的可见路径 → 状态机里的消息列表（初次打开 / 切分支 / 重试落地时用）。
 * 产出的是 `ChatMessageView`（状态机的形状，含 `stopReason`）；带 `statusLabel` 的展示快照
 * 由 `selectMessageItems()` 派生 —— 两件事分开，界面拿到的永远是后者。
 */
export const toMessageItems = (session: ChatSession): readonly ChatMessageView[] =>
  getVisibleMessages(session).map((message) => ({
    id: message.id,
    role: message.role as MessageRole,
    text: messageTextOf(message),
    status: statusOf(message),
    stopReason: message.role === 'assistant' ? (message.stopReason ?? null) : null,
  }))

/**
 * 一处分支切换器：当前路径上某个节点有多个兄弟版本时，界面上要能「3/5」地翻。
 * `index` 从 1 开始（给人看），`siblingIds[index - 1] === messageId`。
 */
export type BranchChip = {
  readonly messageId: string
  readonly index: number
  readonly total: number
  readonly siblingIds: readonly string[]
}

/** 只给**当前可见路径**上、兄弟 > 1 的节点出切换器：被切走的兄弟版本不占界面位置。 */
export const branchChipsOf = (session: ChatSession | null): readonly BranchChip[] => {
  if (session === null) {
    return []
  }
  const versions = buildMessageVersions(session, new Map())
  const chips: BranchChip[] = []
  for (const message of getVisibleMessages(session)) {
    const version = versions.get(message.id)
    if (version === undefined || version.ids.length <= 1) {
      continue
    }
    chips.push({
      messageId: message.id,
      index: version.index + 1,
      total: version.ids.length,
      siblingIds: version.ids,
    })
  }
  return chips
}

export type WorkbenchState = {
  /** 消息 / 输入 / 滚动 / 流式 / 恢复预览：全部来自 W8-18 的状态机 */
  readonly chat: ChatState
  /** 盘上会话（分支结构与标题）；null = 还没读到，或这是全新对话（还没有盘上会话） */
  readonly session: ChatSession | null
  /** 会话读取是否已有结论。false 时不许当成「空会话」也不许当成「可以发」 */
  readonly loaded: boolean
  /** 会话读不出来的原因（有它时界面不许显示成空会话） */
  readonly sessionError: ChatError | null
  /** 中断检查点（未保存字数的唯一来源） */
  readonly recovery: RecoveryState
  /** 一次性提示（切版本被拒、用例拒绝一整轮等）：不进消息列表 */
  readonly notice: ChatError | null
}

export const createWorkbenchState = (): WorkbenchState => ({
  chat: createChatState(),
  session: null,
  loaded: false,
  sessionError: null,
  recovery: IDLE_RECOVERY,
  notice: null,
})

export type WorkbenchEvent =
  /** 转交给消息状态机（流式增量、终态、滚动、草稿、组合态、恢复预览…） */
  | { readonly type: 'chat'; readonly event: ChatEvent }
  /** 盘上会话换了，且要**重灌**界面消息（初次打开 / 切分支 / 重试落地）。世代 +1 让在飞事件作废 */
  | { readonly type: 'snapshotLoaded'; readonly session: ChatSession | null }
  /** 盘上会话换了，但界面消息不动（一轮结束后落盘的新会话：分支结构可能变了） */
  | { readonly type: 'sessionRefreshed'; readonly session: ChatSession }
  | { readonly type: 'sessionFailed'; readonly error: ChatError }
  | { readonly type: 'recovery'; readonly state: RecoveryState }
  | { readonly type: 'notice'; readonly error: ChatError }
  | { readonly type: 'noticeDismissed' }
  /** 组合态按下了回车：不发送，但要让界面把原因显示出来（不许「点了没反应」） */
  | { readonly type: 'imeBlocked' }

export const reduceWorkbench = (state: WorkbenchState, event: WorkbenchEvent): WorkbenchState => {
  switch (event.type) {
    case 'chat':
      return { ...state, chat: reduceChat(state.chat, event.event) }

    case 'snapshotLoaded':
      return {
        ...state,
        session: event.session,
        loaded: true,
        sessionError: null,
        chat: {
          ...state.chat,
          messages: event.session === null ? [] : toMessageItems(event.session),
          // 整段换血：清占用、清增量缓冲、世代 +1（旧请求的晚到事件一律被三重校验丢弃）
          activeRequestId: null,
          stream: null,
          epoch: state.chat.epoch + 1,
          error: null,
        },
      }

    case 'sessionRefreshed':
      return { ...state, session: event.session, loaded: true, sessionError: null }

    case 'sessionFailed':
      return { ...state, session: null, sessionError: event.error }

    case 'recovery':
      return { ...state, recovery: event.state }

    case 'notice':
      return { ...state, notice: event.error }

    case 'noticeDismissed':
      return { ...state, notice: null }

    case 'imeBlocked':
      return {
        ...state,
        chat: { ...state.chat, composer: { ...state.chat.composer, blockedReason: 'ime-composing' } },
      }

    default:
      return state
  }
}

/** 装配就绪态：`ready=false` 时界面一律显示「本机装配未完成」，且所有发送入口关闭。 */
export type AssemblyState = { readonly ready: boolean; readonly reason: string | null }

export const MISSING_PORTS_REASON =
  '聊天工作台的端口（用例 / 时钟 / ID / 会话读取）没有注入：根布局没有把装配好的容器交给 ChatScreenPortsProvider'

/** 输入区不可发送的原因。前三个与 `chatViewModel` 同口径，后两个是工作台多出来的。 */
export type ComposerBlockedReason = SendBlockedReason | 'assembly-missing' | 'session-missing'

export type WorkbenchView = {
  readonly assembly: AssemblyState
  readonly title: string
  readonly messages: readonly MessageItemView[]
  readonly composer: ComposerView
  /** 合并了装配/会话后的真实原因（`composer.blockedReason` 只认识消息状态机那三种） */
  readonly blockedReason: ComposerBlockedReason | null
  readonly scroll: ChatScrollView
  readonly restore: RestoreView
  readonly error: ChatError | null
  readonly branches: readonly BranchChip[]
  readonly recovery: RecoveryState
  readonly streaming: boolean
  readonly empty: boolean
}

/**
 * 唯一的取数口。**每次调用返回新对象**（reducer 每 dispatch 一次重算一次），
 * 因此 `useSyncExternalStore` 的「快照身份稳定」要求成立：只在 dispatch 时换身份。
 */
export const selectWorkbench = (state: WorkbenchState, assembly: AssemblyState): WorkbenchView => {
  const composer = selectComposerView(state.chat)
  // 顺序即优先级：装配 > 会话可用性 > 消息状态机。
  // 会话读不出来时，若还按「草稿为空」提示，用户会以为只是没写字 —— 真正的原因是会话没加载，
  // 所以会话级原因必须排在草稿级原因之前。
  const blockedReason: ComposerBlockedReason | null = !assembly.ready
    ? 'assembly-missing'
    : !state.loaded
      ? 'session-missing'
      : composer.blockedReason
  return {
    assembly,
    title: state.session?.title ?? '',
    messages: selectMessageItems(state.chat),
    composer,
    blockedReason,
    scroll: selectScrollView(state.chat),
    restore: selectRestoreView(state.chat),
    error: state.notice ?? state.chat.error ?? state.sessionError,
    branches: branchChipsOf(state.session),
    recovery: state.recovery,
    streaming: composer.streaming,
    empty: state.chat.messages.length === 0,
  }
}

/** 分支切换器只需要“同一组里的第几个”；给渲染层一个不依赖 session 的查询口。 */
export const branchChipOf = (view: WorkbenchView, messageId: string): BranchChip | null =>
  view.branches.find((chip) => chip.messageId === messageId) ?? null
