import type { SessionRepositoryWithFiles } from './storage/sessionRepository.js'

/**
 * 会话存储端口：类型已迁入 `./storage/`，此处再导出以保持现有导入路径可用（本切片不改 IndexedDB，也不改 store.ts）。
 */
export type { SessionRepository, SessionRepositoryWithFiles } from './storage/sessionRepository.js'

/** 编译期断言：`chat/db.ts` 模块整体满足 SessionRepository（含 loadFile；仅类型，不产生运行时导入）。 */
export type DbModuleSatisfiesSessionRepository =
  typeof import('./db.js') extends SessionRepositoryWithFiles ? true : never
