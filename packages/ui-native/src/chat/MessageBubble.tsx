/**
 * 消息气泡。**只渲染一个消息的当前快照**，不做去重、不做合并、不持有流式缓冲。
 *
 * 为什么不做：流式合并（30–60ms）与终态判定都在 ViewModel（apps/mobile/.../chatViewModel.ts）。
 * 组件一旦自己攒 buffer，就会出现「UI 显示的文本」和「已保存的文本」两套状态 —— 停止/失败时
 * 丢字就是这么来的。
 *
 * 文本渲染边界：这里按**纯文本**渲染。Markdown AST → RN 的渲染器（段落/表格/公式/代码块）
 * 属独立的渲染包，不在 W8-18 scope；本组件预留 `renderText` 注入点，接上后只替换这一段。
 *
 * 长按复制：正文 `selectable`，用户可以跨段选中（11 §6.1 明确要求测长按选词/跨段复制）。
 */
import type { ReactElement } from 'react'
import { StyleSheet, View } from 'react-native'

import { itemTestId, TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { AppText } from '../components/Text.js'
import { StreamCursor } from './StreamCursor.js'

export type MessageRole = 'user' | 'assistant'
/** 与 11 §7.1 的单一消息状态机同口径，UI 不额外发明状态 */
export type MessageStatus = 'pending' | 'streaming' | 'done' | 'stopped' | 'error'

export interface MessageBubbleProps {
  readonly id: string
  readonly role: MessageRole
  readonly text: string
  readonly status: MessageStatus
  /** 终态原因（stopped / error 时展示，例如「已停止」）；null 与 undefined 都表示"不展示" */
  readonly statusLabel?: string | null
  readonly streamingLabel: string
  /** 需要 Markdown 渲染时注入；本包默认纯文本 */
  readonly renderText?: (text: string) => ReactElement
}

export function MessageBubble(props: MessageBubbleProps) {
  const tokens = useTokens()
  const mine = props.role === 'user'
  const showCursor = props.status === 'streaming' || props.status === 'pending'
  const body = props.renderText !== undefined ? props.renderText(props.text) : null
  return (
    <View
      testID={itemTestId('chat', 'bubble', props.id)}
      style={[styles.row, mine ? styles.rowMine : styles.rowTheirs, { paddingHorizontal: tokens.space.lg, paddingVertical: tokens.space.xs }]}
    >
      <View
        style={[
          styles.bubble,
          {
            backgroundColor: mine ? tokens.color.accent : tokens.color.bgElevated,
            borderColor: tokens.color.border,
            borderRadius: tokens.radius.lg,
            paddingHorizontal: tokens.space.md,
            paddingVertical: tokens.space.sm,
            gap: tokens.space.xxs,
          },
        ]}
      >
        {body ?? (
          <AppText variant="body" tone={mine ? 'onAccent' : 'primary'} selectable>
            {props.text}
          </AppText>
        )}
        {showCursor ? (
          <View style={styles.cursorRow}>
            <StreamCursor accessibilityLabel={props.streamingLabel} />
          </View>
        ) : null}
        {props.statusLabel != null && props.status !== 'done' ? (
          <AppText
            variant="caption"
            tone={props.status === 'error' ? 'danger' : mine ? 'onAccent' : 'muted'}
            testID={TEST_IDS.chat.messageStatus}
          >
            {props.statusLabel}
          </AppText>
        ) : null}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
  },
  rowMine: {
    justifyContent: 'flex-end',
  },
  rowTheirs: {
    justifyContent: 'flex-start',
  },
  bubble: {
    /** 单条消息最宽 86%：留出对侧空白，长中文段落才有"我/对方"的视觉区分 */
    maxWidth: '86%',
    borderWidth: 1,
  },
  cursorRow: {
    flexDirection: 'row',
  },
})
