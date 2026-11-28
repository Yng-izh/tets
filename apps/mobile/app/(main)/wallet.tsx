/**
 * 移动端「钱包」路由（W14-03 子项 C）：余额卡 + 自动兑现三态 + 订单列表。
 *
 * 业务判断全在 `apps/mobile/src/presentation/wallet/walletViewModel.ts`（纯函数），
 * 本文件只喂状态、翻手势、传「为什么不能点」。
 *
 * **端口在这里恒为空对象，这是刻意的**：余额接口、订单接口、兑换网关、网页支付回跳
 * 都属 P4 装配（装配点在 `apps/mobile/src/shell/**`，不在本工作包写入范围）。于是：
 *   · 余额是 `0.0`（没有可读的服务端事实就不编一个数字）；
 *   · 订单列表为空 → 显示空态；
 *   · 兑现计划照常生成（`redeem-plan` 在付款回来 / 打开钱包时自动派发一次，用户不用点），
 *     但没有待兑现订单时它落到 `idle`；真跑到 `go-manual` 时「去兑换」disabled 并显示「未接线」。
 *
 * 时间格式化（`Date`）只出现在**本路由**，不在 ViewModel 里 —— VM 的纯性由用例守着。
 */
import type { ReactNode } from 'react'
import { useEffect, useReducer } from 'react'

import {
  WalletScreen,
  createWalletState,
  reduceWallet,
  walletScreenView,
} from '../../src/presentation/wallet/index.js'
import { zh as w1403Zh } from '../../../../src/i18n/fragments/w14-03.js'

/** 兑换网关未接线：不给假实现（假实现会让「已到账」变成伪成功） */
const REDEEM_WIRED = false

const t = (key: string): string => (w1403Zh as Record<string, string>)[key] ?? key

/** 毫秒时间戳 → `YYYY-MM-DD HH:mm`（UTC；真接线后应换成按设备时区格式化） */
const formatTimestamp = (ms: number | null): string => {
  if (ms === null) {
    return ''
  }
  const iso = new Date(ms).toISOString()
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`
}

export default function WalletRoute(): ReactNode {
  const [state, dispatch] = useReducer(reduceWallet, undefined, () => createWalletState())
  const view = walletScreenView(state, formatTimestamp)

  useEffect(() => {
    // 打开钱包：读到的事实（这里一条都没有 —— 端口未接线）如实写进状态
    dispatch({
      type: 'loaded',
      balanceYuan: 0,
      balanceUpdatedAtMs: null,
      cardRaw: null,
      alreadyRedeemedOrderIds: [],
      orders: [],
    })
    // 付款回来后**不要求用户点兑现**：这里自动派发一次兑现计划；没有待兑现订单时落到 idle
    dispatch({ type: 'redeem-plan', latestPendingOrder: null })
  }, [])

  return (
    <WalletScreen
      view={view}
      t={t}
      redeemWired={REDEEM_WIRED}
      onRecharge={() => undefined}
      onOpenTransactions={() => undefined}
      onGoRedeem={() => undefined}
      onDismissToast={() => dispatch({ type: 'dismiss-toast' })}
    />
  )
}
