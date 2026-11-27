/**
 * 会话域切片（W8-05）：会话列表与当前会话的对外动作。
 *
 * 范围：新建 / 选择 / 置顶 / 改名 / 删除 / 首次加载 / 详情按需加载 / 按时间分组。
 * 不在这里的：消息树（messagesSlice）、草稿提交（draftSlice）、请求生命周期（streamOrchestrator）。
 *
 * 这里没有自己的 zustand 实例，也没有 import `store.ts`：状态读写全部走注入的
 * `get` / `set` 与共享运行时（`runtime.ts`），所以本文件可以被单独 `createStore` 驱动，
 * 也不会和 store.ts 形成依赖环。
 */
import { normalizeSession, type SessionDamageReporter } from '../branches.js'
import { clearDraft } from '../drafts.js'
import type { SessionGroupLabelKey } from '../pureSessions.js'
import { groupSessions } from '../sessionGroups.js'
import type { SessionRepositoryWithFiles } from '../storage/sessionRepository.js'
import type { ChatDiagnostics, ChatState, StoreGet, StoreSet } from './types.js'
import { settleInterrupted, type ChatRuntime } from './runtime.js'

/**
 * 自动标题（`autoTitleTasks` / `autoTitleDone`）与等待提示（`titleRequests`）的取消登记都在运行时里：
 * 改名与删除必须撤掉本轮标题写入，否则上游晚到的标题会盖掉用户刚改的名字。
 */
export type SessionsSlicePorts = {
  get: StoreGet
  set: StoreSet
  runtime: ChatRuntime
  /** 当前生效的会话存储实现（`configureSessionRepository` 换实现后立即生效） */
  repository: () => SessionRepositoryWithFiles
  reportStorageError: (action: string) => (error: unknown) => void
  /**
   * 读到损坏数据的诊断上报（issue #28：只记字段 / 动作 / 条数，**不记正文**）。
   * 从装配处注入而不是在这里 import 采集器：切片位于 `chat/slices/`，它对
   * `../../diagnostics/collector.js` 的引用会与既有用例的采集器替身（按说明符精确匹配）撞上，
   * 而那些替身没有 `recordError`。注入后这里的口径与拆分前完全一致（同一函数、同一 stage）。
   */
  reportSessionDamage: SessionDamageReporter
  /** 诊断写入口（见 types.ts 的 ChatDiagnostics：注入以保证采集器替身边界不变） */
  diagnostics: ChatDiagnostics
}

