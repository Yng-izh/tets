/**
 * 聊天 store 的共享运行时（W8-05）。
 *
 * 为什么需要这一层：`store.ts` 拆成「域切片 + 编排器」之后，有一批东西**不属于任何单一域**，
 * 却被三个以上模块同时用：会话详情的最近使用序（`sessionAccess`）、待落盘的会话集合
 * （`unsavedSessions` / `pendingFiles`）、删除中的会话、正在进行的流、历史世代号
 * （`historyEpoch`，导入与落盘并发时的作废判据）等。它们是模块级可变状态，原先直接写在
 * store.ts 顶部；如果跟着任意一个切片走，另一个切片就会通过「切片 → 切片」引用回去，
 * 依赖图立刻成环（ARCH-CYCLE 会红）。
 *
 * 所以这里收的是「会话缓存的读写原语 + 这些跨域状态」，语义与拆分前**逐行一致**：
 * 状态实例由 `store.ts` 在装配时创建一次（单例），切片之间共享同一份，因此行为不变。
 *
 * 这里**没有**域语义的对外动作（新建会话 / 发送 / 导入都不在这里），那些在 slices/ 与
 * orchestrators/ 里；本文件只提供它们脚下那块地。
 */
import { settleReply } from '../reply.js'
import type { SessionRepositoryWithFiles, StoredFile } from '../storage/sessionRepository.js'
import { toSessionSummary, type AssistantMessage, type Session, type SessionSummary } from '../types.js'
import type { ChatState, StoreGet, StoreSet } from './types.js'

/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5

export type ChatRuntimePorts = {
  get: StoreGet
  set: StoreSet
  subscribe: (listener: (state: ChatState) => void) => () => void
  /** 当前生效的会话存储实现：每次调用都重新取，`configureSessionRepository` 换实现后立即生效 */
  repository: () => SessionRepositoryWithFiles
  /** 存储故障上报（原 `db.reportStorageError` 的口径，store.ts 注入以保证假库能替换） */
  reportStorageError: (action: string) => (error: unknown) => void
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0) || b.updatedAt - a.updatedAt)

/**
 * 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理。
 * 导出的会话快照与落盘都经它，保证「写出去的东西里没有 pending / streaming」。
 */
export const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

