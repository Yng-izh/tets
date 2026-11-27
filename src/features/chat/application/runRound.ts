// mod-deps: features/messages
import type { RoundPlan } from '../../../services/chat/pure/chatPlans.js'
import type { AssistantMessage, Session } from '../../../services/contracts/chat.js'
import { applyEvent, replaceMessage, settleReply, type SettledStatus } from '../../messages/index.js'
import { toReplyError } from '../domain/replyError.js'
import { chatFail, chatOk, describeError, type ChatResult } from '../domain/result.js'
import { replySwitches } from '../domain/switches.js'
import type { ChatContext } from '../ports/chatTransport.js'
import type { ChatPorts } from './ports.js'

/** 一轮的结局：落盘后的会话、收尾后的回复、终态、以及「这轮到底有没有正文」。 */
export type RoundOutcome = {
  session: Session
  reply: AssistantMessage
  status: SettledStatus
  hasText: boolean
}

const contextOf = (plan: RoundPlan): ChatContext =>
  plan.prefix === undefined
    ? { history: plan.history, question: plan.question }
    : { history: plan.history, question: plan.question, prefix: plan.prefix }

const save = async (ports: ChatPorts, session: Session): Promise<ChatResult<Session>> => {
  try {
    await ports.store.saveSession(session)
    return chatOk(session)
  } catch (error) {
    return chatFail('chat-store-failed', `saveSession failed: ${describeError(error)}`, session.id)
  }
}

/**
 * 一轮请求的完整编排（send / regenerate / continue 共用）：
 * 占用 → 落盘（提问 + pending 回复）→ 流式应用事件 → 收尾 → 再落盘 → 释放。
 *
 * 几个刻意的取舍：
 * - **先落盘再发请求**：中途崩溃 / 被杀进程时，用户看到的是自己刚发的提问，而不是
 *   「消息凭空消失」。代价是失败后会留下一条 error 回复，那正是可重试的锚点。
 * - **占用用 registry.begin 的同步返回值**：并发第二轮的检查与占用必须在同一个同步调用里，
 *   否则两次 await 之间仍会被插进来，两个流写同一条会话。
 * - **停止与正常结束的竞争以取消标记为准**：流结束后再看一次 `cancel.cancelled`，
 *   用户按了停止就是 stopped，不管上游是不是恰好也收了尾。
 * - **失败不吞**：落盘失败直接返回 error 并中断（没有落点的流式内容等于假成功）。
 */
export const runRound = async (ports: ChatPorts, plan: RoundPlan): Promise<ChatResult<RoundOutcome>> => {
  const sessionId = plan.session.id
  const cancel = ports.newCancellation()
  if (!ports.registry.begin(sessionId, cancel)) {
    return chatFail('chat-round-busy', `会话 ${sessionId} 已有一轮在进行中`, sessionId)
  }
  try {
    const started = await save(ports, plan.session)
    if (!started.ok) {
      return started
    }
    let reply = plan.reply
    const blockIndexes = new Map<number, number>()
    let failure: AssistantMessage['error']
    try {
      for await (const event of ports.transport.stream(
        { context: contextOf(plan), switches: replySwitches(reply) },
        cancel
      )) {
        reply = applyEvent({ clock: ports.plan.clock }, { reply, event, blockIndexes })
      }
    } catch (thrown) {
      // 用户停止不是错误：settleReply 会按 stopped 收尾并保留已收到的半句。
      if (!cancel.cancelled) {
        failure = toReplyError(thrown)
      }
    }
    const stopped = cancel.cancelled
    const settled = settleReply(
      { clock: ports.plan.clock },
      {
        reply,
        status: stopped ? 'stopped' : failure ? 'error' : 'done',
        ...(failure === undefined ? {} : { error: failure }),
      }
    )
    const next: Session = {
      ...replaceMessage(plan.session, settled.reply),
      updatedAt: ports.plan.clock.now(),
    }
    const written = await save(ports, next)
    if (!written.ok) {
      return written
    }
    return chatOk({ session: next, reply: settled.reply, status: settled.status, hasText: settled.hasText })
  } finally {
    ports.registry.end(sessionId)
  }
}
