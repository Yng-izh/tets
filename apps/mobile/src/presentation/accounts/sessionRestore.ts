/**
 * 冷启动会话恢复：把 SecureStore 里的会话接回内存（账号快照 + token 槽）。
 *
 * 此前整条路径没人调：`listAccountIds` / `switchAccount` 只在测试里用，所以重启 App 一定掉登录。
 * 本模块只做编排，不碰存储细节、不读时钟（`nowMs` 注入）：
 *   1. `listAccountIds()` 取已存账号。索引按「最近写会话」排序，**最后一个 = 上次活跃的账号**；
 *      从后往前试，索引里有、会话槽已空的悬挂项跳过；
 *   2. `switchAccount(id)` 把会话读回快照（同时让传输层现读的内存 token 就位）；
 *   3. token 已过期（或在 `skewMs` 内）→ 立刻 `refresh()` 一次：
 *      · 成功 → `restored`（`refreshed: true`）；
 *      · 暂时性失败（断网 / 服务端抖动 / 限流）→ 仍算 `restored`（`stale: true`）：断网启动不能掉登录，
 *        之后第一个请求 401 时传输层会再刷新一次；
 *      · 明确被拒（refresh token 过期 / 无效）或根本没有 refresh token → 清本地会话，返回 `expired`，
 *        由壳提示「登录已过期，请重新登录」。
 */
import type { AccountResult, SessionSnapshot, SessionStorePort } from '../../../../../src/features/accounts/index.js'
import { selectNeedsRefresh } from '../../../../../src/features/accounts/index.js'

/** 恢复流程用到的账号服务面（`AccountsService` 结构上满足）。 */
export interface SessionRestoreService {
  getSnapshot(): SessionSnapshot
  switchAccount(accountId: string): Promise<AccountResult>
  refresh(): Promise<AccountResult>
  logout(): Promise<AccountResult>
}

export type SessionRestoreOutcome =
  | { readonly status: 'none' }
  | {
      readonly status: 'restored'
      readonly accountId: string
      readonly refreshed: boolean
      /** 刷新因暂时性故障没成：带着旧 token 进应用（下一次请求会再试）。 */
      readonly stale: boolean
    }
  | { readonly status: 'expired'; readonly accountId: string }

/** 提前量：离过期不足 60 秒就当过期，免得进了应用第一个请求才 401。 */
export const SESSION_RESTORE_SKEW_MS = 60_000

const TRANSIENT_KINDS: ReadonlySet<string> = new Set(['network', 'server', 'rateLimited', 'badResponse', 'staleResult'])

export const restoreAccountSession = async (deps: {
  readonly service: SessionRestoreService
  readonly store: Pick<SessionStorePort, 'listAccountIds'>
  readonly nowMs: () => number
  readonly skewMs?: number
}): Promise<SessionRestoreOutcome> => {
  const { service, store, nowMs } = deps
  const skewMs = deps.skewMs ?? SESSION_RESTORE_SKEW_MS
  // 已经有人登录了（例如用户抢在恢复完成前登录）：不覆盖。
  if (service.getSnapshot().identity !== null) {
    return { status: 'none' }
  }
  let ids: readonly string[]
  try {
    ids = await store.listAccountIds()
  } catch {
    return { status: 'none' }
  }
  let restoredId: string | null = null
  for (let index = ids.length - 1; index >= 0; index -= 1) {
    const id = ids[index]
    if (id === undefined) {
      continue
    }
    const switched = await service.switchAccount(id)
    if (switched.ok) {
      restoredId = id
      break
    }
    // 悬挂索引（会话槽已空）→ 试上一个；其它失败（被换代等）直接放弃，不乱试。
    if (switched.error.kind !== 'notStored') {
      return { status: 'none' }
    }
  }
  if (restoredId === null) {
    return { status: 'none' }
  }
  const snapshot = service.getSnapshot()
  if (snapshot.token === null || !selectNeedsRefresh(snapshot, nowMs(), skewMs)) {
    return { status: 'restored', accountId: restoredId, refreshed: false, stale: false }
  }
  if (snapshot.token.refreshToken === null) {
    await service.logout()
    return { status: 'expired', accountId: restoredId }
  }
  const refreshed = await service.refresh()
  if (refreshed.ok) {
    return { status: 'restored', accountId: restoredId, refreshed: true, stale: false }
  }
  if (TRANSIENT_KINDS.has(refreshed.error.kind)) {
    return { status: 'restored', accountId: restoredId, refreshed: false, stale: true }
  }
  await service.logout()
  return { status: 'expired', accountId: restoredId }
}
