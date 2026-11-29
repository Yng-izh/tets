/**
 * `apps/mobile/src/presentation/wallet` 公开入口（W14-03 子项 C）。
 *
 * 渲染层只从这里取：屏幕组件、ViewModel（reducer / 选择器 / 视图类型）、局部 testID 表。
 * 自动兑现与回跳对账的领域真源在 `src/features/wallet` / `src/features/purchases`，本目录不复制。
 */
export { WalletScreen, type WalletScreenProps } from './WalletScreen.js'
export { WALLET_IDS, walletOrderRowId } from './walletTestIds.js'
export {
  createGatewayAutoRedeem,
  createWalletRuntimeDeps,
  isRedeemWired,
  runWalletPayReturn,
  runWalletStartup,
  type PayReturnServerOutcome,
  type PendingOrderInput,
  type RedeemOutcomeInput,
  type RunWalletPayReturnOutcome,
  type RunWalletStartupOutcome,
  type WalletContainerLike,
  type WalletDispatch,
  type WalletFactsSnapshot,
  type WalletOrderInput,
  type WalletRuntimeDeps,
} from './walletRuntime.js'
export {
  CURRENCY_SYMBOL,
  UNKNOWN_AMOUNT_TEXT,
  balanceCardOf,
  cardDisplayOf,
  createWalletState,
  formatYuan,
  formatYuanWithSymbol,
  orderRowOf,
  orderStatusKeyOf,
  redeemUiOfPlan,
  redeemUiOfSettlement,
  reduceWallet,
  rememberRedeemedOrder,
  shouldAutoRedeemAfterPayReturn,
  walletScreenView,
  type BalanceCardView,
  type OrderRowOptions,
  type OrderRowView,
  type OrderStatusKey,
  type RedeemUiState,
  type WalletEvent,
  type WalletOrderLike,
  type WalletScreenView,
  type WalletState,
  type WalletToast,
} from './walletViewModel.js'
