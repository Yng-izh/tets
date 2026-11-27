import { planContinue } from '../../../services/chat/pure/chatPlans.js'
import { chatFail, type ChatResult } from '../domain/result.js'
import { loadSessionOrFail } from './loadSession.js'
import type { ChatPorts } from './ports.js'
import { runRound, type RoundOutcome } from './runRound.js'

/**
 * 用例：续写最后一条未完成的回答。
 *
 * 只续「路径上最后一条、且 canContinueReply 认可」的回答：原消息与开关保留，
 * 新流的内容追加到原块之后（`planContinue` 的既有语义，前缀通过 transport 的
 * `context.prefix` 交给适配层）。
 *
 * 为什么 canContinue 由注入而不是本模块 import：`canContinueReply` 在 `reply.ts`，
 * 依赖链带 i18n，业务层不该被这一串拖进来 —— 与 pure/chatPlans 的约定一致。
 */
export const continueRound = async (
  ports: ChatPorts,
  input: { sessionId: string; messageId: string }
): Promise<ChatResult<RoundOutcome>> => {
  const loaded = await loadSessionOrFail(ports, input.sessionId)
  if (!loaded.ok) {
    return loaded
  }
  const plan = planContinue(loaded.value, input.messageId, {
    ...ports.plan,
    canContinue: ports.canContinue,
  })
  if (!plan) {
    return chatFail(
      'chat-round-not-allowed',
      `消息 ${input.messageId} 不是可续写的回答（未完成、非末条或被拒绝）`,
      input.sessionId
    )
  }
  return runRound(ports, plan)
}