export const createSessionsSlice = (ports: SessionsSlicePorts) => {
  const { get, set, runtime, repository, reportStorageError, reportSessionDamage, diagnostics } =
    ports
  const { recordAction } = diagnostics

  /** 首次加载会话列表：同一时刻只跑一次，导入造成的世代变化会作废本次结果 */
  const initChat = (): Promise<void> => {
    if (get().ready) {
      return Promise.resolve()
    }
    const pending = runtime.getInitTask()
    if (pending) {
      return pending
    }
    const epoch = runtime.currentEpoch()
    set({ initError: false })
    const task = (async () => {
      try {
        const summaries = await repository().loadSessionSummaries()
        if (epoch === runtime.currentEpoch()) {
          set({ ready: true, sessions: runtime.sortSessions(summaries) })
        }
      } catch (error) {
        if (epoch === runtime.currentEpoch()) {
          set({ initError: true })
          reportStorageError('read local sessions')(error)
        }
      } finally {
        if (epoch === runtime.currentEpoch()) {
          runtime.setInitTask(undefined)
        }
      }
    })()
    runtime.setInitTask(task)
    return task
  }

  /** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
  const ensureSessionLoaded = (id: string): Promise<void> => {
    if (runtime.getSession(id)) {
      return Promise.resolve()
    }
    const pending = runtime.sessionLoads.get(id)
    if (pending) {
      return pending.promise
    }
    const epoch = runtime.currentEpoch()
    set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
    const load = { promise: Promise.resolve() }
    runtime.sessionLoads.set(id, load)
    load.promise = (async () => {
      try {
        const stored = await repository().loadSession(id)
        if (epoch !== runtime.currentEpoch() || runtime.sessionLoads.get(id) !== load) {
          return
        }
        const summary = get().sessions.find((session) => session.id === id)
        if (!summary) {
          return
        }
        if (!stored) {
          throw new Error(`Session ${id} is missing from local storage`)
        }
        const settled = settleInterrupted(normalizeSession(stored, reportSessionDamage))
        // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
        const session = runtime.sameSummary(settled, summary) ? settled : { ...settled, ...summary }
        runtime.touchSession(id)
        set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
        if (session !== stored) {
          runtime.persist(id)
        }
        runtime.trimSessionCache()
      } catch (error) {
        if (epoch === runtime.currentEpoch() && runtime.sessionLoads.get(id) === load) {
          set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
          reportStorageError('read session')(error)
        }
      } finally {
        if (runtime.sessionLoads.get(id) === load) {
          runtime.sessionLoads.delete(id)
        }
      }
    })()
    return load.promise
  }

  const newChat = () => {
    if (!get().importingHistory) {
      set({ activeId: null })
      runtime.trimSessionCache()
    }
  }

  const selectSession = (id: string) => {
    if (get().activeId !== id) {
      /**
       * 切换会话的埋点（母单 #301 维度 2）：一个键切不出维度，所以按这件事的真实语义补两个
       * 可切片字段 —— `cacheHit`（目标详情是否已在内存：没命中就要等一次读库，切会话"卡一下"
       * 只有这一位能分开）与 `stage`（同一条动作链落在会话域）。
       */
      recordAction('nav', 'select-session', {
        sessions: get().sessions.length,
        cacheHit: runtime.getSession(id) !== undefined,
        stage: 'session.select',
      })
    }
    if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
      runtime.touchSession(id)
      set({ activeId: id })
      void ensureSessionLoaded(id)
      runtime.trimSessionCache()
    }
  }

  const pinSession = (id: string) => {
    if (get().importingHistory || runtime.deletingSessions.has(id)) {
      return
    }
    const session = get().sessions.find((item) => item.id === id)
    if (!session) {
      return
    }
    const pinnedAt = session.pinnedAt === undefined ? Date.now() : undefined
    set((state) => ({
      sessions: runtime.sortSessions(
        state.sessions.map((item) => (item.id === id ? { ...item, pinnedAt } : item))
      ),
    }))
    void repository()
      .pinSession(id, pinnedAt)
      .catch(reportStorageError('pin session'))
  }

  const renameSession = (id: string, title: string) => {
    if (get().importingHistory || runtime.deletingSessions.has(id)) {
      return
    }
    const controller = runtime.getStreamController(id)
    if (controller) {
      runtime.titleRequests.delete(controller)
    }
    // 用户手动改名（含主动清空）：本轮原生标题写入取消，本地自动标题也不再触发或覆盖
    runtime.autoTitleDone.add(id)
    runtime.autoTitleTasks.get(id)?.abort()
    if (runtime.getSession(id)) {
      runtime.updateSession(id, (session) => ({ ...session, title }))
      runtime.persist(id)
    } else {
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === id ? { ...session, title } : session
        ),
      }))
      void repository()
        .renameSession(id, title)
        .catch(reportStorageError('rename session'))
    }
  }

  /**
   * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
   * 同一服务端文件可能被多个会话引用，不维护引用计数。
   */
  const removeSession = (id: string): Promise<boolean> => {
    const task = removeSessionData(id).finally(() => runtime.deletionTasks.delete(task))
    runtime.deletionTasks.add(task)
    return task
  }

  const removeSessionData = async (id: string): Promise<boolean> => {
    if (get().importingHistory || runtime.deletingSessions.has(id)) {
      return false
    }
    const epoch = runtime.currentEpoch()
    runtime.deletingSessions.add(id)
    try {
      runtime.getStreamController(id)?.abort()
      runtime.autoTitleTasks.get(id)?.abort()
      // 等本会话的流收尾，避免删除之后又被收尾保存写回来。
      await runtime.waitForIdle(id)
      if (epoch !== runtime.currentEpoch()) {
        return false
      }
      await repository().deleteSession(id)
      if (epoch !== runtime.currentEpoch()) {
        return true
      }
      runtime.autoTitleDone.delete(id)
      runtime.autoTitleTasks.delete(id)
      runtime.sessionLoads.delete(id)
      runtime.sessionAccess.delete(id)
      runtime.unsavedSessions.delete(id)
      runtime.pendingFiles.delete(id)
      clearDraft(id)
      set((state) => ({
        sessions: state.sessions.filter((session) => session.id !== id),
        sessionCache: Object.fromEntries(
          Object.entries(state.sessionCache).filter(([key]) => key !== id)
        ),
        sessionLoadErrors: Object.fromEntries(
          Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
        ),
        sessionSaveErrors: Object.fromEntries(
          Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
        ),
        activeId: state.activeId === id ? null : state.activeId,
      }))
      return true
    } catch (error) {
      reportStorageError('delete session')(error)
      return false
    } finally {
      runtime.deletingSessions.delete(id)
      // 删除失败时保留会话，并保存停止生成后的最新状态。
      if (runtime.getSession(id)) {
        if (get().importingHistory) {
          runtime.unsavedSessions.add(id)
        } else {
          runtime.persist(id)
        }
      }
    }
  }

  /**
   * 侧栏分组视图（今天 / 昨天 / 7 天内 / 30 天内 / 按月）：
   * 分组规则本身是纯函数（`pureSessions.ts`），这里只把「当前会话列表」接进去，
   * 免得每个调用方自己从 state 里捞 `sessions` 再自己算。
   */
  const groupedSessions = (
    now: number,
    t?: (key: SessionGroupLabelKey) => string
  ): ReturnType<typeof groupSessions> => groupSessions(get().sessions, now, t)

  return {
    initChat,
    ensureSessionLoaded,
    newChat,
    selectSession,
    pinSession,
    renameSession,
    removeSession,
    groupedSessions,
  }
}

export type SessionsSlice = ReturnType<typeof createSessionsSlice>

/** 切片自带的初始状态：`store.ts` 组合成整份状态时用它（字段与拆分前一致） */
export const sessionsInitialState: Pick<
  ChatState,
  | 'ready'
  | 'initError'
  | 'importingHistory'
  | 'sessions'
  | 'sessionCache'
  | 'sessionLoadErrors'
  | 'sessionSaveErrors'
  | 'activeId'
> = {
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
}
