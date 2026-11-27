/**
 * W11-07 —— 移动端会话抽屉的展示层控制器（可单测，无 React 依赖的核心 + 一层极薄 hook）。
 *
 * 这个文件回答四个问题，每个都在下面有对应的断言对象：
 *   1. **分组**（今天 / 昨天 / 7 天内 / 按月）：分组规则**不在这里重写**，直接调
 *      `src/features/sessions` 的 `groupSessions` —— 同一条规则只有一份真源。时间与时区
 *      由注入的 `clock` / `startOfDay` 决定，所以「边界时刻」与「时区」都能被断言，
 *      而不是看运行环境的运气。
 *   2. **置顶 / 重命名 / 删除**：走 F01 的公开用例（`renameSession` / `deleteSession`），
 *      本层不直接写存储；置顶是 `saveSession(pinnedAt)` —— 与 W10-06 的口径一致
 *      （缺键即未置顶，`null` 不出键）。
 *   3. **删除的墓碑语义（W10-04）**：删会话 = 先写墓碑 → 再删会话 → 再回收附件字节。
 *      墓碑本体按 `services/chat/protection/deletionContract` 的合同算好（那条合同是纯的，
 *      不碰 idb），落盘交给注入端口。「清空历史」是另一条路：**不写墓碑**（会话还在）。
 *   4. **失败关闭**：任何端口缺失 ⇒ 对应区块 `wired:false`、显示「未接线」、动作返回
 *      `{ok:false, code:'unwired'}`。没有端口时的搜索**不许**降级成本地 substring 过滤。
 *
 * 为什么核心是一个 `createSessionsScreen()` 而不是一个直接读写 React state 的 hook：
 * 这一层的每条规则（墓碑写没写、缺端口怎么拒、分组边界）都必须能在 Node 里跑断言，
 * 而 React 渲染器在单测里既慢又不给结构化证据。hook 只是把控制器接到 `useSyncExternalStore`。
 */
import { useSyncExternalStore } from 'react'

import {
  deleteSession,
  groupSessions,
  listSessions,
  openSession,
  renameSession,
} from '../../features/sessions/index.js'
import type {
  SessionClock,
  SessionGroup,
  SessionStorePort,
} from '../../features/sessions/index.js'
import { objectRef, objectTombstone } from '../../services/chat/protection/deletionContract.js'
import type { SessionSummary } from '../../services/contracts/chat.js'

import {
  blockAvailability,
  describeError,
  screenOk,
  screenRefuse,
  unwiredDetail,
  type AccountScopePort,
  type AttachmentReclaimPort,
  type ClearHistoryPort,
  type ScreenOutcome,
  type SessionAttachmentRefsPort,
  type SessionSearchPort,
  type TombstoneWritePort,
} from './ports.js'

/** 会话抽屉里的六个可禁用区块。id 是稳定标识（界面按它取 testID / 文案）。 */
export const SESSIONS_BLOCK_IDS = [
  'list',
  'rename',
  'pin',
  'delete',
  'clear-history',
  'search',
] as const
export type SessionsBlockId = (typeof SESSIONS_BLOCK_IDS)[number]

const BLOCK_LABELS: Readonly<Record<SessionsBlockId, string>> = {
  list: '会话列表',
  rename: '重命名',
  pin: '置顶',
  delete: '删除会话',
  'clear-history': '清空历史',
  search: '全文搜索',
}

/** 每个区块**必须有**的端口。缺一个就整块禁用（不是「部分可用」）。 */
const BLOCK_REQUIREMENTS: Readonly<Record<SessionsBlockId, readonly string[]>> = {
  list: ['store', 'clock', 'translate'],
  rename: ['store'],
  pin: ['store', 'clock'],
  // 删除要三样：墓碑落盘、原件引用、字节回收。少任何一样都不许删 ——
  // 少了墓碑，恢复会把删掉的会话装回来；少了回收，库里留孤儿字节（W8-14 §2）。
  delete: ['store', 'clock', 'scope', 'tombstones', 'attachmentRefs', 'attachments'],
  'clear-history': ['clearHistory'],
  search: ['search'],
}

export type SessionsScreenPorts = {
  readonly store?: SessionStorePort
  readonly clock?: SessionClock
  /** 分组标签的翻译函数（i18n 由装配层注入；本层不持有文案表）。 */
  readonly translate?: (key: string) => string
  readonly startOfDay?: (atMs: number) => number
  readonly search?: SessionSearchPort
  readonly tombstones?: TombstoneWritePort
  readonly attachmentRefs?: SessionAttachmentRefsPort
  readonly attachments?: AttachmentReclaimPort
  readonly clearHistory?: ClearHistoryPort
  readonly scope?: AccountScopePort
}

