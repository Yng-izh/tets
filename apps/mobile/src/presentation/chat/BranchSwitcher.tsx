/**
 * 分支切换器（W11-06）：一个位置一个 `‹ 2/5 ›`。
 *
 * 只做渲染：`chip` 由 `chatScreenModel.branchChipsOf()` 从会话树算出来（兄弟版本数、当前是第几个），
 * 组件不自己去树里找兄弟 —— 否则「界面上是 3/5，实际切的是另一条」这种错位只能靠肉眼发现。
 *
 * 只允许切**当前可见路径**上的节点的兄弟版本：这是 `selectMessageVersion` 用例的前提，
 * 也是 `chip.siblingIds` 的来源（`buildMessageVersions` 按 parentId 分组）。
 */
import type { ReactNode } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'

import { AppText, useTokens } from '@jingluo/ui-native'

import type { BranchChip } from './chatScreenModel.js'
import { CHAT_WORKBENCH_IDS, chatVersionLabelId } from './chatTestIds.js'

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
  return (
    <View testID={CHAT_WORKBENCH_IDS.branchSwitcher} style={[styles.row, { gap: tokens.space.xs }]}>
      <Pressable
        testID={CHAT_WORKBENCH_IDS.branchPrev}
        onPress={() => jump(previous)}
        disabled={previous === undefined || props.disabled}
        hitSlop={tokens.control.hitSlop}
        accessibilityRole="button"
        accessibilityLabel={props.previousLabel}
        accessibilityState={{ disabled: previous === undefined || props.disabled }}
      >
        <AppText variant="caption" tone={previous === undefined ? 'muted' : 'secondary'}>
          {props.previousLabel}
        </AppText>
      </Pressable>
      <AppText variant="caption" tone="muted" testID={chatVersionLabelId(props.chip.messageId)}>
        {`${props.chip.index}/${props.chip.total}`}
      </AppText>
      <Pressable
        testID={CHAT_WORKBENCH_IDS.branchNext}
        onPress={() => jump(next)}
        disabled={next === undefined || props.disabled}
        hitSlop={tokens.control.hitSlop}
        accessibilityRole="button"
        accessibilityLabel={props.nextLabel}
        accessibilityState={{ disabled: next === undefined || props.disabled }}
      >
        <AppText variant="caption" tone={next === undefined ? 'muted' : 'secondary'}>
          {props.nextLabel}
        </AppText>
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', paddingTop: 4 },
})
