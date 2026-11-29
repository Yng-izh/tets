// WhaleFall UI V1: historical CSS coordinates in comments are provenance, not the new visual contract.
/**
 * WalletScreen：钱包整页（**样式真源** `src/components/consume/AccountConsume.module.css`，1323 行）。
 *
 * 复刻口径：把旧 CSS 每个属性值逐个搬进下面的 StyleSheet，颜色一律追到 `tokens`（alias 优先，
 * alias 里没有的落 `tokens.palette` 原始梯级）；每个样式块都标了「对应旧版 <文件>:<行号> <选择器>」。
 *
 * 版式来源（旧版是**内嵌在设置弹层里**的一页，所以行内距走 `.embedded` 那组覆盖）：
 *   · 页首一行 = 余额卡 + 付款入口（`.walletHead:783`，卡片底色/圆角由 `Settings.module.css:75-88` 的 `.card` 给）；
 *   · 卡密兑换 = 卡密列表（`.list:118` / `.item:128` / `.tail:147`）+ 输入与按钮（`.form:187` / `.input:194`）；
 *   · 反馈条 = `.feedback:221` 四档（`:232` ok / `:237` warn / `:242` error）；
 *   · 套餐 = `.plans:256` / `.plan:265` / `.planText:277` / `.planName:284` / `.planMeta:291` / `.hint:298`；
 *   · 邀请 = `.section:76` / `.sectionTitle:83` + 状态块（`.state:92` / `.stateText:102`）；
 *   · 消费记录 = `.rows:362` / `.rec:891` / `.recMain:898` / `.recName:902` / `.recTime:908` / `.recAmount:915`
 *     + `.divider:432` + 空态（`.empty:925` / `.emptyMain:934` / `.emptySub:940`）；
 *   · 订单状态标签 = `.chip:155` / `.chipUsed:165`（配色与 `.feedbackOk/Warn/Error` 同一组 token）。
 *
 * 四条结构上的保证（改动前后都不许破）：
 *   1. **不要求用户点兑现**：`redeem.kind === 'crediting'` 是「已经自动跑起来了」的样子
 *      （转圈 + 文案），界面上没有「开始兑现」按钮 —— 没有可点的入口，也就不会因为漏点而丢钱。
 *   2. **三态各有出路**：已到账给 `¥X` 轻提示；处理中给「处理中，稍后到账」+「去兑换」；
 *      失败给「去兑换」。任何一支都没有「自动重试」，重试必须由用户点。
 *      「去兑换」的行为是**把光标送进下面的兑换输入框**。
 *   3. **卡密只有遮罩形态**：屏幕渲染的是 `view.cardText`（`****3456`），原文根本进不来
 *      （VM 里已丢弃）。兑换输入框里用户自己敲的字只活在本地 `useState`，不落盘、不进日志；
 *      只在用户按下「兑换」时随 `onGoRedeem(cardInput)` 交给路由层提交，服务端受理后立刻清空。
 *   4. **订单区只有一个入口**：旧版的「消费记录」就长在本页底部，所以这里不另开弹层；
 *      标题旁的「刷新」重新拉一次余额与订单。
 *
 * 端口未接线（`redeemWired === false`）时，兑换按钮置灰并如实写出原因 —— 不伪造到账、不伪造处理中。
 * **套餐与邀请两块当前没有数据端口**（`WalletService` 只回余额与订单）：按任务书要求只渲染空态，
 * 价格、邀请码、邀请人数一个都不编 —— 空态文案取自既有 i18n key（`oursPayEmpty` / `oursInviteNeedsClaim`）。
 */
import { presentation } from '../../../../../packages/design-tokens/presentation.js'
import type { ComponentRef, ReactNode } from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'

import { Button, contentColumnStyle, IconChevronRightOutline14, IconDataOutline16, IconDocumentOutline16, itemTestId, testId, useTokens } from '@jingluo/ui-native'
import type { Tokens } from '@jingluo/ui-native'

import { SettingsPageFrame } from '../settings/SettingsPageFrame.js'
import { WALLET_IDS, walletOrderRowId } from './walletTestIds.js'
import type { OrderStatusTone, RedeemUiState, WalletScreenView } from './walletViewModel.js'

/**
 * 卡片圆角 13 / 横向内距 16：**不在本模块文件里**，出处是设置面板的卡片本体
 * `src/components/settings/Settings.module.css:75-82` `.card`
 * （`padding: 0 16px; border-radius: 13px; background-color: var(--dsw-alias-bg-layer-2)`）。
 * 旧版这一页是内嵌在设置弹层里渲染的，卡片就由设置面板给，`.balance:753` 自己只留 `padding: 16px 0`。
 */
