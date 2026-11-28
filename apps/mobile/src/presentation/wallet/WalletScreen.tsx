/**
 * WalletScreen：余额卡 + 兑现三态 + 订单列表，只做渲染。
 *
 * 三条结构上的保证：
 *   1. **不要求用户点兑现**：`redeem.kind === 'crediting'` 是「已经自动跑起来了」的样子（转圈 + 文案），
 *      界面上没有「开始兑现」按钮 —— 用户没有可点的兑现入口，也就不会因为漏点而丢钱。
 *   2. **三态各有出路**：已到账给 `¥X` 轻提示；处理中给「处理中，稍后到账」+「去兑换」；
 *      失败给「去兑换」。任何一支都没有「自动重试」，重试必须由用户点。
 *   3. **卡密只有遮罩形态**：屏幕渲染的是 `view.cardText`（`****3456`），原文根本进不来（VM 里已丢弃）。
 *
 * 端口未接线（`redeemWired === false`）时，「去兑换」disabled 并如实显示「未接线」——
 * 不伪造到账、不伪造处理中。
 */
import type { ReactNode } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'

import { WALLET_IDS, walletOrderRowId } from './walletTestIds.js'
import type { RedeemUiState, WalletScreenView } from './walletViewModel.js'

export interface WalletScreenProps {
  readonly view: WalletScreenView
  /** i18n 取值函数：文案真源在 `src/i18n/fragments/w14-03.ts` */
  readonly t: (key: string) => string
  readonly onRecharge: () => void
  readonly onOpenTransactions: () => void
  readonly onGoRedeem: () => void
  readonly onDismissToast: () => void
  /** 兑换网关是否接线 */
  readonly redeemWired: boolean
}

/** 兑现区块：三态各说各的话，且都给出路 */
const RedeemBlock = (props: {
  readonly redeem: RedeemUiState
  readonly t: (key: string) => string
  readonly redeemWired: boolean
  readonly onGoRedeem: () => void
}): ReactNode => {
  const { redeem, t } = props
  if (redeem.kind === 'idle' || redeem.kind === 'already-done') {
    // 没有待兑现 / 已经兑过：不打扰（already-done 不再给第二次「已到账」提示）
    return null
  }
  const needManual = redeem.kind === 'processing' || redeem.kind === 'go-manual'
  return (
    <View testID={WALLET_IDS.redeemBlock} style={styles.block}>
      <Text testID={WALLET_IDS.redeemNotice} style={styles.status}>
        {redeem.kind === 'credited'
          ? t(redeem.noticeKey).replace('{amount}', redeem.amountText)
          : redeem.kind === 'crediting'
            ? t('wallet.crediting')
            : t(redeem.noticeKey)}
      </Text>
      {needManual ? (
        <Pressable
          testID={WALLET_IDS.goRedeem}
          disabled={!props.redeemWired}
          accessibilityState={{ disabled: !props.redeemWired }}
          onPress={props.onGoRedeem}
          style={[styles.action, !props.redeemWired && styles.actionDisabled]}
        >
          <Text style={styles.actionText}>{t(redeem.manualKey)}</Text>
        </Pressable>
      ) : null}
      {props.redeemWired ? null : <Text style={styles.hint}>{t('wallet.redeemUnwired')}</Text>}
    </View>
  )
}

export const WalletScreen = (props: WalletScreenProps): ReactNode => {
  const { view, t } = props
  return (
    <ScrollView testID={WALLET_IDS.screen} contentContainerStyle={styles.container}>
      <Text style={styles.title}>{t('wallet.title')}</Text>

      <View testID={WALLET_IDS.balanceCard} style={styles.block}>
        <Text style={styles.label}>{t('wallet.balance')}</Text>
        {/* 金额单位是「元」：符号在 amountText 里，单位文案单独一行（避免 ¥ 与「元」二选一） */}
        <Text testID={WALLET_IDS.balanceAmount} style={styles.amount}>
          {view.balance.amountText}
        </Text>
        <Text testID={WALLET_IDS.balanceUnit} style={styles.hint}>
          {t(view.balance.unitKey)}
        </Text>
        <View style={styles.row}>
          <Pressable testID={WALLET_IDS.recharge} onPress={props.onRecharge} style={styles.action}>
            <Text style={styles.actionText}>{t(view.balance.rechargeKey)}</Text>
          </Pressable>
          <Pressable testID={WALLET_IDS.transactions} onPress={props.onOpenTransactions} style={styles.action}>
            <Text style={styles.actionText}>{t(view.balance.transactionsKey)}</Text>
          </Pressable>
        </View>
      </View>

      <RedeemBlock redeem={view.redeem} t={t} redeemWired={props.redeemWired} onGoRedeem={props.onGoRedeem} />

      {view.toast === null ? null : (
        <Pressable testID={WALLET_IDS.toast} onPress={props.onDismissToast} accessibilityRole="alert">
          <Text style={styles.toast}>
            {view.toast.kind === 'credited'
              ? t(view.toast.textKey).replace('{amount}', view.toast.amountText)
              : t(view.toast.textKey)}
          </Text>
        </Pressable>
      )}

      {/* 卡密只显示遮罩形态；没有卡密时这一行不出现 */}
      {view.cardText === null ? null : (
        <Text testID={WALLET_IDS.cardMasked} style={styles.hint}>
          {`${t('wallet.cardMasked')} ${view.cardText}`}
        </Text>
      )}

      <Text style={styles.subtitle}>{t('wallet.orderList')}</Text>
      {view.emptyKey === null ? (
        <View testID={WALLET_IDS.orderList} style={styles.rows}>
          {view.orders.map((order) => (
            <View key={order.orderId} testID={walletOrderRowId(order.orderId)} style={styles.block}>
              <Text style={styles.rowTitle}>{`${t('wallet.orderId')} ${order.orderId}`}</Text>
              <Text style={styles.status}>{`${t('wallet.orderAmount')} ${order.amountText}`}</Text>
              <Text style={styles.status}>{`${t('wallet.orderStatus')} ${t(order.statusKey)}`}</Text>
              <Text style={styles.hint}>{`${t('wallet.orderTime')} ${order.timeText}`}</Text>
              {order.badgeKey === null ? null : <Text style={styles.badge}>{t(order.badgeKey)}</Text>}
            </View>
          ))}
        </View>
      ) : (
        <Text testID={WALLET_IDS.emptyState} style={styles.hint}>
          {t(view.emptyKey)}
        </Text>
      )}
    </ScrollView>
  )
}

const styles = StyleSheet.create({
  container: { padding: 16, gap: 12 },
  title: { fontSize: 18, fontWeight: '600' },
  subtitle: { fontSize: 16, fontWeight: '600' },
  block: { gap: 6, padding: 12, borderWidth: 1, borderColor: '#e5e5e5', borderRadius: 8 },
  rows: { gap: 8 },
  row: { flexDirection: 'row', gap: 8 },
  label: { fontSize: 13, color: '#666' },
  amount: { fontSize: 28, fontWeight: '700' },
  status: { fontSize: 14 },
  rowTitle: { fontSize: 14, fontWeight: '600' },
  badge: { fontSize: 12, color: '#1a7f37' },
  hint: { fontSize: 12, color: '#666' },
  toast: { fontSize: 13, color: '#1a7f37' },
  action: { paddingVertical: 10, paddingHorizontal: 14, borderRadius: 6, borderWidth: 1, borderColor: '#ccc' },
  actionDisabled: { opacity: 0.5 },
  actionText: { fontSize: 14 },
})
