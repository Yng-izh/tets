/**
 * QuotaPanel：「我的额度」面板的**纯渲染**复刻。
 *
 * 真源两层：
 *   · 结构 = 旧版 `src/components/consume/quotaPanelModel.ts:241 QuotaPanelView`（外壳 / 三格统计 /
 *     引导 / 加载 / 失败 / 用量列表的先后顺序）；
 *   · 样式 = 旧版 `src/components/consume/panels.module.css`（345 行，四个面板共用）。
 *
 * 只做 UI：余额、加载态、错误、重试、登录出口全部由调用方经 props 传入。旧版容器
 * `QuotaPanel.tsx` 里的 effect / client 调用一律不搬 —— 接业务是路由层的事。
 *
 * 逐属性搬运说明（每个样式块都标了「对应旧版 <文件>:<行号> <选择器>」）：
 *   · 外壳：`padding: 16px 14px`（`:16`）、`border: 1px solid --dsw-alias-border-l2`（`:17`）、
 *     `border-radius: 16px`（`:18`）、底 `--dsw-alias-bg-base`（`:19`）、字 14/22（`:22-23`）；
 *     颜色追到 `src/app/theme.css`：bg-base = bluish-00（`theme.css:119`）、border-l2（`theme.css:128`）、
 *     label-primary = bluish-1000（`theme.css:50`）→ 分别落 `tokens.color.bg` / `.border` / `.text`。
 *   · 三格统计：`.stat` 的 `flex: 1 1 0` + `margin: 4px 8px 4px 0` + `padding: 8px 10px` +
 *     `border-radius: 12px` + 底 `--dsw-alias-bg-layer-3`（`theme.css:121`）；
 *     `.stat:last-child { margin-right: 0 }`（`:59-61`）在 RN 里靠最后一格的样式覆盖表达。
 *   · 列表行：`.listItem` 的左右两列（`.listMain` flex 1 1 auto / `.listSide` flex 0 0 auto +
 *     `margin-left: 12px`）、`padding: 10px 0`、`border-bottom: 1px solid --dsw-alias-border-l1`
 *     （`theme.css:126`），最后一行的下边框由 `listItemLast` 抹掉（同 `:146-148`）。
 *
 * RN 表达不了的旧版属性（`overflow-wrap: anywhere`、`:hover`、`font: inherit` 的继承链）
 * 不进这里假装做了，统一记在交付的 gaps 里。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text as RNText, View } from 'react-native'

import { Button, pickTokens, useTokens } from '@jingluo/ui-native'

/** 静态度量（间距 / 圆角 / 字号阶梯与外观无关，两种主题下相同） */
const metrics = pickTokens('light')

/** 一格「标签 + 值」（旧版 `panels.ts:345 statRow` 的渲染结果） */
export interface PanelStat {
  readonly label: string
  readonly value: string
}

/** 一个动作按钮（旧版 `Button` 的 `variant` / `size` 原样透传） */
export interface PanelAction {
  readonly label: string
  readonly testID: string
  readonly onPress: () => void
  readonly disabled?: boolean
  readonly variant?: 'primary' | 'secondary' | 'danger' | 'dangerOutlined'
  readonly size?: 's' | 'm'
}

/**
 * 上屏错误（旧版 `panels.ts:52 PanelError` 的呈现子集）。
 *
 * 文案由调用方按 `error.i18nKey` 取好传进来（`text`）；`retry` 只在 `retryable === true` 时给，
 * 「重试」两个字沿用旧版 `retry` 这个 i18n key（`panels.ts:301`）。
 */
export interface PanelErrorView {
  readonly text: string
  /** 已确认失败的上游细节（旧版 `consumeErrUpstreamDetail` 那一行，调用方拼好） */
  readonly detail?: string
  /** 会话失效：多给一句「请重新登录」（旧版 `consumeNeedLogin`，`panels.ts:297`） */
  readonly needLogin?: boolean
  readonly retry?: { readonly testID: string; readonly onPress: () => void }
}

/** 用量列表的一行（对应旧版 `panels.ts:220-237` 的 `<li class=listItem>`） */
export interface QuotaUsageRow {
  readonly id: string
  /** 左列主信息（模型名，空则调用方传 `—`） */
  readonly title: string
  /** 左列副信息（时间） */
  readonly meta: string
  /** 右列金额 */
  readonly value: string
  /** 右列副信息（请求次数） */
  readonly sideMeta?: string
}