export type BlockView = {
  readonly id: SessionsBlockId
  readonly label: string
  readonly wired: boolean
  readonly missing: readonly string[]
  /** 未接线说明（端口齐全时为空串）。界面把它原样画出来，不自己编原因。 */
  readonly note: string
}

/** 全文搜索的四态 + 「未接线」态。没有端口时是 `unwired`，不是「搜到 0 条」。 */
export type SearchView =
  | { readonly kind: 'unwired'; readonly note: string }
  | { readonly kind: 'idle' }
  | { readonly kind: 'searching'; readonly query: string }
  | { readonly kind: 'ok'; readonly query: string; readonly ids: readonly string[] }
  | { readonly kind: 'error'; readonly query: string; readonly detail: string }

/**
 * 屏幕状态。`status` 里 `unwired` 与 `ready` 分开：端口没接时既不是「加载中」也不是
 * 「空列表」—— 空列表会让用户以为会话都没了，那是最坏的降级。
 */
export type SessionsScreenState = {
  readonly status: 'unwired' | 'idle' | 'loading' | 'ready' | 'error'
  readonly groups: readonly SessionGroup[]
  readonly summaries: readonly SessionSummary[]
  readonly query: string
  readonly search: SearchView
  readonly error: { readonly code: string; readonly detail: string } | null
  /** 最近一次被拒的操作：界面据此显示「为什么不让我点」，而不是让按钮点了没反应。 */
  readonly refusal: { readonly code: string; readonly detail: string } | null
  readonly blocks: Readonly<Record<SessionsBlockId, BlockView>>
}

export type SessionDeletionReport = {
  readonly id: string
  /** 实际写下去的墓碑（合同对象）。测试直接断言它的 `objectId` / `reason` / `collected`。 */
  readonly tombstone: unknown
  readonly removedFiles: readonly string[]
  readonly removedAssets: readonly string[]
}

export type SessionsScreen = {
  getState(): SessionsScreenState
  subscribe(listener: () => void): () => void
  refresh(): Promise<ScreenOutcome<readonly SessionSummary[]>>
  setQuery(query: string): Promise<ScreenOutcome<readonly string[]>>
  rename(sessionId: string, title: string): Promise<ScreenOutcome<{ id: string; title: string }>>
  togglePin(sessionId: string): Promise<ScreenOutcome<{ id: string; pinnedAt: number | null }>>
  removeSession(sessionId: string): Promise<ScreenOutcome<SessionDeletionReport>>
  clearHistory(): Promise<ScreenOutcome<{ readonly wroteTombstone: false }>>
}

const blocksOf = (ports: SessionsScreenPorts): Readonly<Record<SessionsBlockId, BlockView>> => {
  const view = {} as Record<SessionsBlockId, BlockView>
  for (const id of SESSIONS_BLOCK_IDS) {
    const requirements = BLOCK_REQUIREMENTS[id]
    const required: Record<string, unknown> = {}
    for (const key of requirements) {
      required[key] = (ports as Record<string, unknown>)[key]
    }
    const availability = blockAvailability(required)
    view[id] = {
      id,
      label: BLOCK_LABELS[id],
      wired: availability.wired,
      missing: availability.missing,
      note: unwiredDetail(availability.missing),
    }
  }
  return view
}

