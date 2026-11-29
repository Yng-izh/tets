/**
 * ChatScreen 的 ViewModel：纯函数 `(state, event) -> state`。
 *
 * 为什么逻辑全在这里：11-platform-chat §7.1 要求「UI 不拥有另一套独立状态」。旧实现里
 * 流式拼接、停止、失败回滚分散在 3 个组件与 1 个 hook 里，结果是"停止后还会再冒出一段"、
 * "切会话时旧请求的尾巴写进新会话"这类问题只能靠手测发现。这里把状态机收成纯函数：
 *   · 没有 Date / setTimeout / Math.random —— 时间一律由事件携带 `nowMs`，定时由注入的 runner 驱动；
 *   · 因此可以 node:test 逐条断言（见 tests/unit/w8-18-rn-presentation-vm.test.mjs），不需要设备。
 *
 * 不变量（每一条都在用例里有对应用例）：
 *   I1 单一状态机：pending → streaming → done / stopped / error；终态不可回退。
 *   I2 事件必须带 (requestId, epoch, messageId) 三重匹配，否则丢弃并计数（晚到事件不许污染当前回复）。
 *   I3 流式合并：增量先入 buffer，≥ STREAM_FLUSH_MIN_MS 才提交到消息文本；终态/停止时立即提交
 *      （"最终片段必须及时刷出"）。
 *   I4 用户上滑后锚点不动：滚动位置只由 scroll 事件改变，追加消息不会把 pinnedToBottom 变 true。
 *   I5 组合态不误发送：`composer.composing === true` 时 submit 一律拒发并给出原因。
 *   I6 恢复预览是"两段式"：预览阶段不动 messages；确认（且截断必须显式确认）后才替换。
 *
 * 与 UI 的类型对应：本文件的 MessageRole / MessageStatus 与 packages/ui-native 的
 * MessageBubble 同名字段**结构相同**（字符串字面量联合），屏幕层直接透传，不做转换。
 */

export type MessageRole = 'user' | 'assistant'
export type MessageStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'

/** 流式合并窗口下界：低于它就变成"每 token 一次 setState"，真机上会掉帧（§7.2 给的 30–60ms） */
export const STREAM_FLUSH_MIN_MS = 30
/** 合并窗口上界：超过它首字会有明显迟滞 */
export const STREAM_FLUSH_MAX_MS = 60
/** 距底部多少像素算"还在底部"；留一点余量，否则手指微抖就弹「回到底部」 */
export const JUMP_TO_BOTTOM_THRESHOLD_PX = 24
/** 输入上限：与 Web 端 Composer 的既有上限一致，防止一次粘贴上百 KB 把 JS 线程打死 */
export const COMPOSER_MAX_LENGTH = 20000

export type SendBlockedReason = 'ime-composing' | 'streaming' | 'empty'

/**
 * 一条消息附件在界面上的形状（L3）。
 *
 * 与 `@jingluo/ui-native` 的 `ChatBubbleFile` **结构相同**（屏幕层直接透传，不做二次转换），
 * 内容是领域实体 `FileAttachment`（`src/services/contracts/chat.ts:68-80`）的一个**子集 + 两档展示态**：
 *   · `kind` ← `isImage`（旧版 `UserMessage.tsx:90-91` 就是把 `files` 按图片 / 文档分成两摞画）；
 *   · `sizeBytes` ← `size`；
 *   · `state` ← 消息已经落在会话里，说明这一份附件**已经挂在这条消息上**，所以是 `done`；
 *     旧版那三态（`MessageFile.tsx:39-48` 的 `useUploadState`）读的是发送期的 uploads store，
 *     会话快照里没有它 —— 不拿「猜一个 pending」冒充；
 *   · `uri`（原件本地地址，旧版 `useFileUrl` 读 IndexedDB 建 objectURL）在 RN 侧由装配层给，
 *     本层没有读取端口，所以不填（界面按「原件还没加载出来」的占位态画）。
 */
export interface MessageFileView {
  readonly id: string
  readonly name: string
  readonly sizeBytes?: number
  readonly kind: 'image' | 'doc'
  readonly uri?: string
  readonly state: 'pending' | 'done' | 'failed'
  readonly failureReason?: string
}

