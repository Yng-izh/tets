/**
 * 账号域（F05）对外出口。界面只 import 这里，不直接摸 ports / sessionMachine。
 */
export type {
  AccountErrorBody,
  AccountErrorKind,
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
export { AccountError } from './types.js'

export type {
  AccountCachePort,
  AccountGateway,
  CancelScope,
  CancelSignal,
  GatewayOutcome,
  SessionStorePort,
} from './ports.js'
export { createCancelScope } from './ports.js'

export type { AccountCache, CacheEntry } from './accountCache.js'
export { createAccountCache } from './accountCache.js'

export type { AccountOperation, AccountsDeps, AccountsService, StaleReport } from './service.js'
export { createAccountsService, emptySessionSnapshot } from './service.js'

export type { ApplyOutcome } from './pure/sessionMachine.js'
export {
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

export type { SessionSummary } from './pure/selectors.js'
export {
  selectAccessToken,
  selectCacheNamespace,
  selectIsSignedIn,
  selectModelKey,
  selectNeedsRefresh,
  selectSessionFingerprint,
  selectSessionSummary,
  selectTokenRemainingMs,
  selectTokenSlot,
} from './pure/selectors.js'
