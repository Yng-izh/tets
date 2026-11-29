/**
 * MyCardsTab：「我的卡密」Tab 的**纯渲染**复刻（旧版 `src/components/consume/MyCardsTab.tsx`
 * + 列表渲染层 `src/components/consume/myCardsListView.ts`）。
 *
 * 旧版这一块的排版真源是 `src/components/consume/AccountConsume.module.css`（兑换表单、状态块、
 * 反馈条、卡密行都在那份文件里），所以每个样式块都标了那份文件的行号；
 * 只有「动作行」沿用 `panels.module.css:336-345` 的口径。
 *
 * 结构按旧版还原（顺序不许调换）：
 *   自动兑现提示卡（有才画）→ 区块一「兑换卡密」（标题 + 输入框/按钮一行 + 四态反馈条）→
 *   区块二「我的卡密」（标题 + 加载中 / 错误（重试 + 去登录）/ 空态（去购买）/ 卡密行列表）。
 *
 * 只做 UI：拉订单、提交兑换、复制卡密全都由调用方传入（旧版的 `consume.orders.my()` /
 * `consume.redeem.redeem()` / `afterRedeemed()` 一律不搬）。卡密全文只经 `code` 交给剪贴板与
 * 兑换入口，**上屏的只有掩码**（`maskedCardNo`），与旧版 `maskCardNo` 口径一致。
 *
 * 旧版里 RN 表达不了的（`:focus-visible` 的 `box-shadow: 0 0 0 2px`、`:hover`、
 * `overflow-wrap: anywhere` / `word-break`）记在交付 gaps 里。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text as RNText, TextInput, View } from 'react-native'

import { Button, pickTokens, useTokens } from '@jingluo/ui-native'

const metrics = pickTokens('light')

/** 一个动作按钮 */
export interface CardPanelAction {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
  readonly disabled?: boolean
  readonly variant?: 'primary' | 'secondary' | 'danger' | 'dangerOutlined'
  readonly size?: 's' | 'm'
}

/** 上屏错误（文案由调用方按 `error.i18nKey` 取好） */
export interface CardPanelError {
  readonly text: string
  readonly retry?: { readonly testID: string; readonly onPress: () => void }
  /** 数据源是登录态（JWT）：未登录时唯一的出路是去登录，不是重试 */
  readonly login?: { readonly testID: string; readonly onPress: () => void }
}

/**
 * 反馈条四档语气（对应旧版 `AccountConsume.module.css:221-252`
 * `.feedback` / `.feedbackOk` / `.feedbackWarn` / `.feedbackError`）。
 * 文案由调用方用旧版同一批 key 拼（`consumeRedeemConfirming` / `consumeRedeemSuccess` /
 * `consumeRedeemFailed` / `walletAutoRedeem*` …），本组件不改任何一个 key。
 */
export interface CardFeedback {
  readonly tone: 'neutral' | 'ok' | 'warn' | 'error'
  readonly text: string
  readonly actions?: readonly CardPanelAction[]
}

/** 一条卡密订单（旧版 `myCardsListView.ts:95 cardRow` 的呈现子集） */
export interface CardRowView {
  readonly id: string
  /** 完整卡号：只交给剪贴板/兑换入口，**不上屏**；没有卡号的订单传空串 */
  readonly code: string
  /** 上屏的掩码卡号（`••••3456`）；`null` = 这张单还没有卡，不渲染卡号节点 */
  readonly maskedCardNo: string | null
  readonly statusText: string
  /** 已完成（`chipUsed` 绿底）还是其它状态（默认灰底） */
  readonly completed: boolean
  readonly amountText: string
  readonly timeText: string
  /** 还能兑才长「去兑换」按钮（旧版 `isOrderRedeemable` 的结论由调用方给） */
  readonly canRedeem: boolean
}

/** 列表四态 */
export type CardListView =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly error: CardPanelError }
  | { readonly kind: 'empty'; readonly goBuy?: CardPanelAction }
  | { readonly kind: 'rows'; readonly rows: readonly CardRowView[] }

/** 兑换区块（受控：输入框的值与提交动作都由调用方持有） */
export interface RedeemSectionView {
  readonly value: string
  readonly busy: boolean
  readonly onChangeText: (next: string) => void
  readonly onSubmit: () => void
  readonly feedback?: CardFeedback
}

