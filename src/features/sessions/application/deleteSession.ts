import { describeError, sessionFail, sessionOk, type SessionResult } from '../domain/result.js'
import { openSession } from './openSession.js'
import type { SessionStorePort } from '../ports/sessionStore.js'

/**
 * 用例：删除会话。
 *
 * 先 open：删除一个不存在的 id 必须报出来，不能当成功。真删了之后调用方拿到的是
 * 「已删除的 id」，列表刷新与附件回收都靠它；如果这里对不存在的 id 也返回成功，
 * 一次误删重试就会被记成两次成功，问题在数据层再也查不出来。
 *
 * 跨域协调（附件原件回收 / 进行中请求中止）不在这里：按 05 §4 的边界，
 * 那是装配层用会话删除事件去做的事，F01 只负责会话元数据本身。
 */
export const deleteSession = async (
  ports: { store: SessionStorePort },
  sessionId: string
): Promise<SessionResult<{ id: string }>> => {
  const opened = await openSession(ports, sessionId)
  if (!opened.ok) {
    return opened
  }
  try {
    await ports.store.deleteSession(sessionId)
  } catch (error) {
    return sessionFail('session-store-failed', `deleteSession failed: ${describeError(error)}`, sessionId)
  }
  return sessionOk({ id: sessionId })
}
