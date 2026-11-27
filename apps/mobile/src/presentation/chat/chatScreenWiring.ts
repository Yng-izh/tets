/**
 * 把**装配好的容器**接成聊天工作台的端口（W11-06）。
 *
 * 这是本 WP 唯一碰容器的文件，也是唯一 import `src/shell/composeRoot.js` 的地方 ——
 * 而且只用 `import type`（编译后不留运行时依赖），presentation 的其余部分对容器一无所知。
 *
 * 为什么折算放在这里而不是 core 里：
 *   · 用例的返回形状（`ChatResult<RoundOutcome>` / `SessionResult` / `MessageResult`）属于**领域契约**，
 *     界面只该看见「成功/失败 + 正文 + 新会话」。把三层 `.ok/.value/.error` 的翻译压在这一层，
 *     core 与测试就能用一句 `{ ok: true, session, text }` 驱动，不必伪造领域对象；
 *   · 「重新生成」「切版本」都要拿当前会话当入参，会话引用只有装配层持有（界面不缓存领域对象）。
 *
 * 类型全部**从容器的返回类型推**（`Awaited<ReturnType<…>>`），不 import `src/services/contracts/*`：
 * D01 要求跨模块只走公开 API，推导出来的就是公开 API 的类型本身。
 *
 * 三个**故意没接**的端口（失败关闭，不是遗漏；详见 W11-06-REPORT.md）：
 *   1. `checkpoints`（中断检查点）：容器没有暴露 `recoverInterruptedCheckpoints`，而且 `store.ts` 在
 *      检查点依赖缺失时返回 `[]` —— 那会被界面读成「没有未保存内容」，正是失败关闭禁止的假结论。
 *      宁可不接（界面显示「本机装配未完成」），也不拿一个会说空话的端口顶上。
 *   2. `stream`（流式增量）：`features.chat.send` 只暴露整轮结果，增量回调没有出口。
 *      因此本机今天表现为「一轮结束后一次显示」，界面不会声称自己在流式接收。
 *   3. `schedule`（合并刷新定时器）：缺省时 core 在增量到达时就地判定 30ms 合并窗口，不需要定时器。
 */
import type { RootContainer } from '../../shell/composeRoot.js'
import { getReplyText } from '../../../../../src/services/chat/pure/reply.js'
import type {
  ChatScreenPorts,
  RoundResultView,
  SessionLoadResultView,
  VersionSwitchResultView,
} from './chatScreenCore.js'

/** 会话类型：直接取「打开会话」成功时的值类型（= 公开契约里的 Session） */
type OpenOutcome = Awaited<ReturnType<RootContainer['features']['sessions']['open']>>
type Session = Extract<OpenOutcome, { ok: true }>['value']
/** 一轮的结果与它里面的回复（正文取 `getReplyText(reply)`，与气泡同一口径） */
type SendOutcome = Awaited<ReturnType<RootContainer['features']['chat']['send']>>
type Round = Extract<SendOutcome, { ok: true }>['value']
type Reply = Round['reply']

/** 这些失败重试没有意义（并发被占 / 用户取消 / 空文本）：界面不该给「重试」按钮。 */
const NON_RETRYABLE: readonly string[] = ['chat-session-busy', 'chat-busy', 'chat-cancelled', 'chat-empty-text']

/** 回复上的错误字段在不同契约里是字符串或 `{code,message}`：两种都读得出来，读不出来给 null（不编）。 */
const errorTextOf = (error: Reply['error']): string | null => {
  const value: unknown = error
  if (typeof value === 'string') {
    return value
  }
  if (value !== null && typeof value === 'object' && typeof (value as { message?: unknown }).message === 'string') {
    return (value as { message: string }).message
  }
  return null
}

export type ChatScreenWiringOptions = {
  /** null = 全新对话（盘上还没有会话）；不是失败，也不是「读不到」 */
  readonly sessionId: string | null
  readonly insets?: { readonly top: number; readonly bottom: number }
}

