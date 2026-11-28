/**
 * 账号服务（F05）：login / register / logout / refresh / bind。
 *
 * 三条硬要求，按实现顺序说明「为什么这么写」：
 *
 * 1. **退出与切号必须清理账号缓存并取消进行中请求。**
 *    - 取消：所有在途请求都挂在一个 `CancelScope` 上，退出 / 切号时一次性 `cancel()`，
 *      传输层据此中断（AbortSignal）。
 *    - 清理：先 `emit` 换代快照（代数 +1），再清缓存与落库。顺序不能反 —— 反过来的话，
 *      清理期间回来的旧结果看到的仍是「旧代数 = 当前代数」，会把自己写回去。
 *
 * 2. **旧任务不得回写。**
 *    取消是尽力而为（传输层可能已经收完响应），所以每一条写入路径在**落库前**再校验一次代数；
 *    代数不符就丢弃结果并返回 `staleResult`。`commitSignIn` 里还有一步补偿：
 *    万一代数是在「已写库、还没落快照」这个窗口里变的，就把刚写的 token 删掉。
 *
 * 3. **token 与模型 Key 分槽。**
 *    token 只走 `store.writeSession` / `dropSession`；模型 Key 只走 `store.writeModelKey`。
 *    两条路径互不调用，`apply*` 纯函数也只改自己那个槽。
 */
import type { AccountCachePort, AccountGateway, CancelScope, GatewayOutcome, SessionStorePort } from './ports.js'
import { createCancelScope } from './ports.js'
import type {
  AccountErrorBody,
  AccountIdentity,
  AccountPhase,
  AccountResult,
  AuthTokens,
  BindInput,
  LoginInput,
  ModelKeySlot,
  RegisterInput,
  SessionSnapshot,
  StoredSession,
  TokenSlot,
} from './types.js'
import { AccountError } from './types.js'
import {
  applyFailure,
  applyIdentity,
  applyModelKey,
  applySignedIn,
  applySignedOut,
  applySwitchedIn,
  applyTokenRefresh,
  beginTransition,
  createInitialSnapshot,
  emptyModelKeySlot,
  isStaleEpoch,
} from './pure/sessionMachine.js'

/** 哪一类操作被判定为旧代（诊断用：区分「登录结果被丢」还是「刷新结果被丢」） */
export type AccountOperation = 'login' | 'register' | 'refresh' | 'bind' | 'switch'

export interface StaleReport {
  readonly operation: AccountOperation
  readonly expectedEpoch: number
  readonly currentEpoch: number
}

export interface AccountsDeps {
  readonly gateway: AccountGateway
  readonly store: SessionStorePort
  readonly cache: AccountCachePort
  /** 旧结果被丢弃时的回调（诊断/埋点用；不传也不影响正确性） */
  readonly onStale?: (report: StaleReport) => void
}

export interface AccountsService {
  getSnapshot(): SessionSnapshot
  subscribe(listener: () => void): () => void
  login(input: LoginInput): Promise<AccountResult>
  register(input: RegisterInput): Promise<AccountResult>
  refresh(): Promise<AccountResult>
  bind(input: BindInput): Promise<AccountResult>
  logout(): Promise<AccountResult>
  switchAccount(accountId: string): Promise<AccountResult>
  setModelKey(key: string | null): Promise<void>
  cancelInFlight(): void
  inFlightCount(): number
}

const toErrorBody = (error: unknown): AccountErrorBody => {
  if (error instanceof AccountError) {
    return {
      kind: error.kind,
      message: error.message,
      status: error.status === null ? undefined : error.status,
      ...(error.challengeToken === undefined ? {} : { challengeToken: error.challengeToken }),
      ...(error.twoFactorRequired === undefined ? {} : { twoFactorRequired: error.twoFactorRequired }),
    }
  }
  if (error instanceof Error) {
    return { kind: 'network', message: error.message }
  }
  return { kind: 'network', message: '未知的账号错误' }
}

const toTokenSlot = (tokens: AuthTokens): TokenSlot => ({
  accessToken: tokens.accessToken,
  refreshToken: tokens.refreshToken,
  expiresAtMs: tokens.expiresAtMs,
})