export interface MyCardsTabProps {
  /** i18n 取值函数：key 沿用旧版（`consumeRedeemTitle` / `consumeRedeemPlaceholder` /
   *  `oursRedeemAction` / `consumeRedeemBusy` / `accountConsumeTabCards` / `oursPurchasesLoading` /
   *  `oursPurchasesRetry` / `sub2authLogin` / `oursPurchasesEmpty` / `oursPayAction` /
   *  `oursPayRecordsCopyCard` / `oursPurchasesGoRedeem`） */
  readonly t: (key: string) => string
  readonly testID?: string
  /** 付款回来那次自动兑现的提示卡（`null` / 不传 = 这次没有自动兑现过） */
  readonly autoRedeem?: CardFeedback | null
  readonly redeem: RedeemSectionView
  readonly list: CardListView
  /** 复制**完整**卡号（全文只走剪贴板，不进上屏文本） */
  readonly onCopyCard: (code: string) => void
  /** 「去兑换」：只把卡号填进上面的输入框，**绝不代替用户提交** */
  readonly onGoRedeem: (code: string) => void
  /** 列表自己的「我的卡密」小标题：设置弹层里那一行已经写了分组名，独立渲染时才传 false */
  readonly hideListTitle?: boolean
}

/** 动作行：对应旧版 `panels.module.css:336-345` `.actions` / `.actions > *` */
const ActionRow = (props: { readonly actions: readonly CardPanelAction[] }): ReactNode => {
  if (props.actions.length === 0) {
    return null
  }
  return (
    <View style={styles.stateActions}>
      {props.actions.map((action) => (
        <Button
          key={action.testID}
          label={action.label}
          testID={action.testID}
          onPress={action.onPress}
          size={action.size ?? 'm'}
          variant={action.variant ?? 'secondary'}
          disabled={action.disabled === true}
        />
      ))}
    </View>
  )
}

/** 反馈条：对应旧版 `AccountConsume.module.css:221-252` `.feedback` 与三档语气修饰 */
const FeedbackBar = (props: { readonly feedback: CardFeedback }): ReactNode => {
  const tokens = useTokens()
  // 底色取旧版四个修饰类的 `background`，字色取各自的 `color`（`:232-246`）：
  // 绿底配 green-900、琥珀底配 amber-900（两枚 alias 里没有，按 palette 原始色阶取）。
  const background = {
    neutral: tokens.color.interactiveHover,
    ok: tokens.color.okBg,
    warn: tokens.color.warningBg,
    error: tokens.color.hoverDanger,
  }[props.feedback.tone]
  const textColor = {
    neutral: tokens.color.text,
    ok: tokens.palette.green900,
    warn: tokens.palette.amber900,
    error: tokens.color.danger,
  }[props.feedback.tone]
  return (
    <View style={[styles.feedback, { backgroundColor: background }]}>
      <RNText style={[styles.feedbackText, { color: textColor }]}>{props.feedback.text}</RNText>
      {props.feedback.actions === undefined ? null : (
        <View style={styles.feedbackActions}>
          <ActionRow actions={props.feedback.actions} />
        </View>
      )}
    </View>
  )
}

/** 卡密行：对应旧版 `myCardsListView.ts:95-175` 与 `AccountConsume.module.css:128-184` */
const CardRows = (props: {
  readonly rows: readonly CardRowView[]
  readonly busy: boolean
  readonly t: (key: string) => string
  readonly onCopyCard: (code: string) => void
  readonly onGoRedeem: (code: string) => void
}): ReactNode => {
  const tokens = useTokens()
  return (
    <View style={styles.list}>
      {props.rows.map((row) => (
        <View key={row.id} style={[styles.item, { borderColor: tokens.color.border }]}>
          <View style={styles.itemTop}>
            {/* 卡号：只有真的拿到卡号才渲染这个节点（掩码上屏，复制仍取全文） */}
            {row.maskedCardNo === null ? null : (
              <RNText style={[styles.tail, { color: tokens.color.text }]}>{row.maskedCardNo}</RNText>
            )}
            <RNText
              style={[
                styles.chip,
                row.completed
                  ? { backgroundColor: tokens.color.okBg, color: tokens.palette.green900 }
                  : { backgroundColor: tokens.color.interactiveHover, color: tokens.color.textSecondary },
              ]}
            >
              {row.statusText}
            </RNText>
          </View>
          <View style={styles.itemMeta}>
            <RNText style={[styles.itemMetaText, { color: tokens.color.textMuted }]}>{row.amountText}</RNText>
            <RNText style={[styles.itemMetaText, { color: tokens.color.textMuted }]}>{row.timeText}</RNText>
          </View>
          {row.code === '' ? null : (
            <View style={styles.itemActions}>
              <Button
                label={props.t('oursPayRecordsCopyCard')}
                testID={`${row.id}-copy`}
                onPress={() => props.onCopyCard(row.code)}
                size="m"
                variant="secondary"
              />
              {/* 只有「还能兑」的卡才长这个按钮：作废 / 过期 / 已兑换的一概不出现 */}
              {row.canRedeem ? (
                <Button
                  label={props.t('oursPurchasesGoRedeem')}
                  testID={`${row.id}-redeem`}
                  onPress={() => props.onGoRedeem(row.code)}
                  size="m"
                  variant="secondary"
                  disabled={props.busy}
                />
              ) : null}
            </View>
          )}
        </View>
      ))}
    </View>
  )
}

