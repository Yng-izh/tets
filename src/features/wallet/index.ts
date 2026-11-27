/**
 * 账本域（F06）对外出口。
 */
export type {
  BalanceProjection,
  ClaimOutcome,
  RedeemInput,
  RedeemOutcome,
  UsagePage,
  UsageRecord,
  WalletErrorBody,
  WalletErrorKind,
  WalletResult,
  WalletSnapshot,
} from './types.js'
export { WALLET_BALANCE_MAX_AGE_MS, WALLET_USAGE_PAGE_LIMIT, WalletError } from './types.js'

export type { BalanceProjectionStore, ClockPort, WalletCallOutcome, WalletGateway } from './ports.js'

export type { WalletDeps, WalletService } from './service.js'
export { createWalletService, shouldShowSyncing } from './service.js'

export type { BalanceFetchInput, FetchDecision } from './pure/cachePolicy.js'
export { decideBalanceFetch } from './pure/cachePolicy.js'

// W13-03：付款后自动兑现（幂等按订单号、不落卡密原文、处理中/失败都给「去兑换」）
export type {
  AutoRedeemInput,
  AutoRedeemKind,
  AutoRedeemPlan,
  AutoRedeemSettlement,
  PendingOrderLike,
  RedeemAttemptOutcome,
} from './pure/autoRedeem.js'
export {
  CARD_MASK,
  MAX_TRACKED_REDEEMED_ORDERS,
  mergeRedeemedOrderIds,
  planAutoRedeem,
  redactCard,
  redeemRequestIdOf,
  settleRedeemAttempt,
} from './pure/autoRedeem.js'

export {
  emptyProjection,
  projectFromCache,
  projectFromServer,
  projectPendingCredit,
  selectBalanceCacheKey,
  selectIsDisplayStale,
  selectLatestUsage,
  selectProjectionAgeMs,
  selectUsageTotal,
} from './pure/selectors.js'