export interface ChatMessageView {
  readonly id: string
  readonly role: MessageRole
  readonly text: string
  readonly status: MessageStatus
  readonly stopReason: string | null
  /** L3：提问带的附件（助手消息没有这一档；缺省与空数组同义） */
  readonly files?: readonly MessageFileView[]
}

export interface StreamBuffer {
  readonly messageId: string
  readonly requestId: string
  readonly epoch: number
  /** 尚未提交到消息文本的增量 */
  readonly text: string
  /** 本轮第一段待提交增量的到达时间：合并窗口从这里起算 */
  readonly firstDeltaAtMs: number
  readonly lastFlushAtMs: number
}

export interface ChatError {
  readonly code: string
  readonly retryable: boolean
  readonly message: string
}

export interface RestorePreview {
  readonly sessionId: string
  readonly messageCount: number
  readonly bytesApprox: number
  readonly checkpointAtMs: number
  /** 快照被截断（超出保留策略）：恢复会丢内容，必须让用户显式确认 */
  readonly truncated: boolean
}

export type RestorePhase = 'idle' | 'confirming' | 'applying' | 'applied'

export interface RestoreState {
  readonly phase: RestorePhase
  readonly preview: RestorePreview | null
  readonly truncatedAcknowledged: boolean
  readonly blockedReason: 'truncated-needs-ack' | null
}

export interface ViewportState {
  readonly offsetY: number
  readonly contentHeight: number
  readonly viewportHeight: number
  /** true = 跟随底部；用户上滑后变 false，只有 scroll 回到底部或 jumpToBottom 才能再变 true */
  readonly pinnedToBottom: boolean
  /** 用户最后一次离开底部的时刻（诊断用：区分"刚上滑"与"很久没回底部"） */
  readonly scrolledAwayAtMs: number | null
}

export interface ComposerState {
  readonly draft: string
  readonly composing: boolean
  readonly blockedReason: SendBlockedReason | null
  readonly lastSubmitAtMs: number | null
}

export interface ChatMetrics {
  /** 被丢弃的事件数（三重校验失败 / 终态后到达）。>0 说明上游有竞态，值得查日志 */
  readonly ignoredEvents: number
  /** 已提交的合并刷新次数（用来验证"没有每 token 重排"） */
  readonly flushes: number
}

export interface ChatState {
  readonly messages: readonly ChatMessageView[]
  readonly activeRequestId: string | null
  /** 当前世代：每次新请求 +1；旧世代的事件一律丢弃 */
  readonly epoch: number
  readonly stream: StreamBuffer | null
  readonly error: ChatError | null
  readonly restore: RestoreState
  readonly viewport: ViewportState
  readonly composer: ComposerState
  readonly metrics: ChatMetrics
}

