/**
 * F11 的错误码。全部 fail-closed：出问题时拒绝，而不是给一份「看起来有记忆」的空结果。
 *
 * 为什么跨会话记录要抛错而不是过滤：过滤会让上游的串号 bug 永远看不见，
 * 而串号在这里的后果是「A 会话的摘要被 B 会话读到」，属于隐私事故，必须显性失败。
 */
export type MemoryErrorCode =
  /** 没给会话 id（空串 / 全空白）：没有会话就没有「按会话隔离」可言 */
  | 'session-id-required'
  /** 派生存储里出现了别的会话的记录 = 串号 */
  | 'cross-session-entry'
  /** 原文端口返回了别的会话的消息 = 串号（写入方或读入口径不一致） */
  | 'transcript-cross-session'
  /** 派生存储的内容无法解析：不静默当成空（那会让下一轮把整份记忆当没存过） */
  | 'derived-store-corrupt'
  /** 分块预算非法（<=0）：会退化成死循环 / 空摘要 */
  | 'budget-invalid'

export class MemoryError extends Error {
  readonly code: MemoryErrorCode

  constructor(code: MemoryErrorCode, message: string) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
  }
}
