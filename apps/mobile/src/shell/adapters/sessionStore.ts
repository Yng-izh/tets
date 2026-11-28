/**
 * F12 sessions 的**真实仓储**接线（W14-01 子项 B）。
 *
 * `src/features/sessions/ports/sessionStore.ts` 里已经有编译期断言
 * `SessionRepositorySatisfiesPort`：现有仓储形状满足端口，所以这里**只做收窄**
 * （把 `loadFile` / `pinSession` 这类实现侧多出来的方法挡在业务视野之外），
 * 不重写任何一行读写逻辑 —— 重写就等于两份真源。
 *
 * 前置：一个已打开的 `SqliteDriverPort`（真机 = `expoSqliteDriver`，CI = `memoryDriver`）。
 * 本文件不认识 expo，也不自己开库。
 */
import type { SqliteDriverPort } from '../../../../../src/infrastructure/storage/sqlite/driver.js'
import { createSqliteSessionRepository } from '../../../../../src/infrastructure/storage/sqlite/repository.js'
import type { SqliteSessionRepositoryOptions } from '../../../../../src/infrastructure/storage/sqlite/repository.js'
import type { SessionStorePort } from '../../../../../src/features/sessions/index.js'

export const createMobileSessionStore = (
  driver: SqliteDriverPort,
  options: SqliteSessionRepositoryOptions = {},
): SessionStorePort => {
  const repository = createSqliteSessionRepository(driver, options)
  return {
    loadSessionSummaries: () => repository.loadSessionSummaries(),
    loadSession: (id) => repository.loadSession(id),
    saveSession: async (session) => {
      await repository.saveSession(session)
    },
    renameSession: async (id, title) => {
      await repository.renameSession(id, title)
    },
    deleteSession: async (id) => {
      await repository.deleteSession(id)
    },
  }
}
