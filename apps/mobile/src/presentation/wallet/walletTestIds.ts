/**
 * 钱包屏的 testID 局部表（W14-03）。
 *
 * 同 models 侧的理由：`packages/ui-native/src/testIDs.ts` 不在本工作包的写入范围，
 * 但「testID 唯一 / 由 `testId()/itemTestId()` 派生 / 不内联字面量」三条不能松。
 * 经 `@jingluo/ui-native/testIDs` 子路径 import（不是包根，包根会拖进 .tsx 组件），这张表要被用例加载。
 */
// 走 exports 的 `./testIDs` 子路径而不是包根：包根 re-export 了 .tsx 组件，node --test 加载这张表时会被拖进 RN 组件树。
import { itemTestId, testId } from '@jingluo/ui-native/testIDs'

export const WALLET_IDS = Object.freeze({
  screen: testId('wallet', 'screen'),
  balanceCard: testId('wallet', 'balanceCard'),
  balanceAmount: testId('wallet', 'balanceAmount'),
  balanceUnit: testId('wallet', 'balanceUnit'),
  recharge: testId('wallet', 'recharge'),
  transactions: testId('wallet', 'transactions'),
  /** 兑现区块：三态共用一块地，按状态给不同文案与出路 */
  redeemBlock: testId('wallet', 'redeemBlock'),
  redeemNotice: testId('wallet', 'redeemNotice'),
  goRedeem: testId('wallet', 'goRedeem'),
  toast: testId('wallet', 'toast'),
  cardMasked: testId('wallet', 'cardMasked'),
  orderList: testId('wallet', 'orderList'),
  emptyState: testId('wallet', 'emptyState'),
})

/** 订单行（按订单号派生） */
export const walletOrderRowId = (orderId: string): string => itemTestId('wallet', 'orderRow', orderId)