/** 展开后的用量区（旧版 `quotaPanelModel.ts:336-362` 的四态 + 懒加载折叠） */
export type QuotaUsageSection =
  | { readonly kind: 'collapsed' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly error: PanelErrorView }
  | { readonly kind: 'empty'; readonly text: string }
  | {
      readonly kind: 'rows'
      readonly rows: readonly QuotaUsageRow[]
      readonly moreError?: PanelErrorView
      readonly loadMore?: PanelAction
    }

/** 面板四态（旧版 `QuotaState`：anonymous / noKey 统一收成 `guide`） */
export type QuotaPanelState =
  | { readonly kind: 'loading' }
  | {
      readonly kind: 'guide'
      readonly title: string
      readonly body: string
      readonly action?: PanelAction
    }
  | { readonly kind: 'failed'; readonly error: PanelErrorView }
  | {
      readonly kind: 'ready'
      readonly stats: readonly PanelStat[]
      readonly hints: readonly string[]
      readonly usageToggle: PanelAction
      readonly usage: QuotaUsageSection
    }

export interface QuotaPanelProps {
  /** i18n 取值函数：key 沿用旧版（`consumeQuota` / `consumeLoadingMore` / `retry` / `consumeNeedLogin`） */
  readonly t: (key: string) => string
  readonly state: QuotaPanelState
  readonly testID?: string
}

/**
 * 动作行：对应旧版 `panels.module.css:336-345` `.actions` / `.actions > *`。
 * 容器 `margin-top: 8px` + 可换行行方向；每个子项 `margin: 6px 8px 0 0`。
 */
const ActionRow = (props: { readonly actions: readonly PanelAction[] }): ReactNode => {
  if (props.actions.length === 0) {
    return null
  }
  return (
    <View style={styles.actions}>
      {props.actions.map((action) => (
        <View key={action.testID} style={styles.actionSlot}>
          <Button
            label={action.label}
            testID={action.testID}
            onPress={action.onPress}
            size={action.size ?? 's'}
            variant={action.variant ?? 'secondary'}
            disabled={action.disabled === true}
          />
        </View>
      ))}
    </View>
  )
}

/**
 * 失败块：对应旧版 `panels.module.css:111-129` `.error` / `.errorText` / `.error > * + *`
 * 与 `panels.ts:278 errorBlock`（文案 + 上游细节 + 「请重新登录」+ 仅可重试时出现的重试按钮）。
 */
const ErrorBlock = (props: {
  readonly error: PanelErrorView
  readonly t: (key: string) => string
}): ReactNode => {
  const tokens = useTokens()
  return (
    <View style={[styles.error, { backgroundColor: tokens.color.hoverDanger }]}>
      <RNText style={[metrics.type.chip, styles.errorText, { color: tokens.color.danger }]}>
        {props.error.text}
      </RNText>
      {props.error.detail === undefined ? null : (
        <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>{props.error.detail}</RNText>
      )}
      {props.error.needLogin === true ? (
        <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>
          {props.t('consumeNeedLogin')}
        </RNText>
      ) : null}
      {props.error.retry === undefined ? null : (
        <View style={styles.actionSlot}>
          <Button
            label={props.t('retry')}
            testID={props.error.retry.testID}
            onPress={props.error.retry.onPress}
            size="s"
            variant="secondary"
          />
        </View>
      )}
    </View>
  )
}

/** 统计格：对应旧版 `panels.module.css:48-81` `.stat` / `.stat:last-child` / `.statLabel` / `.statValue` */
const StatCells = (props: { readonly stats: readonly PanelStat[] }): ReactNode => {
  const tokens = useTokens()
  return (
    <View style={styles.stats}>
      {props.stats.map((stat, index) => (
        <View
          key={stat.label}
          style={[
            styles.stat,
            index === props.stats.length - 1 ? styles.statLast : null,
            { backgroundColor: tokens.color.bgLayer3 },
          ]}
        >
          <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>{stat.label}</RNText>
          <RNText style={[styles.statValue, { color: tokens.color.text }]}>{stat.value}</RNText>
        </View>
      ))}
    </View>
  )
}

