/**
 * 钱包屏的 testID 局部表（W14-03）。
 *
 * 同 models 侧的理由：`packages/ui-native/src/testIDs.ts` 不在本工作包的写入范围，
 * 但「testID 唯一 / 由 `testId()/itemTestId()` 派生 / 不内联字面量」三条不能松。
 * 相对路径 import ui-native 的 testIDs 实现（不是 `@jingluo/ui-native`）：仓库没有 workspace 链接，
 * 裸包名只在 tsc 的 paths 下能解析，node 侧跑不了，而这张表要被用例加载。
 */
import { itemTestId, testId } from '../../../../../packages/ui-native/src/testIDs.js'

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
