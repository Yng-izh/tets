/**
 * 会话状态机的纯函数部分（F05）。
 *
 * 这个文件里没有任何时钟、随机数、globalThis 或方括号取值：所有时间相关的判断都由
 * 调用方传入 `nowMs`，这样「切号之后旧结果被丢弃」可以用普通对象直接断言，
 * 不需要 fake 定时器，也不需要 `setTimeout` 去等竞态窗口。
 *
 * 核心是 `epoch`（会话代数）：每一次「换人」（登录 / 切号 / 退出）都会 +1。
 * 在途请求出发时记下自己属于第几代，回来时用 `apply*` 校验；代不同一律 `applied: false`。
 * 这就是「旧任务不得回写」的机械实现 —— 不靠取消成功，而靠**写入前校验**兜底：
 * 即使传输层没来得及中断，旧结果也进不了新会话。
 */
import type {
  AccountErrorBody,
  AccountIdentity,
  AccountPhase,
  AuthTokens,
  ModelKeySlot,
  SessionSnapshot,
  TokenSlot,
} from '../types.js'

export const emptyModelKeySlot: ModelKeySlot = { ownerAccountId: null, key: null }

export const createInitialSnapshot = (): SessionSnapshot => ({
  epoch: 0,
  phase: 'signedOut',
  identity: null,
  token: null,
  modelKey: emptyModelKeySlot,
  lastError: null,
})

/** 开始一次换人操作：先让代数 +1，再让在途请求去发现「我已经不是当前这一代了」 */
export const beginTransition = (snapshot: SessionSnapshot, phase: AccountPhase): SessionSnapshot => ({
  ...snapshot,
  epoch: snapshot.epoch + 1,
  phase,
  lastError: null,
})

export const isStaleEpoch = (snapshot: SessionSnapshot, epoch: number): boolean => snapshot.epoch !== epoch

export type ApplyOutcome =
  | { readonly applied: true; readonly snapshot: SessionSnapshot }
  | { readonly applied: false; readonly reason: 'stale'; readonly snapshot: SessionSnapshot }

const stale = (snapshot: SessionSnapshot): ApplyOutcome => ({ applied: false, reason: 'stale', snapshot })

const toTokenSlot = (tokens: AuthTokens): TokenSlot => ({
  accessToken: tokens.accessToken,
  refreshToken: tokens.refreshToken,
  expiresAtMs: tokens.expiresAtMs,
})

/**
 * 登录 / 注册成功落位。
 * 模型 Key 槽单独传入：新账号用的是**它自己的** Key，不能继承上一个账号的。
 */
export const applySignedIn = (
  snapshot: SessionSnapshot,
  epoch: number,
  tokens: AuthTokens,
  modelKey: ModelKeySlot,
): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  return {
    applied: true,
    snapshot: {
      ...snapshot,
      phase: 'signedIn',
      identity: tokens.identity,
      token: toTokenSlot(tokens),
      modelKey,
      lastError: null,
    },
  }
}

/** 切账号落位：身份、token 槽、模型 Key 槽三者一起换成目标账号的 */
export const applySwitchedIn = (
  snapshot: SessionSnapshot,
  epoch: number,
  identity: AccountIdentity,
  token: TokenSlot,
  modelKey: ModelKeySlot,
): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  return {
    applied: true,
    snapshot: { ...snapshot, phase: 'signedIn', identity, token, modelKey, lastError: null },
  }
}

/** 刷新只换 token 槽；模型 Key 槽原样保留（刷新不是换人） */
export const applyTokenRefresh = (snapshot: SessionSnapshot, epoch: number, token: TokenSlot): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  return { applied: true, snapshot: { ...snapshot, phase: 'signedIn', token, lastError: null } }
}

/** 绑定第三方身份：身份字段合并，token 槽不动 */
export const applyIdentity = (snapshot: SessionSnapshot, epoch: number, identity: AccountIdentity): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  return { applied: true, snapshot: { ...snapshot, identity, lastError: null } }
}

/** 失败：记录错误并退回一个「用户还能再试」的相位（有身份就 signedIn，没有就 signedOut） */
export const applyFailure = (snapshot: SessionSnapshot, epoch: number, error: AccountErrorBody): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  const phase: AccountPhase = snapshot.identity === null ? 'signedOut' : 'signedIn'
  return { applied: true, snapshot: { ...snapshot, phase, lastError: error } }
}

/** 退出：token 槽与模型 Key 槽一起清空（Key 已经按账号另存，这里清的是当前持有） */
export const applySignedOut = (snapshot: SessionSnapshot, epoch: number): ApplyOutcome => {
  if (isStaleEpoch(snapshot, epoch)) {
    return stale(snapshot)
  }
  return {
    applied: true,
    snapshot: { ...snapshot, phase: 'signedOut', identity: null, token: null, modelKey: emptyModelKeySlot, lastError: null },
  }
}

/** 只改模型 Key 槽：这个函数**碰不到** token 槽，是「两个槽分开」的类型级保证 */
export const applyModelKey = (snapshot: SessionSnapshot, ownerAccountId: string, key: string | null): SessionSnapshot => ({
  ...snapshot,
  modelKey: { ownerAccountId, key },
})