const CARD_RADIUS = presentation.cardRadius

/** `.item:128` / `.plan:265` / `.state:92` 等的 10px 圆角：`tokens.radius.md`（=10） */
const RADIUS_10 = 10

/**
 * 状态标签 / 反馈条的配色：**四档，全部取旧版同一组 token**
 *   · neutral → `.chip:155`（底 interactive-bg-hover / 字 label-secondary）
 *   · ok      → `.chipUsed:165` + `.feedbackOk:232`（`--dsw-static-green-100` / `-green-900`）
 *   · warn    → `.feedbackWarn:237`（`--dsw-static-amber-100` / `-amber-900`）
 *   · danger  → `.feedbackError:242`（底 interactive-bg-hover-danger / 字 state-error-primary）
 */
const toneLook = (tokens: Tokens, tone: OrderStatusTone): { readonly bg: string; readonly fg: string } => {
  switch (tone) {
    case 'ok':
      return { bg: tokens.palette.green100, fg: tokens.palette.green900 }
    case 'warn':
      return { bg: tokens.palette.amber100, fg: tokens.palette.amber900 }
    case 'danger':
      return { bg: tokens.color.hoverDanger, fg: tokens.color.danger }
    case 'neutral':
    default:
      return { bg: tokens.color.interactiveHover, fg: tokens.color.textSecondary }
  }
}

/**
 * 兑现区块：三态各说各的话，且都给出路。
 *
 * 形态照旧版四个 `.feedback` 档（`:221` / `:232` / `:237` / `:242`）——
 * 到账是绿底、处理中是中性底、失败是浅红底，出路按钮放在 `.feedbackActions:247`（`margin-top: 8px`）。
 */
const RedeemBlock = (props: {
  readonly redeem: RedeemUiState
  readonly t: (key: string) => string
  readonly redeemWired: boolean
  /** 「去兑换」：把光标送进下面的兑换输入框（旧版也是回到同一个输入框重填） */
  readonly onFocusRedeemInput: () => void
}): ReactNode => {
  const tokens = useTokens()
  const { redeem, t } = props
  if (redeem.kind === 'idle' || redeem.kind === 'already-done') {
    // 没有待兑现 / 已经兑过：不打扰（already-done 不再给第二次「已到账」提示）
    return null
  }
  const needManual = redeem.kind === 'processing' || redeem.kind === 'go-manual'
  const look = toneLook(tokens, redeem.kind === 'credited' ? 'ok' : redeem.kind === 'crediting' ? 'neutral' : 'danger')
  return (
    <View
      testID={WALLET_IDS.redeemBlock}
      style={[styles.feedback, { borderRadius: RADIUS_10, backgroundColor: look.bg }]}
    >
      <Text testID={WALLET_IDS.redeemNotice} selectable style={[styles.feedbackText, { color: look.fg }]}>
        {redeem.kind === 'credited'
          ? t(redeem.noticeKey).replace('{amount}', redeem.amountText)
          : redeem.kind === 'crediting'
            ? t('wallet.crediting')
            : t(redeem.noticeKey)}
      </Text>
      {needManual ? (
        <View style={styles.feedbackActions}>
          <Button
            testID={WALLET_IDS.goRedeem}
            label={t(redeem.manualKey)}
            variant="secondary"
            size="m"
            disabled={!props.redeemWired}
            accessibilityHint={props.redeemWired ? undefined : t('wallet.redeemUnwired')}
            onPress={props.onFocusRedeemInput}
          />
        </View>
      ) : null}
      {props.redeemWired ? null : (
        <Text selectable style={[styles.hint, styles.hintSpaced, { color: tokens.color.textMuted }]}>
          {t('wallet.redeemUnwired')}
        </Text>
      )}
    </View>
  )
}

/** 订单状态标签：`.chip:155`（中性）/ `.chipUsed:165`（已到账） */
const OrderChip = (props: {
  readonly text: string
  readonly tone: OrderStatusTone
}): ReactNode => {
  const tokens = useTokens()
  const look = toneLook(tokens, props.tone)
  return (
    <View style={[styles.chip, { borderRadius: tokens.radius.pill, backgroundColor: look.bg }]}>
      <Text style={[styles.chipText, { color: look.fg }]} numberOfLines={1}>
        {props.text}
      </Text>
    </View>
  )
}

