/**
 * 主聊天工作台的**行为层**（W11-06）：把「用户动作」翻译成「用例调用 + 状态事件」。
 *
 * 三条硬约束（全部在 tests/unit/w11-06-mobile-chat-screen.test.mjs 里逐条断言）：
 *   1. **全部依赖注入**：用例（发送 / 停止 / 重新生成 / 切版本 / 读会话）、时钟、id 源、检查点端口、
 *      增量源、tick 调度，一个都不自己 new。本文件不 import idb / @capacitor / 任何网络客户端，
 *      也不 import `src/services/chat/store.ts`（那个文件带 zustand + idb）；
 *   2. **UI 只调用用例**：这里不拼请求体、不写会话、不判断「算不算成功」—— 成功与否由用例的返回值说；
 *      本地状态机只回答「界面现在该显示什么」；
 *   3. **失败关闭**：端口没注入 → 装配未就绪（界面显示「本机装配未完成」，发送入口关闭）；
 *      用例拒绝 → 落成错误（消息标 error + 提示原因），**绝不**当成成功、绝不静默重试。
 *
 * 关于「流式追加」：增量**只用于显示**（`delta` 事件进合并缓冲），一轮的终态文字以用例返回的
 * 盘上正文为准（`replyText` 覆盖）。增量源是可选端口：没接就退化成「整轮落地后一次显示」，
 * 而界面不会因此声称「在流式接收」——`streaming` 只看有没有在飞的一轮。
 */
import type { RecoveryState } from './checkpointRecovery.js'
import { readInterruptedCheckpoints, type CheckpointRecoveryPort } from './checkpointRecovery.js'
import {
  createWorkbenchState,
  reduceWorkbench,
  selectWorkbench,
  MISSING_PORTS_REASON,
  type AssemblyState,
  type ChatSession,
  type WorkbenchEvent,
  type WorkbenchView,
} from './chatScreenModel.js'
import type { ChatError, MessageFileView, MessageItemView } from './chatViewModel.js'
import { STREAM_FLUSH_MIN_MS, selectMessageItems, type ChatEvent } from './chatViewModel.js'
import { IDLE_IME, stepIme, type ImeState } from './imeGuard.js'

export type Clock = { now(): number }
export type IdSource = { next(): string }

/** 一轮的结局（装配层已经把 `RoundOutcome` 折算成这里的形状：正文取 `getReplyText(reply)`）。 */
export type RoundResultView =
  | {
      readonly ok: true
      readonly session: ChatSession
      readonly replyId: string
      /** 盘上那条回复的正文（流式期间显示的是增量，落定后以它为准） */
      readonly text: string
      readonly status: 'done' | 'stopped' | 'error'
      readonly errorMessage: string | null
    }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly retryable: boolean }

/** 停止请求的结果。界面结论**不等**它：停止按钮按下即落 stopped（保住已收到的内容），
 *  上游是否真的取消只作为提示 —— 等上游会把「按了没反应」变成常态。 */
export type StopResultView = { readonly ok: boolean; readonly message: string | null }
export type VersionSwitchResultView =
  | { readonly ok: true; readonly session: ChatSession }
  | { readonly ok: false; readonly code: string; readonly message: string }
/** `session: null` = 全新对话（盘上还没有会话），不是失败：这正是「还没聊过」的正确表达。 */
export type SessionLoadResultView =
  | { readonly ok: true; readonly session: ChatSession | null }
  | { readonly ok: false; readonly code: string; readonly message: string }

/** 增量源：一轮之内把「新到的文字」推给界面。只出 delta —— 终态由用例返回值决定（单一真源）。 */
export type RoundStreamEvent = { readonly kind: 'delta'; readonly text: string }
export type ChatRoundStreamPort = {
  /** 订阅当前这一轮；返回取消订阅。必须保证取消后不再回调。 */
  subscribe(listener: (event: RoundStreamEvent) => void): () => void
}

export type ChatScreenUseCases = {
  readonly send: (text: string) => Promise<RoundResultView>
  readonly stop: () => Promise<StopResultView>
  readonly regenerate: (messageId: string) => Promise<RoundResultView>
  readonly switchVersion: (messageId: string) => Promise<VersionSwitchResultView>
  readonly load: () => Promise<SessionLoadResultView>
  /**
   * L4：修改一条提问（新增同父版本，不覆盖原消息 —— 用例层面见 `src/features/messages` 的
   * `editMessage`，旧版是 store 的 `editMessage`）。
   * **可选**：装配层不提供时，`commitEdit` 只改内存视图并明确提示未落盘。
   */
  readonly edit?: (input: { readonly messageId: string; readonly content: string }) => Promise<EditResultView>
}