export type ChatEvent =
  | { readonly type: 'draftChange'; readonly text: string; readonly composing: boolean }
  | {
      readonly type: 'submit'
      readonly nowMs: number
      readonly requestId: string
      readonly userMessageId: string
      readonly assistantMessageId: string
      readonly text: string
      /** 这一条提问带的附件（缺省 = 无）；气泡立刻显示文件卡片 */
      readonly files?: readonly MessageFileView[]
    }
  | {
      readonly type: 'delta'
      readonly nowMs: number
      readonly requestId: string
      readonly messageId: string
      readonly epoch: number
      readonly text: string
    }
  | { readonly type: 'tick'; readonly nowMs: number }
  /**
   * W11-06：一轮落定后，用**盘上那条回复**的正文覆盖界面正文（增量的合并刷新只负责“看着在长”，
   * 终态文字以落盘为准）。只在消息存在时生效，不改状态机、不改任何位置字段。
   */
  | { readonly type: 'replyText'; readonly messageId: string; readonly text: string }
  /**
   * L4：就地编辑的**兜底**落点 —— 装配层没有提供「修改提问」的用例时，只把这条提问的正文
   * 换成用户改完的文字（内存视图）。这条事件**不代表已落盘**：调用方必须同时把「没有落库通道」
   * 作为提示显示出来，不许静默当成保存成功。
   */
  | { readonly type: 'editText'; readonly messageId: string; readonly text: string }
  /**
   * W11-06：占用一次请求但不新建消息（重新生成 / 重试走这条：新回答版本由用例落盘后整段重灌）。
   * 与 submit 的区别只有“有没有先插两条消息”，占用与世代推进的语义完全一致。
   */
  | { readonly type: 'beginRound'; readonly requestId: string; readonly epoch: number }
  | {
      readonly type: 'finish'
      readonly nowMs: number
      readonly requestId: string
      readonly messageId: string
      readonly epoch: number
      readonly stopReason: 'end' | 'length' | 'user'
    }
  | { readonly type: 'stop'; readonly nowMs: number; readonly requestId: string }
  | {
      readonly type: 'fail'
      readonly nowMs: number
      readonly requestId: string
      readonly messageId: string
      readonly epoch: number
      readonly error: ChatError
    }
  | {
      readonly type: 'scroll'
      readonly offsetY: number
      readonly contentHeight: number
      readonly viewportHeight: number
      readonly nowMs: number
    }
  | { readonly type: 'jumpToBottom'; readonly nowMs: number }
  | { readonly type: 'restorePreview'; readonly preview: RestorePreview }
  | { readonly type: 'restoreConfirm'; readonly acknowledgeTruncation: boolean }
  | { readonly type: 'restoreResult'; readonly messages: readonly ChatMessageView[] }
  | { readonly type: 'restoreFailed'; readonly error: ChatError }
  | { readonly type: 'restoreCancel' }
  | { readonly type: 'dismissError' }

const TERMINAL: readonly MessageStatus[] = ['done', 'stopped', 'error']

const isTerminal = (status: MessageStatus): boolean => TERMINAL.includes(status)

const replaceMessage = (
  messages: readonly ChatMessageView[],
  id: string,
  next: (message: ChatMessageView) => ChatMessageView,
): readonly ChatMessageView[] => messages.map((message) => (message.id === id ? next(message) : message))

const ignoreEvent = (state: ChatState): ChatState => ({
  ...state,
  metrics: { ...state.metrics, ignoredEvents: state.metrics.ignoredEvents + 1 },
})

export const createChatState = (overrides: Partial<ChatState> = {}): ChatState => ({
  messages: [],
  activeRequestId: null,
  epoch: 0,
  stream: null,
  error: null,
  restore: { phase: 'idle', preview: null, truncatedAcknowledged: false, blockedReason: null },
  viewport: { offsetY: 0, contentHeight: 0, viewportHeight: 0, pinnedToBottom: true, scrolledAwayAtMs: null },
  composer: { draft: '', composing: false, blockedReason: null, lastSubmitAtMs: null },
  metrics: { ignoredEvents: 0, flushes: 0 },
  ...overrides,
})

/**
 * 合并窗口中是否该提交（INVARIANT I3）。
 * 只要还有未提交增量、且距第一段增量已满 MIN 就提交；runner 的 tick 间隔取 MIN，
 * 因此实际刷新间隔落在 [MIN, MAX] —— 上界由 tick 间隔与事件循环延迟共同保证，MAX 留给用例断言。
 */
export const shouldFlushStream = (stream: StreamBuffer | null, nowMs: number): boolean =>
  stream !== null && stream.text !== '' && nowMs - stream.firstDeltaAtMs >= STREAM_FLUSH_MIN_MS

/** 把 buffer 里的增量并入消息文本（提交渲染）。返回新 state，不改入参。 */
const commitStream = (state: ChatState, nowMs: number): ChatState => {
  const stream = state.stream
  if (stream === null || stream.text === '') {
    return state
  }
  return {
    ...state,
    messages: replaceMessage(state.messages, stream.messageId, (message) => ({
      ...message,
      text: message.text + stream.text,
      status: message.status === 'pending' ? 'streaming' : message.status,
    })),
    stream: { ...stream, text: '', lastFlushAtMs: nowMs },
    metrics: { ...state.metrics, flushes: state.metrics.flushes + 1 },
  }
}