export interface WalletScreenProps {
  readonly view: WalletScreenView
  /** i18n 取值函数：文案真源在 `src/i18n/fragments/w14-03.ts` + `src/i18n/zh.ts` 的 `ours*` 段 */
  readonly t: (key: string) => string
  readonly onRecharge: () => void
  /** 订单区「刷新」：重新拉一次余额与订单（旧版的消费记录就长在本页底部，没有第二个入口） */
  readonly onOpenTransactions: () => void
  /**
   * 提交用户刚敲的卡密 —— **参数就是输入框里的原文**（trim 由路由层做）。
   * 返回 `true` = 服务端已受理 → 清空输入框；`false` = 没受理 → 卡密留在框里可改可重试。
   */
  readonly onGoRedeem: (cardNo: string) => Promise<boolean>
  readonly onDismissToast: () => void
  /** 兑换请求进行中：输入框与按钮一起禁用，防止连点开出两笔 */
  readonly redeemBusy: boolean
  /** 兑换网关是否接线 */
  readonly redeemWired: boolean
}

export const WalletScreen = (props: WalletScreenProps): ReactNode => {
  const { view, t } = props
  const tokens = useTokens()
  /** 兑换输入框：只活在本次页面里，不落盘、不进日志；按下「兑换」才交给路由层提交 */
  const [page, setPage] = useState<'home' | 'cards' | 'history'>('home')
  const [focusRedeem, setFocusRedeem] = useState(false)
  const backToHome = useCallback(() => setPage('home'), [])
  const [cardInput, setCardInput] = useState('')
  /** `.input:focus`（`:207`）的 2px 焦点环：RN 没有 `:focus`，用 onFocus/onBlur 记一个布尔 */
  const [inputFocused, setInputFocused] = useState(false)
  /** 「去兑换」要能把光标送进输入框：输入框自己是唯一持有 ref 的地方 */
  const redeemInputRef = useRef<ComponentRef<typeof TextInput>>(null)
  useEffect(() => {
    if (page === 'cards' && focusRedeem) {
      redeemInputRef.current?.focus()
      setFocusRedeem(false)
    }
  }, [page, focusRedeem])
  const canRedeem = props.redeemWired && cardInput.trim() !== '' && !props.redeemBusy

  return (
    <SettingsPageFrame contentKey={page} contentDirection={page === 'home' ? -1 : 1} title={t(page === 'home' ? 'wallet.title' : page === 'cards' ? 'wallet.myCards' : 'wallet.transactions')} onLocalBack={page === 'home' ? undefined : backToHome}>
    <ScrollView
      key={page}
      testID={WALLET_IDS.screen}
      style={{ flex: 1, backgroundColor: tokens.color.sidebarFill }}
      contentContainerStyle={[styles.page, contentColumnStyle, page !== 'home' && { gap: 12 }]}
      keyboardShouldPersistTaps="handled"
    >
      {page === 'home' ? <>

      {/* ── 页首一行：余额卡 + 付款入口（`.walletHead:783`；卡片本体来自设置面板 `.card`） ── */}
      <View style={[styles.card, { borderRadius: CARD_RADIUS, backgroundColor: tokens.color.bgElevated }]}>
        <View style={styles.walletHead}>
          {/* 余额：`.balance:753`（`padding: 16px 0`、透明底、无圆角）+ `.balanceKey:760` + `.balanceValue:766` */}
          <View testID={WALLET_IDS.balanceCard} style={styles.balance}>
            <Text style={[styles.balanceKey, { color: tokens.color.textSecondary }]}>{t('wallet.balance')}</Text>
            <View style={styles.balanceRow}>
              <Text testID={WALLET_IDS.balanceAmount} accessibilityLabel={`${view.balance.amountText} ${t(view.balance.unitKey)}`} style={[styles.balanceValue, { color: tokens.color.text }]}>
                {view.balance.amountText}
              </Text>
            </View>
          </View>

          {/* 付款入口：`.walletPay:800`（轻量「蓝字 + ›」，40px 触控高、贴右、12px 圆角） */}
          <Pressable
            testID={WALLET_IDS.recharge}
            accessibilityRole="button"
            onPress={props.onRecharge}
            style={({ pressed }) => [
              styles.walletPay,
              { borderRadius: tokens.radius.panel },
              // `.walletPay:focus:818` `background-color: var(--dsw-alias-interactive-bg-hover)`
              pressed ? { backgroundColor: tokens.color.interactiveHover } : null,
            ]}
          >
            <Text style={[styles.walletPayText, { color: tokens.color.brandText }]}>
              {t(view.balance.rechargeKey)}
            </Text>
            {/* `.walletPayChevron:823`：箭头是 `margin-left: 4px` 的一个字符，不是图标 */}
            <Text style={[styles.walletPayChevron, { color: tokens.color.brandText }]}>›</Text>
          </Pressable>
        </View>
      </View>

      <View style={[styles.card, { borderRadius: CARD_RADIUS, backgroundColor: tokens.color.bgElevated }]}>
        {(['cards', 'history'] as const).map((target, index) => (
          <Pressable key={target} testID={testId('wallet', target === 'cards' ? 'openCards' : 'openHistory')} accessibilityRole="button"
            onPress={() => { setPage(target); if (target === 'history') props.onOpenTransactions() }}
            style={({ pressed }) => [styles.menuRow, pressed && { opacity: 0.65 }]}>
            {index === 0 ? <IconDocumentOutline16 size={20} color={tokens.color.textSecondary} /> : <IconDataOutline16 size={20} color={tokens.color.textSecondary} />}
            <View style={styles.menuBody}>
              {index === 0 ? null : <View style={[styles.menuDivider, { backgroundColor: tokens.color.borderSoft }]} />}
              <Text style={[styles.menuLabel, { color: tokens.color.text }]}>{t(target === 'cards' ? 'wallet.myCards' : 'wallet.transactions')}</Text>
              <IconChevronRightOutline14 size={14} color={tokens.color.labelCaption} />
            </View>
          </Pressable>
        ))}
      </View>
      </> : null}

      <RedeemBlock
        redeem={view.redeem}
        t={t}
        redeemWired={props.redeemWired}
        onFocusRedeemInput={() => { if (page === 'cards') redeemInputRef.current?.focus(); else { setFocusRedeem(true); setPage('cards') } }}
      />

      {/* 到账轻提示：`.feedbackOk:232`（绿底绿字），点一下关掉 */}
      {view.toast === null ? null : (
        <Pressable
          testID={WALLET_IDS.toast}
          accessibilityRole="alert"
          onPress={props.onDismissToast}
          style={[
            styles.feedback,
            { borderRadius: RADIUS_10, backgroundColor: tokens.palette.green100 },
          ]}
        >
          <Text style={[styles.feedbackText, { color: tokens.palette.green900 }]}>
            {view.toast.kind === 'credited'
              ? t(view.toast.textKey).replace('{amount}', view.toast.amountText)
              : t(view.toast.textKey)}
          </Text>
        </Pressable>
      )}

      {page === 'cards' ? <>
      {/* ── 卡密兑换：`.section:76` 标题 + `.list:118` 卡密列表 + `.form:187` 输入与按钮 ── */}
      <View style={[styles.card, { borderRadius: CARD_RADIUS, backgroundColor: tokens.color.bgElevated }]}>
        <View style={styles.cardBody}>
          <Text style={[styles.sectionTitle, { color: tokens.color.textSecondary }]}>{t('oursRedeemTitle')}</Text>

          {/* 卡密列表：旧版一行一张卡（`.item:128` 10/12 内距 + 1px border-l2 + 10px 圆角），
              没有卡密时落 `.state:92` 空态，不编一张假卡 */}
          {view.cardText === null ? (
            <View style={[styles.state, { borderRadius: RADIUS_10, backgroundColor: tokens.color.interactiveHover }]}>
              <Text style={[styles.stateText, { color: tokens.color.textSecondary }]}>{t('oursRedeemPlaceholder')}</Text>
            </View>
          ) : (
            <View style={styles.list}>
              <View
                testID={WALLET_IDS.cardMasked}
                style={[styles.item, { borderColor: tokens.color.border, borderRadius: RADIUS_10 }]}
              >
                {/* `.itemTop:138`：`flex-wrap` + `justify-content: space-between`，基线对齐 */}
                <View style={styles.itemTop}>
                  <Text selectable style={[styles.tail, { color: tokens.color.text }]}>
                    {view.cardText}
                  </Text>
                  <OrderChip text={t('wallet.cardMasked')} tone="neutral" />
                </View>
              </View>
            </View>
          )}

          {/* `.form:187`：`display:flex; flex-wrap:wrap; gap:8px`；输入框 `flex: 1 1 180px` */}
          <View style={styles.form}>
            <TextInput
              ref={redeemInputRef}
              testID={testId('wallet', 'redeemInput')}
              value={cardInput}
              onChangeText={setCardInput}
              onFocus={() => setInputFocused(true)}
              onBlur={() => setInputFocused(false)}
              editable={!props.redeemBusy}
              placeholder={t('oursRedeemPlaceholder')}
              placeholderTextColor={tokens.color.textMuted}
              autoCapitalize="none"
              accessibilityLabel={t('oursRedeemTitle')}
              style={[
                styles.input,
                {
                  minHeight: presentation.fieldHeight,
                  borderRadius: tokens.radius.item,
                  borderColor: inputFocused ? tokens.color.accent : 'transparent',
                  backgroundColor: tokens.color.inputFill,
                  color: tokens.color.text,
                  fontSize: tokens.type.ui.fontSize,
                  lineHeight: tokens.type.ui.lineHeight,
                  // `.input:focus:207` `box-shadow: 0 0 0 2px var(--dsw-alias-interactive-bg-hover-accent)`
                  boxShadow: inputFocused ? `0 0 0 2px ${tokens.color.hoverAccent}` : undefined,
                },
              ]}
            />
            {/* 旧版这里是一个 `Button size="m"`（36px，`theme.css:10-12` 的 `--ds-control-height-m`） */}
            <Button
              testID={testId('wallet', 'redeemSubmit')}
              label={t('oursRedeemAction')}
              busyLabel={t('oursRedeemBusy')}
              variant="primary"
              size="m"
              disabled={!canRedeem}
              busy={props.redeemBusy}
              accessibilityHint={props.redeemWired ? undefined : t('wallet.redeemUnwired')}
              onPress={() => {
                // 必须把 cardInput 交出去：不带参数的话，用户敲的卡密会被直接丢弃
                void props
                  .onGoRedeem(cardInput)
                  .then((accepted) => {
                    if (accepted) {
                      setCardInput('')
                    }
                  })
                  .catch(() => {
                    // 路由层已把失败文案放进提示条；这里不再重复弹错，卡密留在框里可重试
                  })
              }}
            />
          </View>

          {props.redeemWired ? null : (
            <Text selectable style={[styles.hint, { color: tokens.color.textMuted }]}>
              {t('wallet.redeemUnwired')}
            </Text>
          )}
        </View>
      </View>

      {/* ── 套餐：`.plans:256`（列向 gap 8）/ `.plan:265` / `.planName:284` / `.planMeta:291` / `.hint:298` ── */}
      <View style={[styles.card, { borderRadius: CARD_RADIUS, backgroundColor: tokens.color.bgElevated }]}>
        <View style={styles.cardBody}>
          <Text style={[styles.sectionTitle, { color: tokens.color.textSecondary }]}>{t(view.plans.titleKey)}</Text>
          {view.plans.rows.length === 0 ? (
            // 没有套餐数据（端口未接）：只给 `.empty:925` 空态，不编价格、不编折扣
            <View style={styles.empty}>
              <Text style={[styles.emptyMain, { color: tokens.color.text }]}>{t(view.plans.emptyKey)}</Text>
            </View>
          ) : (
            <View style={styles.plans}>
              {view.plans.rows.map((plan) => (
                <View
                  key={plan.id}
                  style={[styles.plan, { borderColor: tokens.color.border, borderRadius: RADIUS_10 }]}
                >
                  <View style={styles.planText}>
                    <Text style={[styles.planName, { color: tokens.color.text }]}>{plan.nameText}</Text>
                    <Text style={[styles.planMeta, { color: tokens.color.textMuted }]}>{plan.priceText}</Text>
                  </View>
                  <Button
                    testID={itemTestId('wallet', 'planBuy', plan.id)}
                    label={plan.actionLabel}
                    variant="primary"
                    size="m"
                    onPress={props.onRecharge}
                  />
                </View>
              ))}
            </View>
          )}
          <Text style={[styles.hint, { color: tokens.color.textMuted }]}>{t(view.plans.hintKey)}</Text>
        </View>
      </View>

      {/* ── 邀请返利：`.section:76` + `.sectionTitle:83`；没有邀请码数据 → `.state:92` 空态 ── */}
      <View style={[styles.card, { borderRadius: CARD_RADIUS, backgroundColor: tokens.color.bgElevated }]}>
        <View style={styles.cardBody}>
          <Text style={[styles.sectionTitle, { color: tokens.color.textSecondary }]}>{t(view.invite.titleKey)}</Text>
          <View style={[styles.state, { borderRadius: RADIUS_10, backgroundColor: tokens.color.interactiveHover }]}>
            <Text selectable style={[styles.stateText, { color: tokens.color.textSecondary }]}>
              {t(view.invite.emptyKey)}
            </Text>
            {/* `.stateActions:110`：`flex-wrap` + gap 8，动作并排（未接端口时按钮置灰、无动作） */}
            <View style={styles.stateActions}>
              <Button
                testID={testId('wallet', 'inviteBind')}
                label={t(view.invite.actionKey)}
                variant="secondary"
                size="m"
                disabled
                onPress={() => {
                  /* 邀请绑定端口不在本屏：按钮置灰，不留可点的死按钮 */
                }}
              />
            </View>
          </View>
        </View>
      </View>

      </> : null}
      {page === 'history' ? <>
      {/* ── 消费记录 / 订单：标题行 + `.rows:362` / `.rec:891` / `.divider:432` / `.empty:925` ── */}
      <View style={[styles.card, { borderRadius: CARD_RADIUS, backgroundColor: tokens.color.bgElevated }]}>
        <View style={styles.cardBody}>
          <View style={styles.sectionHead}>
            <Text style={[styles.sectionTitle, { color: tokens.color.textSecondary }]}>{t('wallet.orderList')}</Text>
            <Button
              testID={WALLET_IDS.transactions}
              label={t('oursPurchasesRefresh')}
              variant="secondary"
              size="s"
              onPress={props.onOpenTransactions}
            />
          </View>

          {view.emptyKey === null ? (
            <View testID={WALLET_IDS.orderList} style={styles.rows}>
              {view.orders.map((order, index) => (
                <View key={order.orderId}>
                  {/* `.divider:432`：1px `--dsw-alias-border-l1`，`.embedded .divider:456` 把 20px 左缩进收成 0 */}
                  {index === 0 ? null : (
                    <View style={[styles.divider, { backgroundColor: tokens.color.borderSoft }]} />
                  )}
                  <View testID={walletOrderRowId(order.orderId)} style={styles.rec}>
                    <View style={styles.recMain}>
                      <Text style={[styles.recName, { color: tokens.color.text }]}>
                        {`${t('wallet.orderId')} ${order.orderId}`}
                      </Text>
                      <Text style={[styles.recTime, { color: tokens.color.textSecondary }]}>{order.timeText}</Text>
                      <View style={styles.chipRow}>
                        <OrderChip text={t(order.statusKey)} tone={order.tone} />
                        {order.badgeKey === null ? null : <OrderChip text={t(order.badgeKey)} tone="ok" />}
                      </View>
                    </View>
                    <Text style={[styles.recAmount, { color: tokens.color.text }]}>{order.amountText}</Text>
                  </View>
                </View>
              ))}
            </View>
          ) : (
            // `.empty:925`：垂直 48、居中；`.emptyMain:934` 15/500/22 + `.emptySub:940` 13/18
            <View testID={WALLET_IDS.emptyState} style={styles.empty}>
              <Text style={[styles.emptyMain, { color: tokens.color.text }]}>{t(view.emptyKey)}</Text>
              <Text style={[styles.emptySub, { color: tokens.color.textSecondary }]}>{t('oursPurchasesEmpty')}</Text>
            </View>
          )}
        </View>
      </View>
      </> : null}
    </ScrollView>
    </SettingsPageFrame>
  )
}

