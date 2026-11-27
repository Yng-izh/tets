/**
 * 聊天消息列表（回收 + 锚点 + 回到底部 + 上滑解锁）。
 *
 * 契约（11-platform-chat §7.2 / WP-BRIEF 第 2 条），每一条都能在这里找到落点：
 *   1. **虚拟列表 + 稳定 ID**：走 components/List.tsx（W11-05 起是 `@shopify/flash-list` 的
 *      FlashList，不是 FlatList）。`keyExtractor` 用消息业务 ID，不用下标 —— 下标 key 在流式
 *      更新时会让列表整行重挂载，滚动位置乱跳。
 *   2. **不在每个 token 时重排历史**：本组件拿到的 items 已是 ViewModel 按 30–60ms 合并后的
 *      快照，组件不做任何缓冲/插值（见 chatViewModel 的 STREAM_FLUSH_MIN_MS）；未提交的增量
 *      走 `streamTail`，只影响那一行的尾巴（见 MessageBubble 的 memo 说明）。
 *   3. **上滑脱离底部锁定**：`onScroll` 是本组件算出来的**唯一**滚动出口 —— 阈值判断在
 *      chat/scrollLock.ts（纯函数，24px）。这里不写滚动库、不程序化滚动：是否跟随新内容由
 *      屏幕按 ViewModel 的 `pinnedToBottom` 决定，本组件只报事实（`anchoredToBottom`）。
 *      注意 `pinnedToBottom` 只由 scroll 事件改变，新消息到达**不许**把它改回 true，
 *      否则用户读历史时视野会被反复拽走。
 *   4. **安全区**：insets 由 shell 注入（top 给列表上内边距、bottom 给输入区），组件不读系统 API ——
 *      这样在 node 侧可测，也不需要额外安装 safe-area 库。
 *   5. **键盘避让**：本组件不碰；由 ChatScreen 用 KeyboardAvoidingView 包裹（见 ChatScreen 注释）。
 */
import { StyleSheet, View } from 'react-native'

import { List, ListContainer, type ScrollOffsets } from '../components/List.js'
import { Button } from '../components/Button.js'
import { EmptyState } from '../components/EmptyState.js'
import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'
import { isAnchoredToBottom } from './scrollLock.js'
import { MessageBubble, type MessageRole, type MessageStatus } from './MessageBubble.js'

export interface MessageListItem {
  readonly id: string
  readonly role: MessageRole
  /** 已提交正文 */
  readonly text: string
  /** 未提交的最后一小块（流式中才有）；变化不触发本行其它部分重渲染 */
  readonly streamTail?: string
  readonly status: MessageStatus
  readonly statusLabel?: string | null
}

/** 一次滚动的采样结果 + 由本组件按阈值算出的结论（屏幕只用结论，不自己再判一遍） */
export interface MessageScrollState extends ScrollOffsets {
  readonly anchoredToBottom: boolean
}

export interface MessageListProps {
  readonly items: readonly MessageListItem[]
  readonly streamingLabel: string
  readonly emptyTitle: string
  readonly emptyDescription?: string
  readonly jumpLabel: string
  /** 用户是否在底部（决定是否跟随新内容）；只由 scroll 事件改变 */
  readonly pinnedToBottom: boolean
  /** 用户上滑后是否显示「回到底部」入口 */
  readonly showJumpToBottom: boolean
  readonly onJumpToBottom: () => void
  readonly onScrollOffsets: (offsets: ScrollOffsets) => void
  /**
   * 「上滑脱离底部锁定」所需的滚动回调：本组件把三个数字 + 阈值结论一起交出去，
   * 屏幕据此更新 `pinnedToBottom` / `showJumpToBottom`。缺省不影响渲染。
   */
  readonly onScroll?: (state: MessageScrollState) => void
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
          onScrollOffsets={(offsets) => {
            props.onScrollOffsets(offsets)
            props.onScroll?.({ ...offsets, anchoredToBottom: isAnchoredToBottom(offsets) })
          }}
          renderItem={(item) => (
            <MessageBubble
              id={item.id}
              role={item.role}
              text={item.text}
              streamTail={item.streamTail}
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
