/**
 * 虚拟列表（RN FlatList）。**此文件是 FlashList 的替换点**。
 *
 * 契约（11-platform-chat §7.2）：只渲染可视窗口附近；稳定 ID；不在每个 token 时重排历史消息。
 *   · 虚拟化：FlatList 的 windowSize / initialNumToRender / maxToRenderPerBatch 全部显式给值，
 *     不吃 RN 的默认值 —— 默认值随 RN 版本变，聊天页的性能基线不能跟着漂。
 *   · 稳定 ID：`keyExtractor` 必填且**由业务主键生成**（调用方传 item.id）。禁止下标当 key：
 *     流式消息会不断变更内容，下标 key 会让 RN 把整行重新挂载，滚动位置直接跳。
 *   · 生产环境把这里换成 `@shopify/flash-list` 的 FlashList：两者本包用到的 props 同形
 *     （data / keyExtractor / renderItem / extraData / onScroll / maintainVisibleContentPosition），
 *     所以替换只改这一个文件的 import，屏幕层不用动。本仓库没装 FlashList，替换属后续包。
 *   · 锚点：`pinNewContent=false`（用户已上滑）时开 maintainVisibleContentPosition，
 *     新内容插入不会把当前可视内容顶走；是否自动滚到底由屏幕按 ViewModel 的 pinnedToBottom 决定。
 */
import type { ReactElement } from 'react'
import { FlatList, StyleSheet, View } from 'react-native'

import { useTokens } from '../theme/useTokens.js'

export interface ListProps<ItemT> {
  readonly items: readonly ItemT[]
  /** 稳定 ID（业务主键），不是下标 */
  readonly keyExtractor: (item: ItemT) => string
  readonly renderItem: (item: ItemT, index: number) => ReactElement | null
  readonly empty: ReactElement
  readonly header?: ReactElement | null
  readonly footer?: ReactElement | null
  /** true = 跟随底部；false = 用户已上滑，新内容不得顶走视野 */
  readonly pinNewContent: boolean
  readonly onScrollOffsets?: (offsets: { offsetY: number; contentHeight: number; viewportHeight: number }) => void
  readonly onEndReached?: () => void
  readonly testID: string
}

/** 窗口参数的集中定义：性能基线要能一处改，不要在调用点各写一套 */
export const LIST_WINDOW = Object.freeze({
  initialNumToRender: 12,
  maxToRenderPerBatch: 8,
  windowSize: 9,
  endReachedThreshold: 0.5,
})

export function List<ItemT>(props: ListProps<ItemT>) {
  const tokens = useTokens()
  return (
    <FlatList
      testID={props.testID}
      data={props.items}
      keyExtractor={(item) => props.keyExtractor(item)}
      renderItem={({ item, index }) => props.renderItem(item, index)}
      extraData={props.pinNewContent}
      initialNumToRender={LIST_WINDOW.initialNumToRender}
      maxToRenderPerBatch={LIST_WINDOW.maxToRenderPerBatch}
      windowSize={LIST_WINDOW.windowSize}
      removeClippedSubviews
      maintainVisibleContentPosition={props.pinNewContent ? undefined : { minIndexForVisible: 0 }}
      onEndReachedThreshold={LIST_WINDOW.endReachedThreshold}
      onEndReached={props.onEndReached}
      scrollEventThrottle={16}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="interactive"
      ListHeaderComponent={props.header ?? null}
      ListFooterComponent={props.footer ?? null}
      ListEmptyComponent={props.empty}
      contentContainerStyle={[styles.content, { paddingVertical: tokens.space.sm }]}
      onScroll={(event) => {
        props.onScrollOffsets?.({
          offsetY: event.nativeEvent.contentOffset.y,
          contentHeight: event.nativeEvent.contentSize.height,
          viewportHeight: event.nativeEvent.layoutMeasurement.height,
        })
      }}
    />
  )
}

const styles = StyleSheet.create({
  content: {
    flexGrow: 1,
  },
  wrap: {
    flex: 1,
  },
})

/** 列表外层容器：每个屏幕都要一层 `flex:1` + 页面底色，收在这里免得各写一遍写漏 */
export function ListContainer(props: { children: ReactElement }) {
  const tokens = useTokens()
  return <View style={[styles.wrap, { backgroundColor: tokens.color.bg }]}>{props.children}</View>
}