/** 用量行：对应旧版 `panels.ts:216-238` + `panels.module.css:132-183` */
const UsageList = (props: {
  readonly rows: readonly QuotaUsageRow[]
}): ReactNode => {
  const tokens = useTokens()
  return (
    <View style={styles.list}>
      {props.rows.map((row, index) => (
        <View
          key={row.id}
          style={[
            styles.listItem,
            index === props.rows.length - 1 ? styles.listItemLast : null,
            { borderBottomColor: tokens.color.borderSoft },
          ]}
        >
          <View style={styles.listMain}>
            <RNText style={[styles.listTitle, { color: tokens.color.text }]}>{row.title}</RNText>
            <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>{row.meta}</RNText>
          </View>
          <View style={styles.listSide}>
            <RNText style={[styles.listValue, { color: tokens.color.text }]}>{row.value}</RNText>
            {row.sideMeta === undefined ? null : (
              <RNText style={[metrics.type.caption, { color: tokens.color.textMuted }]}>{row.sideMeta}</RNText>
            )}
          </View>
        </View>
      ))}
    </View>
  )
}

/** 加载中：一行灰字（旧版 `panels.ts:267 loadingBlock` → `.hint`，不用骨架屏） */
const LoadingLine = (props: { readonly t: (key: string) => string }): ReactNode => {
  const tokens = useTokens()
  return (
    <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
      {props.t('consumeLoadingMore')}
    </RNText>
  )
}