export function MyCardsTab(props: MyCardsTabProps): ReactNode {
  const tokens = useTokens()
  const { t, list, redeem } = props
  return (
    <View testID={props.testID} style={styles.body}>
      {/* 自动兑现提示卡：放在兑换表单**上面**（用户回来第一眼要看的是「钱到没到」） */}
      {props.autoRedeem === null || props.autoRedeem === undefined ? null : (
        <FeedbackBar feedback={props.autoRedeem} />
      )}

      {/* 区块一：兑换卡密（`AccountConsume.module.css:76-90` `.section` / `.sectionTitle`） */}
      <View style={styles.section}>
        <RNText style={[styles.sectionTitle, { color: tokens.color.textSecondary }]}>
          {t('consumeRedeemTitle')}
        </RNText>
        <View style={styles.form}>
          <TextInput
            value={redeem.value}
            onChangeText={redeem.onChangeText}
            placeholder={t('consumeRedeemPlaceholder')}
            placeholderTextColor={tokens.color.textMuted}
            accessibilityLabel={t('consumeRedeemTitle')}
            autoCapitalize="characters"
            autoCorrect={false}
            editable={!redeem.busy}
            style={[
              styles.input,
              { borderColor: tokens.color.border, backgroundColor: tokens.color.bg, color: tokens.color.text },
            ]}
          />
          <Button
            label={redeem.busy ? t('consumeRedeemBusy') : t('oursRedeemAction')}
            testID="card-redeem-submit"
            onPress={redeem.onSubmit}
            size="m"
            variant="primary"
            disabled={redeem.busy || redeem.value.trim() === ''}
          />
        </View>
        {redeem.feedback === undefined ? null : <FeedbackBar feedback={redeem.feedback} />}
      </View>

      {/* 区块二：我的卡密 */}
      <View style={styles.section}>
        {props.hideListTitle === true ? null : (
          <RNText style={[styles.sectionTitle, { color: tokens.color.textSecondary }]}>
            {t('accountConsumeTabCards')}
          </RNText>
        )}
        {list.kind === 'loading' ? (
          // 状态块：对应旧版 `AccountConsume.module.css:92-100` `.state` / `:102-108` `.stateText`
          <View style={[styles.state, { backgroundColor: tokens.color.interactiveHover }]}>
            <RNText style={[styles.stateText, { color: tokens.color.textSecondary }]}>
              {t('oursPurchasesLoading')}
            </RNText>
          </View>
        ) : null}
        {list.kind === 'failed' ? (
          <View style={[styles.state, { backgroundColor: tokens.color.interactiveHover }]}>
            <RNText style={[styles.stateText, { color: tokens.color.textSecondary }]}>{list.error.text}</RNText>
            <ActionRow
              actions={[
                ...(list.error.retry === undefined
                  ? []
                  : [
                      {
                        label: t('oursPurchasesRetry'),
                        testID: list.error.retry.testID,
                        onPress: list.error.retry.onPress,
                      },
                    ]),
                ...(list.error.login === undefined
                  ? []
                  : [
                      {
                        label: t('sub2authLogin'),
                        testID: list.error.login.testID,
                        onPress: list.error.login.onPress,
                      },
                    ]),
              ]}
            />
          </View>
        ) : null}
        {list.kind === 'empty' ? (
          <View style={[styles.state, { backgroundColor: tokens.color.interactiveHover }]}>
            <RNText style={[styles.stateText, { color: tokens.color.textSecondary }]}>
              {t('oursPurchasesEmpty')}
            </RNText>
            <ActionRow
              actions={
                list.goBuy === undefined
                  ? []
                  : [{ ...list.goBuy, label: list.goBuy.label === '' ? t('oursPayAction') : list.goBuy.label }]
              }
            />
          </View>
        ) : null}
        {list.kind === 'rows' ? (
          <CardRows
            rows={list.rows}
            busy={redeem.busy}
            t={t}
            onCopyCard={props.onCopyCard}
            onGoRedeem={props.onGoRedeem}
          />
        ) : null}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  // 面板主体：对应旧版 `AccountConsume.module.css:68-74` `.body`（column / gap 12 / padding 12px 2px 4px）
  body: {
    flexDirection: 'column',
    gap: metrics.space.md, // 12
    paddingTop: metrics.space.md,
    paddingHorizontal: 2,
    paddingBottom: metrics.space.xs, // 4
  },
  // 区块：对应旧版 :76-81 `.section`（column / gap 8）
  section: {
    flexDirection: 'column',
    gap: metrics.space.sm,
  },
  // 区块标题：对应旧版 :83-89 `.sectionTitle`（margin 0 / 13px / 600 / 次级色）
  sectionTitle: {
    fontSize: 13,
    fontWeight: '600',
    lineHeight: 20,
  },
  // 表单一行：对应旧版 :187-192 `.form`（可换行行方向 / gap 8）
  form: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: metrics.space.sm,
  },
  // 输入框：对应旧版 :194-205 `.input`（flex 1 1 180px / 高 36 / padding 0 10 / 1px 描边 border-l2 /
  // 圆角 8 / 底 bg-base / 14px）
  input: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 180,
    minWidth: 0,
    height: metrics.control.height.m, // 36
    paddingHorizontal: metrics.space.gap, // 10
    paddingVertical: 0,
    borderWidth: 1,
    borderRadius: metrics.radius.item, // 8
    fontSize: 14,
  },
  // 状态块：对应旧版 :92-100 `.state`（column / gap 8 / flex-start / padding 12 14 / 圆角 10 /
  // 底 interactive-bg-hover）
  state: {
    flexDirection: 'column',
    gap: metrics.space.sm,
    alignItems: 'flex-start',
    paddingVertical: metrics.space.md, // 12
    paddingHorizontal: metrics.space.tight, // 14
    borderRadius: metrics.radius.md, // 10
  },
  // 状态文案：对应旧版 :102-108 `.stateText`（14px / 22px / 次级色）
  stateText: {
    fontSize: 14,
    lineHeight: 22,
  },
  // 状态动作行：对应旧版 :110-115 `.stateActions`（可换行 / gap 8）
  stateActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: metrics.space.sm,
  },
  // 卡密列表：对应旧版 :118-126 `.list`（column / gap 8 / 无内外边距）
  list: {
    flexDirection: 'column',
    gap: metrics.space.sm,
  },
  // 卡密行：对应旧版 :128-136 `.item`（column / gap 6 / padding 10 12 / 1px 描边 border-l2 / 圆角 10）
  item: {
    flexDirection: 'column',
    gap: 6,
    minWidth: 0,
    paddingVertical: metrics.space.gap, // 10
    paddingHorizontal: metrics.space.md, // 12
    borderWidth: 1,
    borderRadius: metrics.radius.md, // 10
  },
  // 行首（卡号 + 状态）：对应旧版 :138-145 `.itemTop`（可换行 / gap 6 8 / baseline / space-between）
  itemTop: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    alignItems: 'baseline',
    justifyContent: 'space-between',
    minWidth: 0,
  },
  // 掩码卡号：对应旧版 :147-153 `.tail`（等宽族 / 15px / 字距 0.04em / 主文字色）
  tail: {
    fontFamily: metrics.type.fontFamily.mono.android,
    fontSize: 15,
    letterSpacing: 0.6, // 0.04em × 15px
  },
  // 状态片：对应旧版 :155-163 `.chip`（不收缩 / padding 2 8 / 圆角 999 / 12px / 18px）
  // 999 与 tokens.radius.pill（4096）都等于「完全圆头」，取 token 以免另造一档。
  chip: {
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: 'auto',
    paddingVertical: metrics.space.xxs, // 2
    paddingHorizontal: metrics.space.sm, // 8
    borderRadius: metrics.radius.pill,
    fontSize: 12,
    lineHeight: 18,
  },
  // 元信息行：对应旧版 :170-177 `.itemMeta`（可换行 / gap 4 10 / 12px / 18px / 三级色）
  itemMeta: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: metrics.space.xs,
    alignItems: 'center',
  },
  itemMetaText: {
    fontSize: 12,
    lineHeight: 18,
  },
  // 行内动作：对应旧版 :179-184 `.itemActions`（可换行 / gap 8）
  itemActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: metrics.space.sm,
  },
  // 反馈条：对应旧版 :221-231 `.feedback`（padding 10 12 / 圆角 10 / 14px / 22px）
  feedback: {
    paddingVertical: metrics.space.gap, // 10
    paddingHorizontal: metrics.space.md, // 12
    borderRadius: metrics.radius.md, // 10
  },
  feedbackText: {
    fontSize: 14,
    lineHeight: 22,
  },
  // 反馈条里的动作：对应旧版 :247-253 `.feedbackActions`（可换行 / gap 8 / margin-top 8）
  feedbackActions: {
    marginTop: metrics.space.sm,
  },
})