/** 终态收尾：先提交残留增量（INVARIANT I3），再落终态，最后清空请求占据。 */
const settle = (
  state: ChatState,
  messageId: string,
  status: MessageStatus,
  nowMs: number,
  stopReason: string | null,
  error: ChatError | null,
): ChatState => {
  const flushed = commitStream(state, nowMs)
  return {
    ...flushed,
    messages: replaceMessage(flushed.messages, messageId, (message) => ({ ...message, status, stopReason })),
    stream: null,
    activeRequestId: null,
    error,
  }
}

export const reduceChat = (state: ChatState, event: ChatEvent): ChatState => {
  switch (event.type) {
    case 'draftChange': {
      return {
        ...state,
        composer: {
          ...state.composer,
          draft: event.text.slice(0, COMPOSER_MAX_LENGTH),
          composing: event.composing,
          blockedReason: null,
        },
      }
    }

    case 'submit': {
      // INVARIANT I5：组合态（拼音未上屏）一律不发 —— 这是"半截拼音被发出去"的唯一守门点
      if (state.composer.composing) {
        return { ...state, composer: { ...state.composer, blockedReason: 'ime-composing' } }
      }
      if (state.activeRequestId !== null) {
        return { ...state, composer: { ...state.composer, blockedReason: 'streaming' } }
      }
      const text = event.text.trim()
      if (text === '') {
        return { ...state, composer: { ...state.composer, blockedReason: 'empty' } }
      }
      const nextEpoch = state.epoch + 1
      return {
        ...state,
        messages: [
          ...state.messages,
          { id: event.userMessageId, role: 'user', text, status: 'done', stopReason: null, files: event.files ?? [] },
          { id: event.assistantMessageId, role: 'assistant', text: '', status: 'pending', stopReason: null },
        ],
        activeRequestId: event.requestId,
        epoch: nextEpoch,
        stream: null,
        error: null,
        composer: { draft: '', composing: false, blockedReason: null, lastSubmitAtMs: event.nowMs },
      }
    }

    case 'delta': {
      const target = state.messages.find((message) => message.id === event.messageId)
      // INVARIANT I2：三重校验。任何一项不匹配都算"晚到/串台"事件，丢弃并留痕
      if (target === undefined || isTerminal(target.status)) {
        return ignoreEvent(state)
      }
      if (state.activeRequestId !== event.requestId || state.epoch !== event.epoch) {
        return ignoreEvent(state)
      }
      if (state.stream !== null && state.stream.messageId !== event.messageId) {
        return ignoreEvent(state)
      }
      const pending = state.stream
      const stream: StreamBuffer =
        pending === null || pending.text === ''
          ? {
              messageId: event.messageId,
              requestId: event.requestId,
              epoch: event.epoch,
              text: event.text,
              firstDeltaAtMs: event.nowMs,
              lastFlushAtMs: pending?.lastFlushAtMs ?? event.nowMs,
            }
          : { ...pending, text: pending.text + event.text }
      const messages =
        target.status === 'pending'
          ? replaceMessage(state.messages, event.messageId, (message) => ({ ...message, status: 'streaming' }))
          : state.messages
      return { ...state, messages, stream }
    }

    case 'tick': {
      return shouldFlushStream(state.stream, event.nowMs) ? commitStream(state, event.nowMs) : state
    }

    case 'replyText': {
      // 落盘正文是权威值：把消息正文改成它，并清掉同一条消息里还没提交的增量
      // （否则收尾时会把同一段文字再拼一遍）。消息不存在时不猜，计入丢弃数。
      const target = state.messages.find((message) => message.id === event.messageId)
      if (target === undefined) {
        return ignoreEvent(state)
      }
      const stream =
        state.stream !== null && state.stream.messageId === event.messageId
          ? { ...state.stream, text: '' }
          : state.stream
      return {
        ...state,
        messages: replaceMessage(state.messages, event.messageId, (message) => ({ ...message, text: event.text })),
        stream,
      }
    }

    case 'editText': {
      // 兜底路径：消息不存在时不猜（与 replyText 同一口径），存在就只换正文
      const target = state.messages.find((message) => message.id === event.messageId)
      if (target === undefined) {
        return ignoreEvent(state)
      }
      return {
        ...state,
        messages: replaceMessage(state.messages, event.messageId, (message) => ({
          ...message,
          text: event.text,
        })),
      }
    }

    case 'beginRound': {
      // 已经有一轮在跑就不占用（与 submit 的并发口径一致），不许覆盖别人的请求
      if (state.activeRequestId !== null) {
        return ignoreEvent(state)
      }
      return { ...state, activeRequestId: event.requestId, epoch: event.epoch, stream: null, error: null }
    }

    case 'finish': {
      const target = state.messages.find((message) => message.id === event.messageId)
      if (target === undefined || isTerminal(target.status)) {
        return ignoreEvent(state)
      }
      if (state.activeRequestId !== event.requestId || state.epoch !== event.epoch) {
        return ignoreEvent(state)
      }
      const status: MessageStatus = event.stopReason === 'user' ? 'stopped' : 'done'
      return settle(state, event.messageId, status, event.nowMs, event.stopReason, null)
    }

    case 'stop': {
      if (state.activeRequestId !== event.requestId) {
        return ignoreEvent(state)
      }
      const messageId = state.stream?.messageId ?? state.messages.find((m) => m.status === 'streaming' || m.status === 'pending')?.id
      if (messageId === undefined) {
        return ignoreEvent(state)
      }
      // 用户停止不是错误：保住已收到的内容（settle 会先提交残留增量），并把取消交由上游执行
      return settle(state, messageId, 'stopped', event.nowMs, 'user', null)
    }

    case 'fail': {
      const target = state.messages.find((message) => message.id === event.messageId)
      if (target === undefined || isTerminal(target.status)) {
        return ignoreEvent(state)
      }
      if (state.activeRequestId !== event.requestId || state.epoch !== event.epoch) {
        return ignoreEvent(state)
      }
      return settle(state, event.messageId, 'error', event.nowMs, event.error.code, event.error)
    }

    case 'scroll': {
      const distance = event.contentHeight - (event.offsetY + event.viewportHeight)
      const pinned = distance <= JUMP_TO_BOTTOM_THRESHOLD_PX
      return {
        ...state,
        viewport: {
          offsetY: event.offsetY,
          contentHeight: event.contentHeight,
          viewportHeight: event.viewportHeight,
          pinnedToBottom: pinned,
          scrolledAwayAtMs: pinned ? null : (state.viewport.scrolledAwayAtMs ?? event.nowMs),
        },
      }
    }

    case 'jumpToBottom': {
      const offsetY = Math.max(0, state.viewport.contentHeight - state.viewport.viewportHeight)
      return {
        ...state,
        viewport: { ...state.viewport, offsetY, pinnedToBottom: true, scrolledAwayAtMs: null },
      }
    }

    case 'restorePreview': {
      return {
        ...state,
        restore: { phase: 'confirming', preview: event.preview, truncatedAcknowledged: false, blockedReason: null },
      }
    }

    case 'restoreConfirm': {
      const preview = state.restore.preview
      if (preview === null || state.restore.phase !== 'confirming') {
        return ignoreEvent(state)
      }
      // 截断快照会丢内容：没有显式承认就必须停下（失败关闭，不许"先恢复再说"）
      if (preview.truncated && !event.acknowledgeTruncation) {
        return { ...state, restore: { ...state.restore, blockedReason: 'truncated-needs-ack' } }
      }
      return {
        ...state,
        restore: { ...state.restore, phase: 'applying', truncatedAcknowledged: event.acknowledgeTruncation, blockedReason: null },
      }
    }

    case 'restoreResult': {
      if (state.restore.phase !== 'applying') {
        return ignoreEvent(state)
      }
      // 恢复成功 = 整段会话换血：世代 +1，任何飞行中的旧请求事件都会因 epoch 不匹配被丢弃
      return {
        ...state,
        messages: event.messages,
        restore: { phase: 'applied', preview: null, truncatedAcknowledged: false, blockedReason: null },
        activeRequestId: null,
        epoch: state.epoch + 1,
        stream: null,
        error: null,
      }
    }

    case 'restoreFailed': {
      if (state.restore.phase !== 'applying') {
        return ignoreEvent(state)
      }
      return {
        ...state,
        restore: { phase: 'idle', preview: null, truncatedAcknowledged: false, blockedReason: null },
        error: event.error,
      }
    }

    case 'restoreCancel': {
      return { ...state, restore: { phase: 'idle', preview: null, truncatedAcknowledged: false, blockedReason: null } }
    }

    case 'dismissError': {
      return { ...state, error: null }
    }

    default:
      return ignoreEvent(state)
  }
}