export const createChatRuntime = (ports: ChatRuntimePorts) => {
  const { get, set, subscribe, repository, reportStorageError } = ports

  /** 会话详情的最近使用序：值越大越新，淘汰按它从旧到新挑（不是 updatedAt） */
  const sessionAccess = new Map<string, number>()
  const unsavedSessions = new Set<string>()
  /** 保存失败时保留原件，重试成功后才释放。 */
  const pendingFiles = new Map<string, StoredFile[]>()
  const deletingSessions = new Set<string>()
  const deletionTasks = new Set<Promise<boolean>>()
  const streamFlushes = new Map<string, () => void>()
  /** 正在加载的会话详情：同一会话合并并发读取 */
  const sessionLoads = new Map<string, { promise: Promise<void> }>()
  /** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
  const titleRequests = new Set<AbortController>()
  /**
   * 自动标题（Anthropic / OpenAI 兼容模式）已经处理过的会话。
   * 生成成功、失败回退、以及用户手动改名都会加进来，保证同一会话只触发一次、永不覆盖用户的名字。
   */
  const autoTitleDone = new Set<string>()
  /** 正在请求中的自动标题任务：改名 / 删除 / 停止时取消，省掉无用的上游调用 */
  const autoTitleTasks = new Map<string, AbortController>()

  let accessSequence = 0
  /** 历史世代号：导入 / 删除全部会把并发的读写全部作废（epoch 不等就丢弃结果） */
  let historyEpoch = 0
  let initTask: Promise<void> | undefined

  const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

  const getSession = (id: string) => {
    const cache = get().sessionCache
    return Object.hasOwn(cache, id) ? cache[id] : undefined
  }

  const getStreamController = (id: string) => {
    const streams = get().streaming
    return Object.hasOwn(streams, id) ? streams[id] : undefined
  }

  const trimSessionCache = () => {
    const state = get()
    const ids = Object.keys(state.sessionCache)
    if (ids.length <= SESSION_CACHE_LIMIT) {
      return
    }
    const removable = ids
      .filter(
        (id) =>
          id !== state.activeId &&
          !Object.hasOwn(state.streaming, id) &&
          !unsavedSessions.has(id) &&
          !deletingSessions.has(id)
      )
      .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
    const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
    for (const id of evicted) {
      sessionAccess.delete(id)
    }
    if (evicted.size > 0) {
      set({
        sessionCache: Object.fromEntries(
          Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
        ),
      })
    }
  }

  const updateSession = (id: string, update: (session: Session) => Session) =>
    set((state) => {
      const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
      if (!previous) {
        return state
      }
      const session = update(previous)
      if (session === previous) {
        return state
      }
      return {
        sessionCache: { ...state.sessionCache, [id]: session },
        sessions: sameSummary(previous, session)
          ? state.sessions
          : sortSessions(
              state.sessions.map((summary) =>
                summary.id === id ? toSessionSummary(session) : summary
              )
            ),
      }
    })

  const updateReply = (sessionId: string, reply: AssistantMessage) =>
    updateSession(sessionId, (session) => ({
      ...session,
      messages: session.messages.map((message) =>
        message.id === reply.id
          ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
          : message
      ),
    }))

  /** 落盘一次会话详情：保存失败保留会话与原件，记进 sessionSaveErrors 等保存入口重试 */
  const persist = (sessionId: string) => {
    const session = getSession(sessionId)
    if (session) {
      unsavedSessions.add(sessionId)
      if (deletingSessions.has(sessionId)) {
        return
      }
      const epoch = historyEpoch
      const files = pendingFiles.get(sessionId)
      void repository()
        .saveSession(session, files)
        .then(() => {
          if (epoch !== historyEpoch || !getSession(sessionId)) {
            return
          }
          if (pendingFiles.get(sessionId) === files) {
            pendingFiles.delete(sessionId)
          }
          if (getSession(sessionId) === session) {
            unsavedSessions.delete(sessionId)
            set((state) => ({
              sessionSaveErrors: Object.fromEntries(
                Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
              ),
            }))
            trimSessionCache()
          }
        })
        .catch((error: unknown) => {
          reportStorageError('save session')(error)
          if (epoch === historyEpoch && getSession(sessionId)) {
            set((state) => ({
              sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
            }))
          }
        })
    }
  }

  /** 保存失败后重试（界面上的「重试保存」入口） */
  const retrySaveSessions = () => {
    if (!get().importingHistory) {
      unsavedSessions.forEach(persist)
    }
  }

  /** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
  const bindChatPersistence = () => {
    const save = () => {
      if (get().importingHistory) {
        return
      }
      for (const [id, flush] of streamFlushes) {
        flush()
        persist(id)
      }
      for (const id of unsavedSessions) {
        if (!streamFlushes.has(id)) {
          persist(id)
        }
      }
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        save()
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', save)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', save)
    }
  }

  /** 等所有回复的收尾（落盘）完成；给定会话时只等它自己 */
  const waitForIdle = (sessionId?: string) =>
    new Promise<void>((resolve) => {
      const isIdle = (state: ChatState) =>
        sessionId === undefined
          ? Object.keys(state.streaming).length === 0
          : !Object.hasOwn(state.streaming, sessionId)
      if (isIdle(get())) {
        resolve()
        return
      }
      const unsubscribe = subscribe((state) => {
        if (isIdle(state)) {
          unsubscribe()
          resolve()
        }
      })
    })

  /**
   * 本会话能否开始新一轮（重新生成 / 编辑 / 继续 / 补传重试 / 切版本 / 向已有会话发送共用的入口守卫）：
   * 不在导入历史、不在删除中、会话存在且没有进行中的流。可以则返回会话，否则 undefined。
   */
  const canStartRound = (sessionId: string): Session | undefined => {
    if (get().importingHistory || deletingSessions.has(sessionId)) {
      return undefined
    }
    const session = getSession(sessionId)
    return session && !getStreamController(sessionId) ? session : undefined
  }

  return {
    // ── 状态容器（跨域共享，切片只经这里读写）───────────────────────────────
    sessionAccess,
    unsavedSessions,
    pendingFiles,
    deletingSessions,
    deletionTasks,
    streamFlushes,
    sessionLoads,
    titleRequests,
    autoTitleDone,
    autoTitleTasks,
    // ── 历史世代号 / 初始化任务（导入与删除全部会作废在飞的读写）─────────────
    currentEpoch: () => historyEpoch,
    bumpEpoch: () => {
      historyEpoch += 1
    },
    getInitTask: () => initTask,
    setInitTask: (task: Promise<void> | undefined) => {
      initTask = task
    },
    // ── 会话缓存原语 ──────────────────────────────────────────────────────
    sortSessions,
    sameSummary,
    getSession,
    getStreamController,
    touchSession,
    trimSessionCache,
    updateSession,
    updateReply,
    persist,
    retrySaveSessions,
    bindChatPersistence,
    waitForIdle,
    canStartRound,
  }
}

export type ChatRuntime = ReturnType<typeof createChatRuntime>
