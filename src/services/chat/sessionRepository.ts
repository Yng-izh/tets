import type { Session, SessionSummary } from './types.js'
import type { StoredFile } from './db.js'

/**
 * 会话存储端口（P2-5 设计稿，仅类型，无运行时代码）。
 * 签名与 `chat/db.ts` 现有导出一一对应：现阶段以 db.ts 的函数充当实现（或测试替身），
 * 本切片不改 IndexedDB，也不改 store.ts 的会话 CRUD。
 */
export type SessionRepository = {
  loadSessionSummaries(): Promise<SessionSummary[]>
  loadSession(id: string): Promise<Session | undefined>
  saveSession(session: Session, files?: StoredFile[]): Promise<void>
  pinSession(id: string, pinnedAt: number | undefined): Promise<void>
  renameSession(id: string, title: string): Promise<void>
  deleteSession(sessionId: string): Promise<void>
}

/** 编译期断言：`chat/db.ts` 模块整体满足 SessionRepository（仅类型，不产生运行时导入）。 */
export type DbModuleSatisfiesSessionRepository =
  typeof import('./db.js') extends SessionRepository ? true : never