// ───────────────────────────── selectors（组件只做渲染，取数全在这里） ─────────────────────────────

export interface MessageItemView {
  readonly id: string
  readonly role: MessageRole
  readonly text: string
  readonly status: MessageStatus
  readonly statusLabel: string | null
  /**
   * L3：这条消息的附件（旧版 `UserMessage.tsx:143-186` 的 `.files` / 文档卡片那块的数据源）。
   * **总是数组**（没有就是空数组）：渲染层不必再写 `?? []`，也不会出现「undefined.length」。
   * 形状与 `@jingluo/ui-native` 的 `ChatBubbleFile` 结构相同，`ChatWorkbench` 直接透传。
   */
  readonly files: readonly MessageFileView[]
}

/** 气泡列表快照。statusLabel 只给终态非 done 的消息，避免每行都挂一句"完成" */
export const selectMessageItems = (state: ChatState): readonly MessageItemView[] =>
  state.messages.map((message) => ({
    id: message.id,
    role: message.role,
    text: message.text,
    status: message.status,
    statusLabel:
      message.status === 'stopped'
        ? 'chat.message.stopped'
        : message.status === 'error'
          ? 'chat.message.failed'
          : null,
    files: message.files ?? [],
  }))

export interface ComposerView {
  readonly draft: string
  readonly composing: boolean
  readonly streaming: boolean
  readonly canSend: boolean
  readonly blockedReason: SendBlockedReason | null
  readonly maxLength: number
}

