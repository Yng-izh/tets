/**
 * 聊天消息列表（虚拟化 + 锚点 + 回到底部）。
 *
 * 契约（11-platform-chat §7.2 / WP-BRIEF 第 2 条），每一条都能在这里找到落点：
 *   1. **虚拟列表 + 稳定 ID**：走 components/List.tsx（FlatList，文件里写明 FlashList 是替换点）。
 *      `keyExtractor` 用消息业务 ID，不用下标 —— 下标 key 在流式更新时会整行重挂载，滚动位置乱跳。
 *   2. **不在每个 token 时重排历史**：本组件拿到的 items 已是 ViewModel 按 30–60ms 合并后的快照，
 *      组件不做任何缓冲/插值（见 chatViewModel 的 STREAM_FLUSH_MIN_MS）。
 *   3. **上滑保持锚点 + 回到底部入口**：`pinnedToBottom` 由 ViewModel 依滚动位置算出；
 *      false 时 List 开 maintainVisibleContentPosition，新消息不顶走视野，并显示「回到底部」浮钮。
 *   4. **安全区**：insets 由 shell 注入（top 给列表上内边距、bottom 给输入区），组件不读系统 API ——
 *      这样在 node 侧可测，也不需要额外安装 safe-area 库。
 *   5. **键盘避让**：本组件不碰；由 ChatScreen 用 KeyboardAvoidingView 包裹（见 ChatScreen 注释）。
 */
import { StyleSheet, View } from 'react-native'

import { List, ListContainer } from '../components/List.js'
import { Button } from '../components/Button.js'
import { EmptyState } from '../components/EmptyState.js'
import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { MessageBubble, type MessageRole, type MessageStatus } from './MessageBubble.js'

export interface MessageListItem {
  readonly id: string
  readonly role: MessageRole
  readonly text: string
  readonly status: MessageStatus
  readonly statusLabel?: string | null
}

export interface MessageListProps {
  readonly items: readonly MessageListItem[]
  readonly streamingLabel: string
  readonly emptyTitle: string
  readonly emptyDescription?: string
  readonly jumpLabel: string
  /** 用户是否在底部（决定是否跟随新内容） */
  readonly pinnedToBottom: boolean
  /** 用户上滑后是否显示「回到底部」入口 */
  readonly showJumpToBottom: boolean
  readonly onJumpToBottom: () => void
  readonly onScrollOffsets: (offsets: { offsetY: number; contentHeight: number; viewportHeight: number }) => void
  /** 由 shell 注入的安全区内边距（不读系统 API） */
  readonly insets: { readonly top: number; readonly bottom: number }
  readonly testID?: string
}

export function MessageList(props: MessageListProps) {
  const tokens = useTokens()
  return (
    <ListContainer>
      <View style={[styles.wrap, { paddingTop: props.insets.top, paddingBottom: props.insets.bottom }]}>
        <List
          testID={props.testID ?? TEST_IDS.chat.messageList}
          items={props.items}
          keyExtractor={(item) => item.id}
          pinNewContent={props.pinnedToBottom}
          onScrollOffsets={props.onScrollOffsets}
          renderItem={(item) => (
            <MessageBubble
              id={item.id}
              role={item.role}
              text={item.text}
              status={item.status}
              statusLabel={item.statusLabel}
              streamingLabel={props.streamingLabel}
            />
          )}
          empty={<EmptyState title={props.emptyTitle} description={props.emptyDescription} />}
        />
        {props.showJumpToBottom ? (
          <View style={[styles.jumpWrap, { bottom: tokens.space.lg + props.insets.bottom }]}>
            <Button
              testID={TEST_IDS.chat.jumpToBottom}
              label={props.jumpLabel}
              variant="secondary"
              onPress={props.onJumpToBottom}
              accessibilityHint={props.jumpLabel}
            />
          </View>
        ) : null}
      </View>
    </ListContainer>
  )
}

const styles = StyleSheet.create({
  wrap: {
    flex: 1,
  },
  jumpWrap: {
    position: 'absolute',
    alignSelf: 'center',
  },
})