export const createAccountsService = (deps: AccountsDeps): AccountsService => {
  const { gateway, store, cache, onStale } = deps
  let snapshot = createInitialSnapshot()
  const listeners = new Set<() => void>()
  const inFlight = new Set<CancelScope>()

  const emit = (next: SessionSnapshot): void => {
    snapshot = next
    for (const listener of listeners) {
      listener()
    }
  }

  const track = (): CancelScope => {
    const scope = createCancelScope()
    inFlight.add(scope)
    return scope
  }

  const release = (scope: CancelScope): void => {
    inFlight.delete(scope)
  }

  const cancelAll = (): void => {
    const scopes = [...inFlight]
    inFlight.clear()
    for (const scope of scopes) {
      scope.cancel()
    }
  }

  const startTransition = (phase: AccountPhase): number => {
    const next = beginTransition(snapshot, phase)
    emit(next)
    return next.epoch
  }

  const staleResult = (operation: AccountOperation, expectedEpoch: number): AccountResult => {
    if (onStale !== undefined) {
      onStale({ operation, expectedEpoch, currentEpoch: snapshot.epoch })
    }
    return {
      ok: false,
      error: { kind: 'staleResult', message: `${operation} 结果所属的会话已换代（第 ${expectedEpoch} 代 → 第 ${snapshot.epoch} 代），已丢弃` },
    }
  }

  const applyOrStale = (operation: AccountOperation, expectedEpoch: number, applied: { applied: boolean; snapshot: SessionSnapshot }): AccountResult => {
    if (!applied.applied) {
      return staleResult(operation, expectedEpoch)
    }
    emit(applied.snapshot)
    return { ok: true, snapshot: applied.snapshot }
  }

  const fail = (operation: AccountOperation, expectedEpoch: number, error: AccountErrorBody): AccountResult => {
    const applied = applyFailure(snapshot, expectedEpoch, error)
    if (!applied.applied) {
      return staleResult(operation, expectedEpoch)
    }
    emit(applied.snapshot)
    return { ok: false, error }
  }

  /** 新会话落位：**写库前**再校验一次代数，写库后再校验一次，代变了就把刚写的删掉 */
  const commitSignIn = async (
    operation: AccountOperation,
    expectedEpoch: number,
    tokens: AuthTokens,
    identity: AccountIdentity,
  ): Promise<AccountResult> => {
    if (isStaleEpoch(snapshot, expectedEpoch)) {
      return staleResult(operation, expectedEpoch)
    }
    const token = toTokenSlot(tokens)
    await store.writeSession({ identity, token })
    if (isStaleEpoch(snapshot, expectedEpoch)) {
      // 写库与换代撞上了：把刚写的会话删掉，避免留下一个「已退出账号」的 token
      await store.dropSession(identity.accountId)
      return staleResult(operation, expectedEpoch)
    }
    const storedKey = await store.readModelKey(identity.accountId)
    const modelKey: ModelKeySlot = { ownerAccountId: identity.accountId, key: storedKey }
    return applyOrStale(operation, expectedEpoch, applySignedIn(snapshot, expectedEpoch, tokens, modelKey))
  }

  const login = async (input: LoginInput): Promise<AccountResult> => {
    const epoch = startTransition('authenticating')
    const scope = track()
    let outcome: GatewayOutcome<AuthTokens>
    try {
      outcome = await gateway.login(input, scope)
    } catch (error) {
      release(scope)
      return fail('login', epoch, toErrorBody(error))
    }
    release(scope)
    if (outcome.kind === 'cancelled' || scope.cancelled) {
      return staleResult('login', epoch)
    }
    if (outcome.kind === 'failed') {
      return fail('login', epoch, outcome.error)
    }
    return commitSignIn('login', epoch, outcome.value, outcome.value.identity)
  }

  const register = async (input: RegisterInput): Promise<AccountResult> => {
    const epoch = startTransition('authenticating')
    const scope = track()
    let outcome: GatewayOutcome<AuthTokens>
    try {
      outcome = await gateway.register(input, scope)
    } catch (error) {
      release(scope)
      return fail('register', epoch, toErrorBody(error))
    }
    release(scope)
    if (outcome.kind === 'cancelled' || scope.cancelled) {
      return staleResult('register', epoch)
    }
    if (outcome.kind === 'failed') {
      return fail('register', epoch, outcome.error)
    }
    return commitSignIn('register', epoch, outcome.value, outcome.value.identity)
  }

  const refresh = async (): Promise<AccountResult> => {
    const current = snapshot
    if (current.token === null || current.identity === null) {
      return { ok: false, error: { kind: 'noSession', message: '没有可刷新的会话' } }
    }
    const refreshToken = current.token.refreshToken
    if (refreshToken === null) {
      return { ok: false, error: { kind: 'noSession', message: '该会话没有 refresh token，需要重新登录' } }
    }
    // 刷新不是换人：不动代数（否则一次刷新会把同账号里别的在途请求全判成旧代）
    const epoch = current.epoch
    const phase: AccountPhase = 'refreshing'
    emit({ ...current, phase })
    const scope = track()
    let outcome: GatewayOutcome<AuthTokens>
    try {
      outcome = await gateway.refresh(refreshToken, scope)
    } catch (error) {
      release(scope)
      return fail('refresh', epoch, toErrorBody(error))
    }
    release(scope)
    if (outcome.kind === 'cancelled' || scope.cancelled) {
      return staleResult('refresh', epoch)
    }
    if (outcome.kind === 'failed') {
      return fail('refresh', epoch, outcome.error)
    }
    const token = toTokenSlot(outcome.value)
    await store.writeSession({ identity: outcome.value.identity, token })
    if (isStaleEpoch(snapshot, epoch)) {
      return staleResult('refresh', epoch)
    }
    return applyOrStale('refresh', epoch, applyTokenRefresh(snapshot, epoch, token))
  }

  const bind = async (input: BindInput): Promise<AccountResult> => {
    const current = snapshot
    if (current.identity === null) {
      return { ok: false, error: { kind: 'noSession', message: '未登录时不能绑定第三方身份' } }
    }
    const epoch = current.epoch
    const scope = track()
    let outcome: GatewayOutcome<AccountIdentity>
    try {
      outcome = await gateway.bind(input, scope)
    } catch (error) {
      release(scope)
      return fail('bind', epoch, toErrorBody(error))
    }
    release(scope)
    if (outcome.kind === 'cancelled' || scope.cancelled) {
      return staleResult('bind', epoch)
    }
    if (outcome.kind === 'failed') {
      return fail('bind', epoch, outcome.error)
    }
    return applyOrStale('bind', epoch, applyIdentity(snapshot, epoch, outcome.value))
  }

  const logout = async (): Promise<AccountResult> => {
    const previous = snapshot
    const previousId = previous.identity === null ? null : previous.identity.accountId
    // 先取消在途请求，再换代：两个动作都要在清理缓存之前完成
    cancelAll()
    const next = beginTransition(previous, 'signedOut')
    emit(next)
    if (previousId !== null) {
      await store.dropSession(previousId)
      // 模型 Key 槽按账号清：只删这个账号的 Key，不动别的账号
      await store.writeModelKey(previousId, null)
      await cache.clearAccount(previousId)
    } else {
      // 没有身份也要清：匿名期间的缓存同样会串号
      await cache.clearAccount('anonymous')
    }
    const applied = applySignedOut(next, next.epoch)
    emit(applied.applied ? applied.snapshot : next)
    return { ok: true, snapshot: snapshot }
  }

  const switchAccount = async (accountId: string): Promise<AccountResult> => {
    const previous = snapshot
    const previousId = previous.identity === null ? null : previous.identity.accountId
    if (previousId === accountId) {
      return { ok: true, snapshot: previous }
    }
    cancelAll()
    const next = beginTransition(previous, 'authenticating')
    // 换代快照先落地：此刻起任何在途旧结果回来都会判 stale，不会写进目标账号的槽
    emit(next)
    if (previousId !== null) {
      // 缓存必须清在「读目标账号会话」之前：清缓存要时间，期间旧数据不能继续被读到
      await cache.clearAccount(previousId)
    }
    const stored: StoredSession | null = await store.readSession(accountId)
    if (isStaleEpoch(snapshot, next.epoch)) {
      return staleResult('switch', next.epoch)
    }
    if (stored === null) {
      return fail('switch', next.epoch, {
        kind: 'notStored',
        message: `账号 ${accountId} 没有本地会话，需要重新登录`,
      })
    }
    const storedKey = await store.readModelKey(accountId)
    if (isStaleEpoch(snapshot, next.epoch)) {
      return staleResult('switch', next.epoch)
    }
    const modelKey: ModelKeySlot = { ownerAccountId: accountId, key: storedKey }
    return applyOrStale('switch', next.epoch, applySwitchedIn(snapshot, next.epoch, stored.identity, stored.token, modelKey))
  }

  const setModelKey = async (key: string | null): Promise<void> => {
    const current = snapshot
    const accountId = current.identity === null ? null : current.identity.accountId
    if (accountId === null) {
      // 失败关闭：模型 Key 必须挂在某个账号上，否则切号时无从判断它属于谁（会串号）
      throw new AccountError({ kind: 'noSession', message: '未登录时不能写模型 Key 槽' })
    }
    // 只写模型 Key 槽，绝不碰 token 槽
    await store.writeModelKey(accountId, key)
    emit(applyModelKey(snapshot, accountId, key))
  }

  const cancelInFlight = (): void => {
    cancelAll()
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return (): void => {
        listeners.delete(listener)
      }
    },
    login,
    register,
    refresh,
    bind,
    logout,
    switchAccount,
    setModelKey,
    cancelInFlight,
    inFlightCount: () => inFlight.size,
  }
}

/** 退出后快照里不该留任何凭据；这里把它做成可断言的常量形状，供界面做空态渲染 */
export const emptySessionSnapshot = (): SessionSnapshot => ({ ...createInitialSnapshot(), modelKey: emptyModelKeySlot })