export const selectComposerView = (state: ChatState): ComposerView => {
  const streaming = state.activeRequestId !== null
  const blockedReason: SendBlockedReason | null = state.composer.composing
    ? 'ime-composing'
    : streaming
      ? 'streaming'
      : state.composer.draft.trim() === ''
        ? 'empty'
        : null
  return {
    draft: state.composer.draft,
    composing: state.composer.composing,
    streaming,
    canSend: blockedReason === null,
    blockedReason,
    maxLength: COMPOSER_MAX_LENGTH,
  }
}

/** 名字带 Chat 前缀：避免和 RN 的 ScrollView 类型撞名（屏幕层两个都会 import） */
export interface ChatScrollView {
  readonly pinnedToBottom: boolean
  readonly showJumpToBottom: boolean
}

/** INVARIANT I4：`showJumpToBottom` 只看用户是否离开底部，不看有没有新消息 —— 新消息不会把视野拽回来 */
export const selectScrollView = (state: ChatState): ChatScrollView => ({
  pinnedToBottom: state.viewport.pinnedToBottom,
  showJumpToBottom: !state.viewport.pinnedToBottom && state.messages.length > 0,
})

export interface RestoreView {
  readonly phase: RestorePhase
  readonly preview: RestorePreview | null
  readonly needsTruncationAck: boolean
  readonly blockedReason: 'truncated-needs-ack' | null
}

export const selectRestoreView = (state: ChatState): RestoreView => ({
  phase: state.restore.phase,
  preview: state.restore.preview,
  needsTruncationAck: state.restore.preview?.truncated === true && !state.restore.truncatedAcknowledged,
  blockedReason: state.restore.blockedReason,
})

export interface ChatScreenView {
  readonly messages: readonly MessageItemView[]
  readonly composer: ComposerView
  readonly scroll: ChatScrollView
  readonly restore: RestoreView
  readonly error: ChatError | null
}

export const selectChatScreen = (state: ChatState): ChatScreenView => ({
  messages: selectMessageItems(state),
  composer: selectComposerView(state),
  scroll: selectScrollView(state),
  restore: selectRestoreView(state),
  error: state.error,
})
