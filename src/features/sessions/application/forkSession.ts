import { toSessionSummary, type SessionSummary } from '../../../services/contracts/chat.js'
import { forkSessionFrom, type SessionIdSource } from '../domain/fork.js'
import { describeError, sessionFail, sessionOk, type SessionResult } from '../domain/result.js'
import { openSession } from './openSession.js'
import type { SessionStorePort } from '../ports/sessionStore.js'
import type { SessionClock } from '../ports/clock.js'

/**
 * 用例：从某条消息处分叉出一个新会话。
 *
 * 顺序：读源会话 → 域内复制可见路径 → 落盘新会话。落盘失败时返回明确错误，
 * 绝不把「只在内存里存在过」的分支当成功（否则用户分出去的分支刷新就没了）。
 */
export const forkSession = async (
  ports: { store: SessionStorePort; clock: SessionClock; ids: SessionIdSource },
  input: { sessionId: string; atMessageId?: string }
): Promise<SessionResult<SessionSummary>> => {
  const opened = await openSession(ports, input.sessionId)
  if (!opened.ok) {
    return opened
  }
  const forked = forkSessionFrom(opened.value, input.atMessageId, ports.ids, ports.clock.now())
  if (!forked) {
    return sessionFail(
      'fork-point-not-found',
      `锚点 ${input.atMessageId ?? '(末条)'} 不在会话 ${input.sessionId} 的可见路径上`,
      input.sessionId
    )
  }
  try {
    await ports.store.saveSession(forked)
  } catch (error) {
    return sessionFail('session-store-failed', `saveSession(fork) failed: ${describeError(error)}`, forked.id)
  }
  return sessionOk(toSessionSummary(forked))
}