const styles = StyleSheet.create({
  /**
   * 页面容器：对应旧版 `.main:322-338`（`padding: 0 0 8px`、列向）+ `.page:344-350`。
   * 卡片之间的 14px 来自设置面板 `Settings.module.css:84-86` `.pageBody > .card + .card { margin-top: 14px }`；
   * 横向 24px 是设置弹层自己的内边距（`.embedded` 注释 `:446-448`），本页内嵌时沿用。
   */
  page: { flexDirection: 'column', paddingHorizontal: presentation.sheetWalletGutter, paddingTop: 0, paddingBottom: 24, gap: 0 },
  /** 卡片本体（`Settings.module.css:75-82` `.card`：`padding: 0 16px` / radius 13 / bg-layer-2） */
  card: { paddingHorizontal: 16, overflow: 'hidden' },
  /** 卡片内容区纵向呼吸：`.body:68` 顶 12 + `.viewBody:957` 底 12 */
  cardBody: { paddingTop: 12, paddingBottom: 12, flexDirection: 'column', gap: 8 },

  /** `.walletHead:783`：`flex-wrap: wrap; align-items: center; gap: 8px 12px; margin: 8px 0 4px` */
  walletHead: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 12,
    rowGap: 8,
    marginTop: 8,
    marginBottom: 4,
  },
  /** `.balance:753` + `.walletHead .balance:792`（`flex: 1 1 auto; min-width: min-content; padding: 16px 0`） */
  balance: { flexGrow: 1, flexShrink: 1, flexBasis: 'auto', minWidth: 0, paddingVertical: 16 },
  /** `.balanceKey:760`：`font-size: 13px; line-height: 18px`，色 label-secondary */
  balanceKey: { fontSize: 13, lineHeight: 18 },
  /** 金额与单位同一基线（旧版 `.balanceValue:766` 是一整块，这里把单位后缀并进同一行） */
  balanceRow: { flexDirection: 'row', alignItems: 'baseline' },
  /** `.balanceValue:766`：`margin-top: 2px; font-size: 26px; font-weight: 600; line-height: 32px` + tabular-nums */
  balanceValue: { marginTop: 2, fontSize: 26, fontWeight: '600', lineHeight: 34, fontVariant: ['tabular-nums'] },
  /** 单位后缀（不属于旧版结构，见 `.balanceValue` 注释）：比金额低两档，13/18 */
  menuRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: presentation.settingsRowHeight },
  menuBody: { flex: 1, alignItems: 'center', flexDirection: 'row', minHeight: presentation.settingsRowHeight, paddingVertical: 10, gap: 8 },
  menuLabel: { flex: 1, fontSize: 16, lineHeight: 22 },
  menuDivider: { position: 'absolute', top: 0, left: 0, right: 0, height: StyleSheet.hairlineWidth },
  /**
   * `.walletPay:800`：`flex: 0 0 auto; margin-left: auto; padding: 0 12px; min-height: 40px;
   * border: 0; border-radius: 12px; background: transparent; color: brand-text; font-size: 15px; line-height: 20px`
   */
  walletPay: { flexGrow: 0, flexShrink: 0, flexBasis: 'auto', marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingHorizontal: 12 },
  /** `.walletPay:800` 的字号档：`font-size: 15px; line-height: 20px; white-space: nowrap` */
  walletPayText: { fontSize: 15, lineHeight: 20 },
  /** `.walletPayChevron:823`：`margin-left: 4px; font-style: normal`（字号继承 15/20） */
  walletPayChevron: { marginLeft: 4, fontSize: 15, lineHeight: 20 },

  /** `.section:76`：`display:flex; flex-direction: column; min-width: 0` */
  section: { flexDirection: 'column', gap: 8, minWidth: 0 },
  /** `.sectionTitle:83`：`font-size: 13px; font-weight: 600`，色 label-secondary（行高取同档惯例 18） */
  sectionTitle: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  /** 订单区标题行与小按钮并排：`justify-content: space-between` + `align-items: center` */
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },

  /**
   * `.list:118`：`display:flex; flex-direction: column; gap: 8px; margin:0; padding:0; list-style:none`
   */
  list: { flexDirection: 'column', gap: 8, minWidth: 0 },
  /** `.item:128`：`flex-direction: column; gap: 6px; padding: 10px 12px; border: 1px solid border-l2; radius 10` */
  item: { flexDirection: 'column', gap: 6, minWidth: 0, paddingVertical: 10, paddingHorizontal: 12, borderWidth: 1 },
  /** `.itemTop:138`：`flex-wrap: wrap; gap: 6px 8px; align-items: baseline; justify-content: space-between` */
  itemTop: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 8, rowGap: 6, alignItems: 'baseline', justifyContent: 'space-between', minWidth: 0 },
  /** `.tail:147`：等宽字体 / `font-size: 15px` / `letter-spacing: 0.04em`（15px × 0.04 = 0.6） */
  tail: { fontSize: 15, lineHeight: 22, letterSpacing: 0.6 },

  /** `.chip:155`：`padding: 2px 8px; border-radius: 999px; font-size: 12px; line-height: 18px` */
  chip: { flexGrow: 0, flexShrink: 0, flexBasis: 'auto', paddingVertical: 2, paddingHorizontal: 8 },
  /** `.chip:155` 的字号档：`font-size: 12px; line-height: 18px` */
  chipText: { fontSize: 12, lineHeight: 18 },
  /** 订单行里的标签排（旧版没有这一格：`.rec:891` 只有「名称/时间/金额」三列，标签是新信息，贴左成一行） */
  chipRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 },

  /** `.form:187`：`display:flex; flex-wrap: wrap; gap: 8px; min-width: 0` */
  form: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, minWidth: 0, alignItems: 'center' },
  /**
   * `.input:194`：`flex: 1 1 180px; min-width: 0; height: var(--ds-control-height-m); padding: 0 10px;
   * border: 1px solid border-l2; border-radius: 8px; background: bg-base; font-size: 14px`
   */
  input: { flexGrow: 1, flexShrink: 1, flexBasis: 180, minWidth: 0, paddingHorizontal: 10, borderWidth: 1 },

  /** `.feedback:221`：`padding: 10px 12px; border-radius: 10px; font-size: 14px; line-height: 22px` */
  feedback: { paddingVertical: 10, paddingHorizontal: 12 },
  /** `.feedback:221` 的字号档：`font-size: 14px; line-height: 22px` + `overflow-wrap: anywhere` */
  feedbackText: { fontSize: 14, lineHeight: 22 },
  /** `.feedbackActions:247`：`display:flex; flex-wrap: wrap; gap: 8px; margin-top: 8px` */
  feedbackActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },

  /** `.plans:256`：`display:flex; flex-direction: column; gap: 8px` */
  plans: { flexDirection: 'column', gap: 8, minWidth: 0 },
  /**
   * `.plan:265`：`flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between;
   * min-width: 0; padding: 10px 12px; border: 1px solid border-l2; border-radius: 10px`
   */
  plan: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between', minWidth: 0, paddingVertical: 10, paddingHorizontal: 12, borderWidth: 1 },
  /** `.planText:277`：`flex-direction: column; gap: 2px; min-width: 0` */
  planText: { flexDirection: 'column', gap: 2, minWidth: 0 },
  /** `.planName:284`：`font-size: 14px; line-height: 20px`，色 label-primary */
  planName: { fontSize: 14, lineHeight: 20 },
  /** `.planMeta:291`：`font-size: 12px; line-height: 18px`，色 label-tertiary + tabular-nums */
  planMeta: { fontSize: 12, lineHeight: 18, fontVariant: ['tabular-nums'] },
  /** `.hint:298`：`font-size: 12px; line-height: 18px`，色 label-tertiary */
  hint: { fontSize: 12, lineHeight: 18 },
  /** `.hint` 在反馈条里的第二段（`.feedback` 内无 margin，这里补 8px 与 `.feedbackActions` 同档） */
  hintSpaced: { marginTop: 8 },

  /** `.state:92`：`flex-direction: column; gap: 8px; align-items: flex-start; padding: 12px 14px; radius 10` */
  state: { flexDirection: 'column', gap: 8, alignItems: 'flex-start', paddingVertical: 12, paddingHorizontal: 14 },
  /** `.stateText:102`：`font-size: 14px; line-height: 22px`，色 label-secondary */
  stateText: { fontSize: 14, lineHeight: 22 },
  /** `.stateActions:110`：`display:flex; flex-wrap: wrap; gap: 8px` */
  stateActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },

  /** `.rows:362`：`display:flex; flex-direction: column` */
  rows: { flexDirection: 'column' },
  /**
   * `.rec:891`：`display:flex; align-items: center; justify-content: space-between; padding: 13px 20px`。
   * `20px` 左右在 `.embedded` 语境下被收掉（`:448-460` 只管 row/ghead/divider，`.rec` 自带 20px 由卡片 16px 承接），
   * 这里按「卡片已给 16px 横向内距」取 0，纵向保留 13px。
   */
  rec: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 13 },
  /** `.recMain:898`：`min-width: 0`（可缩，长订单号允许断行） */
  recMain: { flexGrow: 1, flexShrink: 1, flexBasis: 'auto', minWidth: 0 },
  /** `.recName:902`：`font-size: 16px; line-height: 22px` + `overflow-wrap: anywhere` */
  recName: { fontSize: 16, lineHeight: 22 },
  /** `.recTime:908`：`margin-top: 2px; font-size: 13px; line-height: 18px`，色 label-secondary */
  recTime: { marginTop: 2, fontSize: 13, lineHeight: 18 },
  /** `.recAmount:915`：`flex-shrink: 0; margin-left: 10px; font-size: 16px; font-weight: 500; line-height: 22px` */
  recAmount: { flexShrink: 0, marginLeft: 10, fontSize: 16, lineHeight: 22, fontWeight: '500' },
  /** `.divider:432`：`height: 1px; margin-left: 20px`，色 border-l1（`.embedded:456` 把左缩进收成 0） */
  divider: { height: StyleSheet.hairlineWidth, marginLeft: 0 },

  /** `.empty:925`：`flex-direction: column; align-items: center; justify-content: center; padding: 48px 24px` */
  empty: { flexDirection: 'column', alignItems: 'center', justifyContent: 'center', paddingVertical: 48 },
  /** `.emptyMain:934`：`font-size: 15px; font-weight: 500; line-height: 22px` */
  emptyMain: { fontSize: 15, fontWeight: '500', lineHeight: 22, textAlign: 'center' },
  /** `.emptySub:940`：`margin-top: 6px; font-size: 13px; line-height: 18px`，色 label-secondary */
  emptySub: { marginTop: 6, fontSize: 13, lineHeight: 18, textAlign: 'center' },
})