/** 控制器工厂。端口全部可选：缺了就是「未接线」，不是「悄悄地用默认实现顶上」。 */
export const createSessionsScreen = (ports: SessionsScreenPorts): SessionsScreen => {
  const blocks = blocksOf(ports)
  const listeners = new Set<() => void>()

  let state: SessionsScreenState = {
    status: blocks.list.wired ? 'idle' : 'unwired',
    groups: [],
    summaries: [],
    query: '',
    search: blocks.search.wired ? { kind: 'idle' } : { kind: 'unwired', note: blocks.search.note },
    error: null,
    refusal: blocks.list.wired ? null : { code: 'unwired', detail: blocks.list.note },
    blocks,
  }

  const emit = (next: SessionsScreenState): void => {
    state = next
    for (const listener of listeners) {
      listener()
    }
  }

  /** 拒绝一条操作：状态里留下「为什么」，返回明确的失败。**不**返回成功、**不**改列表。 */
  const refuse = <T>(code: 'unwired' | 'failed' | 'rejected', detail: string): ScreenOutcome<T> => {
    emit({ ...state, refusal: { code, detail } })
    return screenRefuse<T>(code, detail)
  }

  /** 区块可用性检查：缺端口直接拒，说明里带上缺了哪些名字。 */
  const requireBlock = (id: SessionsBlockId): ScreenOutcome<true> => {
    const block = blocks[id]
    if (!block.wired) {
      return screenRefuse<true>('unwired', block.note)
    }
    return screenOk(true)
  }

  const refresh = async (): Promise<ScreenOutcome<readonly SessionSummary[]>> => {
    const gate = requireBlock('list')
    if (!gate.ok) {
      emit({ ...state, status: 'unwired', groups: [], summaries: [], refusal: { code: gate.code, detail: gate.detail } })
      return screenRefuse<readonly SessionSummary[]>(gate.code, gate.detail)
    }
    emit({ ...state, status: 'loading', error: null })
    const listed = await listSessions({ store: ports.store as SessionStorePort })
    if (!listed.ok) {
      // 失败关闭：不把「读不出来」折成空列表。
      emit({
        ...state,
        status: 'error',
        error: { code: listed.error.code, detail: listed.error.message },
        refusal: { code: 'failed', detail: listed.error.message },
      })
      return screenRefuse('failed', listed.error.message)
    }
    // 分组输入必须已排序；`groupSessions` 内部会再排一次（分组是「按顺序切段」）。
    const groups = groupSessions(listed.value, {
      clock: ports.clock as SessionClock,
      translate: ports.translate as (key: string) => string,
      ...(ports.startOfDay === undefined ? {} : { startOfDay: ports.startOfDay }),
    })
    emit({ ...state, status: 'ready', summaries: listed.value, groups, error: null, refusal: null })
    return screenOk<readonly SessionSummary[]>(listed.value)
  }

  const setQuery = async (query: string): Promise<ScreenOutcome<readonly string[]>> => {
    const trimmed = query.trim()
    if (trimmed === '') {
      emit({ ...state, query, search: blocks.search.wired ? { kind: 'idle' } : { kind: 'unwired', note: blocks.search.note } })
      return screenOk<readonly string[]>([])
    }
    const gate = requireBlock('search')
    if (!gate.ok) {
      emit({
        ...state,
        query,
        search: { kind: 'unwired', note: gate.detail },
        refusal: { code: gate.code, detail: gate.detail },
      })
      return screenRefuse<readonly string[]>(gate.code, gate.detail)
    }
    emit({ ...state, query, search: { kind: 'searching', query: trimmed } })
    try {
      const ids = await (ports.search as SessionSearchPort).search(trimmed)
      emit({ ...state, query, search: { kind: 'ok', query: trimmed, ids }, refusal: null })
      return screenOk<readonly string[]>(ids)
    } catch (error) {
      const detail = describeError(error)
      emit({ ...state, query, search: { kind: 'error', query: trimmed, detail }, refusal: { code: 'failed', detail } })
      return screenRefuse('failed', detail)
    }
  }

  const rename = async (sessionId: string, title: string): Promise<ScreenOutcome<{ id: string; title: string }>> => {
    const gate = requireBlock('rename')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const renamed = await renameSession({ store: ports.store as SessionStorePort }, sessionId, title)
    if (!renamed.ok) {
      // `session-title-empty` 是「写完等于没写」的拒绝，归 rejected（用户能改），其余归 failed。
      const code = renamed.error.code === 'session-title-empty' ? 'rejected' : 'failed'
      return refuse(code, `${renamed.error.code}: ${renamed.error.message}`)
    }
    await refresh()
    return screenOk(renamed.value)
  }

  const togglePin = async (sessionId: string): Promise<ScreenOutcome<{ id: string; pinnedAt: number | null }>> => {
    const gate = requireBlock('pin')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const store = ports.store as SessionStorePort
    const clock = ports.clock as SessionClock
    const opened = await openSession({ store }, sessionId)
    if (!opened.ok) {
      return refuse('rejected', `${opened.error.code}: ${opened.error.message}`)
    }
    const session = opened.value
    const wasPinned = typeof session.pinnedAt === 'number'
    // W10-06 口径：未置顶 = 缺键。取消置顶要把键**删掉**，留 `pinnedAt: undefined` 或 `null`
    // 都会被列表读成「置顶于 null」。
    const next = { ...session } as Parameters<SessionStorePort['saveSession']>[0]
    if (wasPinned) {
      delete next.pinnedAt
    } else {
      next.pinnedAt = clock.now()
    }
    try {
      await store.saveSession(next)
    } catch (error) {
      return refuse('failed', describeError(error))
    }
    await refresh()
    return screenOk({ id: sessionId, pinnedAt: next.pinnedAt === undefined ? null : next.pinnedAt })
  }

  const removeSession = async (sessionId: string): Promise<ScreenOutcome<SessionDeletionReport>> => {
    const gate = requireBlock('delete')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    const store = ports.store as SessionStorePort
    const scope = ports.scope as AccountScopePort

    // 墓碑必须写明归属：scope 未知就不许删（不猜一个默认账号）。
    let scopeId: string | null
    try {
      scopeId = await scope.currentScopeId()
    } catch (error) {
      return refuse('failed', `读取当前账号失败：${describeError(error)}`)
    }
    if (scopeId === null || scopeId.trim() === '') {
      return refuse('rejected', '当前账号未知（scope 为空）：拒绝删除，避免把 A 的删除记成 B 的')
    }

    const opened = await openSession({ store }, sessionId)
    if (!opened.ok) {
      return refuse('rejected', `${opened.error.code}: ${opened.error.message}`)
    }

    let refs: { readonly fileIds: readonly string[]; readonly assetIds: readonly string[] }
    try {
      refs = await (ports.attachmentRefs as SessionAttachmentRefsPort).refsOf(sessionId)
    } catch (error) {
      return refuse('failed', `读取会话引用的原件失败：${describeError(error)}`)
    }

    const clock = ports.clock as SessionClock
    const tombstone = objectTombstone({
      objectId: objectRef('session', sessionId),
      reason: 'session-delete',
      deletedAt: clock.now(),
      scopeId,
      // `collected` 让审计能回答「这条墓碑带走了哪些字节」——只写 scope 说不出丢了什么。
      collected: [
        ...refs.fileIds.map((id) => objectRef('file', id)),
        ...refs.assetIds.map((id) => objectRef('asset', id)),
      ],
    })

    // 顺序刻意是「先墓碑 → 再删 → 再回收」：中途崩掉时宁可留下「墓碑说删了但列表里还在」
    // （重删一次即可，且恢复不会复活），也不能留下「删了但没墓碑」（一恢复就复活，B12）。
    try {
      await (ports.tombstones as TombstoneWritePort).append([tombstone])
    } catch (error) {
      return refuse('failed', `墓碑写入失败，会话未删除：${describeError(error)}`)
    }

    const removed = await deleteSession({ store }, sessionId)
    if (!removed.ok) {
      return refuse(
        'failed',
        `墓碑已写入，但会话删除失败（可重试同一操作）：${removed.error.code}: ${removed.error.message}`
      )
    }

    let reclaimed: { readonly removedFiles: readonly string[]; readonly removedAssets: readonly string[] }
    try {
      reclaimed = await (ports.attachments as AttachmentReclaimPort).reclaim({
        sessionId,
        scopeId,
        fileIds: refs.fileIds,
        assetIds: refs.assetIds,
      })
    } catch (error) {
      return refuse('failed', `会话已删除、墓碑已写入，但附件字节回收失败（会留下孤儿字节）：${describeError(error)}`)
    }

    await refresh()
    return screenOk({
      id: sessionId,
      tombstone,
      removedFiles: reclaimed.removedFiles,
      removedAssets: reclaimed.removedAssets,
    })
  }

  /**
   * 清空历史：**不写墓碑**。
   *
   * 会话本身还在（只是消息没了），给它写 `session-delete` 墓碑会把一个活着的会话在恢复判定里
   * 标成「已永久删除」—— 用户恢复备份后会发现自己少了会话，而且再也装不回来。
   * 这条边界靠「本函数完全不碰 `ports.tombstones`」保证，单测用调用计数守着。
   */
  const clearHistory = async (): Promise<ScreenOutcome<{ readonly wroteTombstone: false }>> => {
    const gate = requireBlock('clear-history')
    if (!gate.ok) {
      return refuse('unwired', gate.detail)
    }
    try {
      await (ports.clearHistory as ClearHistoryPort).clear()
    } catch (error) {
      return refuse('failed', `清空历史失败：${describeError(error)}`)
    }
    await refresh()
    return screenOk({ wroteTombstone: false as const })
  }

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refresh,
    setQuery,
    rename,
    togglePin,
    removeSession,
    clearHistory,
  }
}

/**
 * React 绑定。只做「订阅 + 拿快照」，不含任何业务判断（那些全在 `createSessionsScreen` 里）。
 *
 * 刻意不用 `useMemo`/`useEffect`：控制器由调用方（页面）**只建一次**再传进来，
 * hook 里再建一次就等于每次渲染都换一个控制器，订阅会被反复拆装。
 */
export const useSessionsScreen = (screen: SessionsScreen): SessionsScreenState =>
  useSyncExternalStore(screen.subscribe, screen.getState, screen.getState)
