/**
 * 「从这里分支」的确认弹层（W14-04 子项 E）。
 *
 * 弹层只显示 ViewModel 算好的**两组数字**：
 *   · 带入 N 条（`kept`）；
 *   · **之后的 M 条不会带入**（`dropped`）—— 这一行是弹层存在的理由：
 *     会话级分支会**新建一条会话**，分叉点之后的回答不会跟过去。不先说清楚，
 *     用户会以为「分支」等于「复制整段对话」。
 *
 * 数字只有一处来源（`branchPointOf` 的返回值），组件不数、不猜、不四舍五入。
 * 锚点不在可见路径上时 `confirmable === false`：只解释、不给确认按钮 ——
 * 降级成「末条」会分叉出用户从未选过的历史。
 *
 * 弹层用共享的 `Modal`（系统返回键 / 遮罩点击都走 `onRequestClose`，
 * 不会出现「返回键没反应」的死键）；这里 `dismissible` 保持默认开：分支不危险，取消无害。
 */
import type { ReactNode } from 'react'
import { StyleSheet, View } from 'react-native'

import { Modal } from '../components/Modal.js'
import { AppText } from '../components/Text.js'
import { useTokens } from '../theme/useTokens.js'
import { CHAT_TOOL_IDS } from './chatToolIds.js'

export interface BranchFromHereSheetProps {
  readonly visible: boolean
  readonly title: string
  /** 主文案（含带入 / 不带入两句） */
  readonly message: string
  /** 「带入 N 条」 */
  readonly keptMessage: string
  /** 「之后的 M 条不会带入」 */
  readonly droppedMessage: string
  readonly confirmLabel: string
  readonly cancelLabel: string
  /** `false` = 锚点不在可见路径上：只解释，不给确认按钮 */
  readonly confirmable: boolean
  readonly busy?: boolean
  readonly onConfirm: () => void
  readonly onCancel: () => void
  readonly testID?: string
}

export function BranchFromHereSheet(props: BranchFromHereSheetProps): ReactNode {
  const tokens = useTokens()
  return (
    <Modal
      visible={props.visible}
      title={props.title}
      testID={props.testID ?? CHAT_TOOL_IDS.branchConfirm}
      confirmLabel={props.confirmable ? props.confirmLabel : undefined}
      cancelLabel={props.cancelLabel}
      onConfirm={props.confirmable ? props.onConfirm : undefined}
      onRequestClose={props.onCancel}
      busy={props.busy}
    >
      <View style={{ gap: tokens.space.sm }}>
        <AppText variant="body" tone="secondary">
          {props.message}
        </AppText>
        {props.confirmable ? (
          <View style={[styles.numbers, { gap: tokens.space.xs }]}>
            <AppText variant="caption" tone="ok">
              {props.keptMessage}
            </AppText>
            {/* 不带入的条数用 warning 色：它是这个弹层唯一需要用户真正看一眼的信息 */}
            <AppText variant="caption" tone="warning">
              {props.droppedMessage}
            </AppText>
          </View>
        ) : null}
      </View>
    </Modal>
  )
}

const styles = StyleSheet.create({
  numbers: { flexDirection: 'column' },
})