/**
 * 由容器造一份端口。**每屏实例化一次**，返回值放进 `ChatScreenPortsProvider`
 * （端口对象身份必须稳定：`useChatScreen` 用它决定要不要重建 core）。
 */
export const createChatScreenPorts = (container: RootContainer, options: ChatScreenWiringOptions): ChatScreenPorts => {
  /** 当前会话（装配层持有；界面不缓存领域对象）。null = 还没聊过 */
  let current: Session | null = null

  const toRoundView = (round: Round): RoundResultView => {
    current = round.session
    return {
      ok: true,
      session: round.session,
      replyId: round.reply.id,
      text: getReplyText(round.reply),
      status: round.status,
      errorMessage: errorTextOf(round.reply.error),
    }
  }

  const failure = (code: string, message: string): RoundResultView => ({
    ok: false,
    code,
    message,
    retryable: !NON_RETRYABLE.includes(code),
  })

  return {
    sessionId: options.sessionId ?? 'new',
    ...(options.insets === undefined ? {} : { insets: options.insets }),
    clock: container.ports.clock,
    ids: container.ports.ids,
    useCases: {
      async load(): Promise<SessionLoadResultView> {
        if (options.sessionId === null) {
          // 全新对话：不编一个空会话（那会让界面以为盘上已经有了），如实返回 null
          return { ok: true, session: null }
        }
        try {
          const opened = await container.features.sessions.open(options.sessionId)
          if (!opened.ok) {
            return { ok: false, code: opened.error.code, message: opened.error.message }
          }
          current = opened.value
          return { ok: true, session: opened.value }
        } catch (error) {
          return {
            ok: false,
            code: 'session-store-failed',
            message: error instanceof Error ? error.message : String(error),
          }
        }
      },

      async send(text: string): Promise<RoundResultView> {
        try {
          const result = await container.features.chat.send({ session: current, text, files: [] })
          return result.ok ? toRoundView(result.value) : failure(result.error.code, result.error.message)
        } catch (error) {
          return failure('chat-transport-failed', error instanceof Error ? error.message : String(error))
        }
      },

      async stop(): Promise<{ ok: boolean; message: string | null }> {
        if (current === null) {
          return { ok: false, message: '当前没有会话可停止' }
        }
        try {
          const result = await container.features.chat.stop(current.id)
          return result.ok ? { ok: true, message: null } : { ok: false, message: result.error.message }
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) }
        }
      },

      async regenerate(messageId: string): Promise<RoundResultView> {
        if (current === null) {
          return { ok: false, code: 'chat-no-session', message: '还没有会话，无法重新生成', retryable: false }
        }
        try {
          const result = await container.features.chat.regenerate({ sessionId: current.id, messageId })
          return result.ok ? toRoundView(result.value) : failure(result.error.code, result.error.message)
        } catch (error) {
          return failure('chat-transport-failed', error instanceof Error ? error.message : String(error))
        }
      },

      async switchVersion(messageId: string): Promise<VersionSwitchResultView> {
        if (current === null) {
          return { ok: false, code: 'session-missing', message: '还没有会话可切换版本' }
        }
        const selected = container.features.messages.selectVersion({ session: current, messageId })
        if (!selected.ok) {
          return { ok: false, code: selected.error.code, message: selected.error.message }
        }
        try {
          // 切版本只改「可见路径」，**必须落盘**才算切成功：落盘失败就报错，不改内存里的 current
          // （messages 特性没有 save 用例，落盘只能走会话仓储端口；这是 W11-08 之外的缺口，
          //  已写进报告，不在本 WP 里给 messages 加用例）
          await container.ports.features.sessions.store.saveSession(selected.value)
        } catch (error) {
          return {
            ok: false,
            code: 'session-store-failed',
            message: error instanceof Error ? error.message : String(error),
          }
        }
        current = selected.value
        return { ok: true, session: selected.value }
      },
    },
  }
}
