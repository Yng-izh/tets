/**
 * `@shopify/flash-list` 的最小**模块声明**（W11-06）。
 *
 * 为什么需要它：本仓库禁止 install（WP-BRIEF 铁律 2），`apps/mobile/node_modules` 是空的，
 * 而 `@shopify/flash-list` 已经写在 `apps/mobile/package.json` 的 dependencies 里（W10 装包步）。
 * 没有这份声明，`ChatWorkbench.tsx` 一行 `import { FlashList }` 就是「找不到模块」的假红，
 * `tsc -p apps/mobile` 会整片红 —— 与「真的用错了 props」混在一起分不清。
 *
 * 已知边界（评审请看，别把声明当验证）：
 *   1. 这里只声明**本屏实际用到**的表面（data / renderItem / keyExtractor / ListEmptyComponent /
 *      maintainVisibleContentPosition / onScroll / scrollEventThrottle / keyboardShouldPersistTaps / ref）；
 *      不等于 FlashList v2 的完整 API。
 *   2. FlashList 的**真机行为一律 NOT_RUN**：本仓库没有 RN 运行时、没有设备。
 *      「列表虚拟化、滚动位置、maintainVisibleContentPosition 在两端的实际表现」都没有被验证过。
 *   3. **装上真包后必须删除本文件**（否则这份子集会遮蔽官方类型）。守卫方式与 W8-18 对
 *      `react-native.d.ts` 的守卫同构：`tests/unit/w11-06-mobile-chat-screen.test.mjs` 里
 *      「装了 flash-list 就不许留本地声明」一条会在 `node_modules/@shopify/flash-list/package.json`
 *      存在时判红。
 */

declare module '@shopify/flash-list' {
  import type { ReactElement } from 'react'

  export interface FlashListHandle {
    scrollToEnd(params?: { readonly animated?: boolean }): void
    scrollToOffset(params: { readonly offset: number; readonly animated?: boolean }): void
  }

  export interface FlashListScrollEvent {
    readonly nativeEvent: {
      readonly contentOffset: { readonly y: number }
      readonly contentSize: { readonly height: number }
      readonly layoutMeasurement: { readonly height: number }
    }
  }

  export interface FlashListProps<ItemT> {
    readonly data: readonly ItemT[]
    readonly renderItem: (info: { readonly item: ItemT; readonly index: number }) => ReactElement | null
    readonly keyExtractor: (item: ItemT, index: number) => string
    readonly extraData?: unknown
    readonly ListEmptyComponent?: ReactElement | null
    readonly ListHeaderComponent?: ReactElement | null
    readonly ListFooterComponent?: ReactElement | null
    readonly contentContainerStyle?: unknown
    readonly maintainVisibleContentPosition?: { readonly minIndexForVisible: number; readonly autoscrollToTopThreshold?: number } | null
    readonly onScroll?: (event: FlashListScrollEvent) => void
    readonly scrollEventThrottle?: number
    readonly keyboardShouldPersistTaps?: 'always' | 'never' | 'handled'
    readonly testID?: string
  }

  export const FlashList: <ItemT>(
    props: FlashListProps<ItemT> & {
      readonly ref?: { current: FlashListHandle | null } | ((instance: FlashListHandle | null) => void) | null
    }
  ) => ReactElement | null
}