export type ChatScreenPorts = {
  readonly sessionId: string
  readonly useCases: ChatScreenUseCases
  readonly clock: Clock
  readonly ids: IdSource
  /** 中断检查点（`recoverInterruptedCheckpoints`）；缺省 = 界面显示「本机装配未完成」 */
  readonly checkpoints?: CheckpointRecoveryPort
  /** 流式增量；缺省 = 整轮落地后一次显示（不声称在流式接收） */
  readonly stream?: ChatRoundStreamPort
  /** tick 调度（生产：RN setInterval；测试：假时钟）。缺省时按增量到达时刻就地判定合并窗口 */
  readonly schedule?: (intervalMs: number, tick: () => void) => () => void
  /** 安全区（由壳注入；壳没给就用 0，不用假的常量冒充真实 inset） */
  readonly insets?: { readonly top: number; readonly bottom: number }
  /**
   * 路由指向的会话盘上已经没有了（被删 / 路由残留）时的降级出口：
   * 提供它 = 界面降级为空白新对话（不进入「会话还没读出来」的死状态），并把缺的 id 交给壳去换路由；
   * 不提供 = 保持失败关闭（显示错误、关闭输入），不把读不到当成空会话。
   */
  readonly onSessionMissing?: (missingSessionId: string) => void
  /** 诊断日志出口（错误只进日志，不再占满界面）；缺省静默 */
  readonly log?: (event: string, detail: Readonly<Record<string, unknown>>) => void
  /**
   * 此刻待发的附件（草稿托盘里的那几份）。提交那一刻读一次，让「刚发出去」的提问气泡立刻带上文件卡片
   * （旧版 `UserMessage` 渲染 `message.files`）；落盘后的气泡由会话里的 `files` 接手。缺省 = 无附件。
   */
  readonly pendingFiles?: () => readonly MessageFileView[]
}

export type ChatScreenActions = {
  draftChange(text: string): void
  compositionStart(): void
  compositionEnd(): void
  submit(): void
  stop(): void
  retry(messageId?: string): void
  switchVersion(messageId: string): void
  scroll(offsets: { offsetY: number; contentHeight: number; viewportHeight: number }): void
  jumpToBottom(): void
  dismissError(): void
  /**
   * L4：进入就地编辑（旧版「编辑」按钮 `UserMessage.tsx:250-258`）。
   * 只接受**提问**且当前没有在飞的一轮（旧版那颗按钮 `disabled={busy}`）；
   * 草稿初值取这条提问此刻的正文，与旧版 `setDraft(message.content)`（`:78`）同一口径。
   */
  beginEdit(messageId: string): void
  /** L4：编辑框正文变化（旧版 `onChange={(event) => setDraft(event.target.value)}`，`:233`） */
  changeEditDraft(text: string): void
  /** L4：取消（旧版 `.editorActions` 里的 `t('cancel')`，`:242`）：不写盘、直接退出编辑态 */
  cancelEdit(): void
  /**
   * L4：提交（旧版 `sendEdit`，`UserMessage.tsx:131-145`）：走「修改提问」用例落盘，
   * 成功后整会话重灌；用例缺失时只更新内存视图并明确提示**没有落盘**（不假装保存成功）。
   */
  commitEdit(messageId: string, text: string): void
}

/**
 * 「修改一条提问」的结果（L4）。与 `switchVersion` 同一形状：
 * 成功要带上**盘上**那条会话，界面据此整段重灌（编辑出的新版本才会出现在可见路径上）。
 */
export type EditResultView =
  | { readonly ok: true; readonly session: ChatSession }
  | { readonly ok: false; readonly code: string; readonly message: string }

export type ChatScreenCore = {
  readonly getSnapshot: () => WorkbenchView
  readonly subscribe: (listener: () => void) => () => void
  readonly boot: () => Promise<void>
  readonly actions: ChatScreenActions
  readonly dispose: () => void
}

/** 重试的锚点：最后一条落成 error / stopped 的回复（没有就返回 null，不做“猜一条”）。 */
export const retryTargetOf = (messages: readonly MessageItemView[]): string | null => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role === 'assistant' && (message.status === 'error' || message.status === 'stopped')) {
      return message.id
    }
  }
  return null
}

