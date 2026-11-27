/**
 * 会话存储端口（repository 合同的类型部分，无运行时代码）。
 * 签名与 `chat/db.ts` 现有导出一一对应；合同行为由 `tests/helpers/repository-contract.mjs` 定义，
 * IDB（db.ts）、内存 fake、后续 SQLite 适配器共用同一套件。
 */
import type { Session, SessionSummary } from '../types.js'

/** 文件原件按附件的本地 id 存储，所有引用同一 id 的消息共用一份。 */
export type StoredFile = {
  id: string
  blob: Blob
}

export type SessionRepository = {
  loadSessionSummaries(): Promise<SessionSummary[]>
  loadSession(id: string): Promise<Session | undefined>
  saveSession(session: Session, files?: StoredFile[]): Promise<void>
  pinSession(id: string, pinnedAt: number | undefined): Promise<void>
  renameSession(id: string, title: string): Promise<void>
  deleteSession(sessionId: string): Promise<void>
}

/** 合同套件实际驱动的形状：会话端口 + 读取附件原件（验证字节往返与删除后的清理）。 */
export type SessionRepositoryWithFiles = SessionRepository & {
  loadFile(id: string): Promise<Blob | undefined>
}