export function QuotaPanel(props: QuotaPanelProps): ReactNode {
  const tokens = useTokens()
  const { t, state } = props
  return (
    <View
      testID={props.testID}
      style={[styles.panel, { borderColor: tokens.color.border, backgroundColor: tokens.color.bg }]}
    >
      <RNText style={[styles.panelTitle, { color: tokens.color.text }]} accessibilityRole="header">
        {t('consumeQuota')}
      </RNText>

      {state.kind === 'guide' ? (
        <>
          <View style={[styles.guide, { backgroundColor: tokens.color.bgLayer3 }]}>
            <RNText style={[styles.guideTitle, { color: tokens.color.text }]}>{state.title}</RNText>
            <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
              {state.body}
            </RNText>
          </View>
          <ActionRow actions={state.action === undefined ? [] : [state.action]} />
        </>
      ) : null}

      {state.kind === 'loading' ? <LoadingLine t={t} /> : null}

      {state.kind === 'failed' ? <ErrorBlock error={state.error} t={t} /> : null}

      {state.kind === 'ready' ? (
        <>
          <StatCells stats={state.stats} />
          {state.hints.map((hint) => (
            <RNText key={hint} style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
              {hint}
            </RNText>
          ))}
          <ActionRow actions={[state.usageToggle]} />
          {state.usage.kind === 'loading' ? <LoadingLine t={t} /> : null}
          {state.usage.kind === 'failed' ? <ErrorBlock error={state.usage.error} t={t} /> : null}
          {state.usage.kind === 'empty' ? (
            <RNText style={[metrics.type.caption, styles.hint, { color: tokens.color.textMuted }]}>
              {state.usage.text}
            </RNText>
          ) : null}
          {state.usage.kind === 'rows' ? (
            <>
              <UsageList rows={state.usage.rows} />
              {state.usage.moreError === undefined ? null : (
                <ErrorBlock error={state.usage.moreError} t={t} />
              )}
              <ActionRow actions={state.usage.loadMore === undefined ? [] : [state.usage.loadMore]} />
            </>
          ) : null}
        </>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  /*
   * 面板外壳：对应旧版 panels.module.css:11-24 `.panel`
   * （display flex column / width 100% / padding 16px 14px / 1px 描边 border-l2 / 圆角 16 /
   *  底 bg-base / 字 14px-22px）。RN 的默认轴是 column，这里仍显式写出来。
   */
  panel: {
    flexDirection: 'column',
    width: '100%',
    paddingVertical: metrics.space.lg, // 16（theme.css 无该档，取旧版字面值）
    paddingHorizontal: metrics.space.tight, // 14
    borderWidth: 1,
    borderRadius: metrics.radius.lg, // 16
  },
  // 标题：对应旧版 :26-31 `.panelTitle`（margin 0 0 4px / 16px / 24px / 600）
  panelTitle: {
    marginBottom: metrics.space.xs, // 4
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '600',
  },
  // 引导块：对应旧版 :97-102 `.guide`（margin-top 8 / padding 12 / 圆角 12 / 底 bg-layer-3）
  guide: {
    marginTop: metrics.space.sm, // 8
    padding: metrics.space.md, // 12
    borderRadius: metrics.radius.panel, // 12
  },
  // 引导标题：对应旧版 :104-109 `.guideTitle`（margin 0 / 14px / 22px / 600）
  guideTitle: {
    fontSize: 14,
    lineHeight: 22,
    fontWeight: '600',
  },
  // 说明行：对应旧版 :83-88 `.hint`（margin 6px 0 0 / 12px / 18px / label-tertiary）
  // 6 不是 space 档（最接近的 sm = 8），照抄旧版字面值。
  hint: {
    marginTop: 6,
  },
  // 失败块：对应旧版 :111-118 `.error`（margin-top 8 / padding 10px 12px / 圆角 12 / hover-danger 底）
  error: {
    marginTop: metrics.space.sm,
    paddingVertical: metrics.space.gap, // 10
    paddingHorizontal: metrics.space.md, // 12
    borderRadius: metrics.radius.panel, // 12
    // `.error > * + * { margin-top: 8px }`（:127-129）：非首个子项各自上移 8
    gap: metrics.space.sm,
  },
  // 错误文案：对应旧版 :120-125 `.errorText`（margin 0 / 13px / 20px / state-error-primary）
  errorText: {
    margin: 0,
  },
  // 统计容器：对应旧版 :42-46 `.stats`（flex-wrap wrap / margin-top 6）
  stats: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    marginTop: 6,
  },
  // 统计格：对应旧版 :48-57 `.stat`（flex 1 1 0 / column / min-width 0 / margin 4 8 4 0 / padding 8 10 / 圆角 12）
  stat: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    flexDirection: 'column',
    minWidth: 0,
    marginTop: metrics.space.xs, // 4
    marginRight: metrics.space.sm, // 8
    marginBottom: metrics.space.xs,
    paddingVertical: metrics.space.sm, // 8
    paddingHorizontal: metrics.space.gap, // 10
    borderRadius: metrics.radius.panel, // 12
  },
  // 最后一格去掉右外边距：对应旧版 :59-61 `.stat:last-child`
  statLast: {
    marginRight: 0,
  },
  // 统计值：对应旧版 :75-81 `.statValue`（15px / 22px / 600 / label-primary）
  statValue: {
    fontSize: 15,
    lineHeight: 22,
    fontWeight: '600',
  },
  // 动作行容器：对应旧版 :336-341 `.actions`（flex-wrap / align-items center / margin-top 8）
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginTop: metrics.space.sm,
  },
  // 动作行里的每个子项：对应旧版 :343-345 `.actions > *`（margin 6px 8px 0 0）
  actionSlot: {
    marginTop: 6,
    marginRight: metrics.space.sm, // 8
  },
  // 列表：对应旧版 :132-136 `.list`（margin 8px 0 0 / 无内边距 / 去列表符号）
  list: {
    marginTop: metrics.space.sm,
  },
  // 列表行：对应旧版 :138-144 `.listItem`（flex-start / space-between / padding 10px 0 / 下边框 1px border-l1）
  listItem: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    paddingVertical: metrics.space.gap, // 10
    borderBottomWidth: 1,
  },
  // 最后一行不画下边框：对应旧版 :146-148 `.listItem:last-child`
  listItemLast: {
    borderBottomWidth: 0,
  },
  // 左列：对应旧版 :150-155 `.listMain`（flex 1 1 auto / column / min-width 0）
  listMain: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 'auto',
    flexDirection: 'column',
    minWidth: 0,
  },
  // 左列主文案：对应旧版 :157-162 `.listTitle`（13px / 20px / 600）
  listTitle: {
    fontSize: 13,
    lineHeight: 20,
    fontWeight: '600',
  },
  // 右列：对应旧版 :171-177 `.listSide`（flex 0 0 auto / column / 右对齐 / margin-left 12）
  listSide: {
    flexGrow: 0,
    flexShrink: 0,
    flexBasis: 'auto',
    flexDirection: 'column',
    alignItems: 'flex-end',
    marginLeft: metrics.space.md, // 12
  },
  // 右列主文案：对应旧版 :179-183 `.listValue`（13px / 20px / 600）
  listValue: {
    fontSize: 13,
    lineHeight: 20,
    fontWeight: '600',
  },
})