const toChatError = (error: unknown, fallbackCode: string): ChatError => ({
  code: fallbackCode,
  retryable: true,
  message: error instanceof Error ? error.message : String(error),
})

export const createChatScreenCore = (ports: ChatScreenPorts | null): ChatScreenCore => {
  const assembly: AssemblyState =
    ports === null ? { ready: false, reason: MISSING_PORTS_REASON } : { ready: true, reason: null }

  let state = createWorkbenchState()
  let ime: ImeState = IDLE_IME
  let snapshot: WorkbenchView = selectWorkbench(state, assembly)
  const listeners = new Set<() => void>()
  let unsubscribeStream: (() => void) | null = null
  let cancelTick: (() => void) | null = null
  let disposed = false

  const emit = (): void => {
    snapshot = selectWorkbench(state, assembly)
    for (const listener of [...listeners]) {
      listener()
    }
  }
  const dispatch = (event: WorkbenchEvent): void => {
    state = reduceWorkbench(state, event)
    emit()
  }
  const chat = (event: ChatEvent): void => {
    dispatch({ type: 'chat', event })
  }
  /** 组合态同步：草稿事件带 `composing`，ViewModel 的 submit 守门（I5）才有依据。 */
  const syncComposing = (composing: boolean): void => {
    ime = { ...ime, composing }
    chat({ type: 'draftChange', text: state.chat.composer.draft, composing })
  }

  const runRound = async (params: {
    readonly mode: 'send' | 'regenerate'
    readonly requestId: string
    readonly messageId: string
    readonly epoch: number
    readonly text: string
    readonly regenerateTarget: string
  }): Promise<void> => {
    if (ports === null) {
      return
    }
    if (params.mode === 'send' && ports.stream !== undefined) {
      // 增量只服务于「新发一轮」：重试/重新生成的新版本要让位给整轮落盘后的重灌
      unsubscribeStream = ports.stream.subscribe((event) => {
        if (event.kind !== 'delta') {
          return
        }
        chat({
          type: 'delta',
          nowMs: ports.clock.now(),
          requestId: params.requestId,
          messageId: params.messageId,
          epoch: params.epoch,
          text: event.text,
        })
        // 没有注入调度器时就地判定合并窗口（`shouldFlushStream` 只在 ≥30ms 时提交）
        if (ports.schedule === undefined) {
          chat({ type: 'tick', nowMs: ports.clock.now() })
        }
      })
      if (ports.schedule !== undefined) {
        const activeClock = ports.clock
        cancelTick = ports.schedule(STREAM_FLUSH_MIN_MS, () => {
          chat({ type: 'tick', nowMs: activeClock.now() })
        })
      }
    }
    try {
      const result =
        params.mode === 'send'
          ? await ports.useCases.send(params.text)
          : await ports.useCases.regenerate(params.regenerateTarget)
      if (result.ok) {
        if (params.mode === 'regenerate') {
          // 新回答版本落在会话树里：整段重灌（分支切换器的版本数也跟着变）
          dispatch({ type: 'snapshotLoaded', session: result.session })
          return
        }
        const settled = state.chat.messages.find((message) => message.id === params.messageId)
        chat({ type: 'replyText', messageId: params.messageId, text: result.text })
        dispatch({ type: 'sessionRefreshed', session: result.session })
        // 用户已经按过停止：本地终态已落 stopped（含已收到的半句），不再补终态事件
        // ——晚到的 finish/fail 会被三重校验丢弃，补发只会让 ignoredEvents 变成噪声
        if (settled !== undefined && settled.status === 'stopped') {
          return
        }
        if (result.status === 'error') {
          chat({
            type: 'fail',
            nowMs: ports.clock.now(),
            requestId: params.requestId,
            messageId: params.messageId,
            epoch: params.epoch,
            error: {
              code: 'chat-round-error',
              retryable: true,
              message: result.errorMessage ?? '本轮回答失败（上游或落盘出错）',
            },
          })
          return
        }
        chat({
          type: 'finish',
          nowMs: ports.clock.now(),
          requestId: params.requestId,
          messageId: params.messageId,
          epoch: params.epoch,
          stopReason: result.status === 'stopped' ? 'user' : 'end',
        })
        return
      }
      // 用例层面拒绝（并发被拒 / 会话没了 / 落盘失败）：消息标 error 并给出原因，不重试
      chat({
        type: 'fail',
        nowMs: ports.clock.now(),
        requestId: params.requestId,
        messageId: params.messageId,
        epoch: params.epoch,
        error: { code: result.code, retryable: result.retryable, message: result.message },
      })
    } catch (error) {
      chat({
        type: 'fail',
        nowMs: ports.clock.now(),
        requestId: params.requestId,
        messageId: params.messageId,
        epoch: params.epoch,
        error: toChatError(error, 'chat-round-threw'),
      })
    } finally {
      unsubscribeStream?.()
      unsubscribeStream = null
      cancelTick?.()
      cancelTick = null
    }
  }

  const actions: ChatScreenActions = {
    draftChange(text: string): void {
      chat({ type: 'draftChange', text, composing: ime.composing })
    },

    compositionStart(): void {
      syncComposing(true)
    },

    compositionEnd(): void {
      syncComposing(false)
    },

    submit(): void {
      if (ports === null) {
        return
      }
      // 组合态守门：组合期间的回车属于输入法（选词/上屏），不是发送意图。
      // 判定在 imeGuard.ts（纯函数，用例直接驱动它），这里只消费结果。
      const step = stepIme(ime, { type: 'enter' })
      ime = step.state
      if (!step.send) {
        dispatch({ type: 'imeBlocked' })
        return
      }
      const text = state.chat.composer.draft
      const requestId = ports.ids.next()
      const userMessageId = ports.ids.next()
      const assistantMessageId = ports.ids.next()
      const before = state.chat.messages.length
      const files = ports.pendingFiles?.() ?? []
      chat({
        type: 'submit',
        nowMs: ports.clock.now(),
        requestId,
        userMessageId,
        assistantMessageId,
        text,
        ...(files.length === 0 ? {} : { files }),
      })
      if (state.chat.messages.length === before) {
        // 被 ViewModel 挡下（空内容 / 正在生成），不调用例、不留半条消息
        return
      }
      void runRound({
        mode: 'send',
        requestId,
        messageId: assistantMessageId,
        epoch: state.chat.epoch,
        text,
        regenerateTarget: assistantMessageId,
      })
    },

    stop(): void {
      if (ports === null) {
        return
      }
      const requestId = state.chat.activeRequestId
      if (requestId === null) {
        return
      }
      // 先把界面落到 stopped（保住已收到的内容），再让上游取消；取消结果不改变界面结论
      chat({ type: 'stop', nowMs: ports.clock.now(), requestId })
      void ports.useCases.stop().catch((error: unknown) => {
        dispatch({ type: 'notice', error: toChatError(error, 'chat-stop-threw') })
      })
    },

    retry(messageId?: string): void {
      if (ports === null) {
        return
      }
      if (state.chat.activeRequestId !== null) {
        dispatch({
          type: 'notice',
          error: { code: 'chat-round-busy', retryable: false, message: '当前回答还在生成，先停止再重试' },
        })
        return
      }
      const target = messageId ?? retryTargetOf(selectMessageItems(state.chat))
      if (target === null) {
        dispatch({
          type: 'notice',
          error: { code: 'chat-retry-no-target', retryable: false, message: '没有可重试的回答（只有失败或被停止的回答能重试）' },
        })
        return
      }
      const requestId = ports.ids.next()
      const epoch = state.chat.epoch + 1
      chat({ type: 'beginRound', requestId, epoch })
      void runRound({
        mode: 'regenerate',
        requestId,
        messageId: target,
        epoch,
        text: '',
        regenerateTarget: target,
      })
    },

    switchVersion(messageId: string): void {
      if (ports === null) {
        return
      }
      if (state.chat.activeRequestId !== null) {
        dispatch({
          type: 'notice',
          error: { code: 'chat-round-busy', retryable: false, message: '生成中不能切换分支，先停止本轮' },
        })
        return
      }
      void ports.useCases.switchVersion(messageId).then((result) => {
        if (result.ok) {
          dispatch({ type: 'snapshotLoaded', session: result.session })
          return
        }
        dispatch({
          type: 'notice',
          error: { code: result.code, retryable: false, message: result.message },
        })
      })
    },

    scroll(offsets: { offsetY: number; contentHeight: number; viewportHeight: number }): void {
      if (ports === null) {
        return
      }
      chat({ type: 'scroll', ...offsets, nowMs: ports.clock.now() })
    },

    jumpToBottom(): void {
      if (ports === null) {
        return
      }
      chat({ type: 'jumpToBottom', nowMs: ports.clock.now() })
    },

    dismissError(): void {
      dispatch({ type: 'noticeDismissed' })
      chat({ type: 'dismissError' })
    },

    beginEdit(messageId: string): void {
      // 只有当前可见路径上的**提问**能进编辑态：旧版的编辑按钮只长在 UserMessage 上
      const target = state.chat.messages.find((message) => message.id === messageId)
      if (target === undefined || target.role !== 'user') {
        return
      }
      // 有在飞的一轮时旧版那颗按钮是 disabled（`UserMessage.tsx:255`），这里同样不受理
      if (state.chat.activeRequestId !== null) {
        return
      }
      dispatch({ type: 'editBegin', messageId, draft: target.text })
    },

    changeEditDraft(text: string): void {
      if (state.editing.messageId === null) {
        return
      }
      dispatch({ type: 'editDraftChange', text })
    },

    cancelEdit(): void {
      dispatch({ type: 'editEnd' })
    },

    commitEdit(messageId: string, text: string): void {
      // 不在编辑这条消息 → 串台事件，丢掉（不许拿别的消息的草稿去改它）
      if (state.editing.messageId !== messageId) {
        return
      }
      const content = text.trim()
      if (content === '') {
        // 旧版 `canSend` 要求正文非空（`UserMessage.tsx:117`）：空内容不提交，也不关编辑框
        return
      }
      if (ports === null) {
        return
      }
      const useCase = ports.useCases.edit
      if (useCase === undefined) {
        /*
         * 没有落库通道：只把内存里这条提问的正文换掉，并**明说**没有保存。
         * 不许静默成功 —— 那会让用户以为改完的提问已经写进会话，下次打开却还是旧的。
         */
        chat({ type: 'editText', messageId, text: content })
        dispatch({ type: 'editEnd' })
        dispatch({
          type: 'notice',
          error: {
            code: 'chat-edit-not-persisted',
            retryable: false,
            message: '改动只落在当前界面：本机装配层没有提供「修改提问」的用例，重启后会回到原文',
          },
        })
        return
      }
      void useCase({ messageId, content })
        .then((result) => {
          if (!result.ok) {
            // 用例拒绝：编辑态保持（用户改的字还在），把原因显示出来
            dispatch({
              type: 'notice',
              error: { code: result.code, retryable: false, message: result.message },
            })
            return
          }
          // 成功：整会话重灌（新版本才会出现在可见路径上），编辑态由 snapshotLoaded 一并清掉
          dispatch({ type: 'snapshotLoaded', session: result.session })
        })
        .catch((error: unknown) => {
          dispatch({ type: 'notice', error: toChatError(error, 'chat-edit-failed') })
        })
    },
  }

  const boot = async (): Promise<void> => {
    if (ports === null) {
      return
    }
    dispatch({ type: 'recovery', state: { kind: 'loading' } })
    let recovery: RecoveryState
    try {
      const loaded = await ports.useCases.load()
      if (loaded.ok) {
        dispatch({ type: 'snapshotLoaded', session: loaded.session })
      } else if (loaded.code === 'session-not-found' && ports.onSessionMissing !== undefined) {
        // 降级：这条会话盘上没有了，就当一个全新对话（错误只留日志），并让壳把路由换成新对话
        ports.log?.('chat.session-missing', { sessionId: ports.sessionId, message: loaded.message })
        dispatch({ type: 'snapshotLoaded', session: null })
        ports.onSessionMissing(ports.sessionId)
      } else {
        dispatch({
          type: 'sessionFailed',
          error: { code: loaded.code, retryable: loaded.code !== 'session-not-found', message: loaded.message },
        })
      }
    } catch (error) {
      dispatch({ type: 'sessionFailed', error: toChatError(error, 'session-load-threw') })
    }
    try {
      recovery = await readInterruptedCheckpoints(ports.checkpoints, ports.clock.now())
    } catch (error) {
      // readInterruptedCheckpoints 自己不抛；真抛了也不许当成「没有未保存内容」
      recovery = { kind: 'failed', detail: error instanceof Error ? error.message : String(error) }
    }
    dispatch({ type: 'recovery', state: recovery })
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      if (disposed) {
        return () => {}
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    boot,
    actions,
    dispose(): void {
      disposed = true
      listeners.clear()
      unsubscribeStream?.()
      unsubscribeStream = null
      cancelTick?.()
      cancelTick = null
    },
  }
}
