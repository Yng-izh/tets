/**
 * 分支切换器（W11-06）：一个位置一个 `‹ 2 / 5 ›`。
 *
 * 只做渲染：`chip` 由 `chatScreenModel.branchChipsOf()` 从会话树算出来（兄弟版本数、当前是第几个），
 * 组件不自己去树里找兄弟 —— 否则「界面上是 3/5，实际切的是另一条」这种错位只能靠肉眼发现。
 *
 * 只允许切**当前可见路径**上的节点的兄弟版本：这是 `selectMessageVersion` 用例的前提，
 * 也是 `chip.siblingIds` 的来源（`buildMessageVersions` 按 parentId 分组）。
 *
 * 本轮按旧版 `src/components/messages/BranchSwitcher.tsx`(56 行) +
 * `BranchSwitcher.module.css`(26 行) 逐属性复刻：两侧是**真 14px 雪佛龙图标按钮**（左那颗转 180°），
 * 不再是文字标签；按钮壳是旧版 `base/IconButton` 的 `xs` 档（28×28 圆形，三档见
 * `IconButton.module.css:52-65`），直接复用 `@jingluo/ui-native` 的 `IconButton`，不在这里另造一份。
 */
import type { ReactNode } from 'react'
import { StyleSheet, Text, View } from 'react-native'

import { IconButton, IconChevronRightOutline14, useTokens } from '@jingluo/ui-native'

import type { BranchChip } from './chatScreenModel.js'
import { CHAT_WORKBENCH_IDS, chatVersionLabelId } from './chatTestIds.js'

/**
 * `2 / 5` 计数文本：**15px / 18px / 500 + 等宽数字**。
 * 旧版依据 `messages/BranchSwitcher.module.css:12-20` `.count`：
 * `font-size: 15px; line-height: 18px; font-weight: 500; font-variant-numeric: tabular-nums;
 *  white-space: nowrap; color: var(--dsw-alias-label-tertiary)`。
 * `tokens.type` 里没有 15/18 这一档（最小档 12/18、13/20，最近的是 13/20），不许在页面里新增令牌，
 * 所以就地写常量并注明出处；`white-space: nowrap` 在 RN 的 `Text` 上必须显式 `numberOfLines={1}`
 * （见渲染处），`user-select: none`（`:19`）在 RN 的 `Text` 上默认不选中，不需要声明。
 */
const COUNT_TYPE = {
  fontSize: 15,
  lineHeight: 18,
  fontWeight: '500',
  fontVariant: ['tabular-nums'],
} as const

/** 旧版 `.previous svg { transform: rotate(180deg) }`（`BranchSwitcher.module.css:8-10`）：左箭头由右箭头转过来 */
const CHEVRON_ICON_SIZE = 14

export interface BranchSwitcherProps {
  readonly chip: BranchChip
  readonly previousLabel: string
  readonly nextLabel: string
  readonly disabled: boolean
  readonly onSelect: (messageId: string) => void
}

export function BranchSwitcher(props: BranchSwitcherProps): ReactNode {
  const tokens = useTokens()
  const at = props.chip.siblingIds.indexOf(props.chip.messageId)
  const previous = at > 0 ? props.chip.siblingIds[at - 1] : undefined
  const next = at >= 0 && at < props.chip.siblingIds.length - 1 ? props.chip.siblingIds[at + 1] : undefined
  const jump = (target: string | undefined): void => {
    if (target !== undefined && !props.disabled) {
      props.onSelect(target)
    }
  }
  /*
   * 旧版 `BranchSwitcher.tsx:28-30`：`if (ids.length <= 1) return null`。
   * `branchChipsOf()` 已经只产出 `ids.length > 1` 的 chip（`chatScreenModel.ts:139-141`），
   * 这条守卫是同一口径的第二道，防止上游换实现后单版本消息上冒出一个点不动的 `1 / 1`。
   */
  if (props.chip.total <= 1) {
    return null
  }
  const previousDisabled = previous === undefined || props.disabled
  const nextDisabled = next === undefined || props.disabled
  return (
    /*
     * 旧版 `.switcher`（`messages/BranchSwitcher.module.css:1-6`）：
     * `display: flex; align-items: center; gap: 2px; height: 28px`。
     * `gap: 2px` → `tokens.space.xxs`；`height: 28px` → `tokens.control.height.xs`
     * （`--ds-control-height-xs`，theme.css:13），与两侧 `IconButton` 的 `xs` 直径同值，
     * 所以这一行的高度就是按钮的高度，不加任何垂直 padding。
     */
    <View
      testID={CHAT_WORKBENCH_IDS.branchSwitcher}
      style={[styles.row, { gap: tokens.space.xxs, height: tokens.control.height.xs }]}
    >
      {/* `BranchSwitcher.tsx:38-44` 左按钮：`IconButton` + `styles.previous`（svg 转 180°） */}
      <View style={styles.previous}>
        <IconButton
          testID={CHAT_WORKBENCH_IDS.branchPrev}
          size="xs"
          tone="tertiary"
          onPress={() => jump(previous)}
          disabled={previousDisabled}
          accessibilityLabel={props.previousLabel}
        >
          <IconChevronRightOutline14 size={CHEVRON_ICON_SIZE} />
        </IconButton>
      </View>
      {/*
        `BranchSwitcher.tsx:45-47` 的计数：旧版 JSX 是 `{index + 1} / {ids.length}`，
        渲染出来**带两侧空格**（`2 / 5`），这里照抄同一份文案，不做紧凑化。
        颜色 `--dsw-alias-label-tertiary`（`BranchSwitcher.module.css:13`）→ `tokens.color.textMuted`
        （浅色 bluish-600 / 暗色 bluish-400，与 `label-tertiary` 同档）。
      */}
      <Text
        style={[COUNT_TYPE, { color: tokens.color.textMuted }]}
        numberOfLines={1}
        testID={chatVersionLabelId(props.chip.messageId)}
      >
        {`${props.chip.index} / ${props.chip.total}`}
      </Text>
      {/* `BranchSwitcher.tsx:48-53` 右按钮：同一颗 14px 雪佛龙，不转 */}
      <IconButton
        testID={CHAT_WORKBENCH_IDS.branchNext}
        size="xs"
        tone="tertiary"
        onPress={() => jump(next)}
        disabled={nextDisabled}
        accessibilityLabel={props.nextLabel}
      >
        <IconChevronRightOutline14 size={CHEVRON_ICON_SIZE} />
      </IconButton>
    </View>
  )
}

const styles = StyleSheet.create({
  /** 对应 `.switcher`（`messages/BranchSwitcher.module.css:1-6`）的 `display: flex; align-items: center`
   *  —— `gap` 与 `height` 逐值给在渲染处（都取自 tokens）。 */
  row: { flexDirection: 'row', alignItems: 'center' },
  /** 对应 `.previous svg { transform: rotate(180deg) }`（`messages/BranchSwitcher.module.css:8-10`） */
  previous: { transform: [{ rotate: '180deg' }] },
})
