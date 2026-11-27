/**
 * react-native 的最小**模块声明**（不是实现，也不是 RN 官方类型的替代品）。
 *
 * 为什么需要它：W8-18 的三个约束互相冲突 —— 组件必须是纯 RN 组件、`react-native` 不许安装
 * （工作仓库禁止 install / 构建）、但 `tsc --noEmit` 必须真的检查这些组件。没有这份声明，
 * 每个 .tsx 都是「找不到模块 react-native」的一条红，类型检查退化成空跑。
 * 所以这里按**本包实际用到的表面**（View / Text / TextInput / Pressable / FlatList / Modal /
 * ActivityIndicator / KeyboardAvoidingView / StyleSheet / Platform / useColorScheme）写一份子集，
 * 只求 tsc 抓得到 prop 名拼错、枚举值写错、必填 prop 缺失，**不求对齐 RN 全部类型**。
 *
 * 已知边界（评审请看）：
 *   1. 真机 / 模拟器行为一律 NOT_RUN —— 本仓库没有 RN 运行时，也没有设备。
 *   2. View 与 Text 共用同一个 `Style` 接口（真 RN 里是 ViewStyle / TextStyle 两套）。
 *      代价：把 `color` 写进 View 的 style 不会被报错；收益：不需要在每处 `style` 上做联合类型
 *      体操，否则 8 个组件里会出现几十个 `as` 断言 —— 那反而比宽松更糟（断言会吞掉真错误）。
 *   3. **一旦本仓库真的接入 react-native，必须删除本文件**改用官方类型，否则这份子集会把官方类型
 *      遮蔽掉。守卫：tests/unit/w8-18-rn-presentation-vm.test.mjs 里「RN 装了就不许留 stub」一条，
 *      会读 node_modules/react-native/package.json 并在其存在时判红。
 */

declare module 'react-native' {
  import type { ComponentType, ReactElement, ReactNode, Ref } from 'react'

  export type ColorSchemeName = 'light' | 'dark'

  /** 组件库里 style 的实际用法：所有字段可选（见文件顶部边界 2） */
  export interface Style {
    // 布局
    flex?: number
    flexGrow?: number
    flexShrink?: number
    flexBasis?: number | string
    flexDirection?: 'row' | 'row-reverse' | 'column' | 'column-reverse'
    flexWrap?: 'wrap' | 'nowrap' | 'wrap-reverse'
    alignItems?: 'flex-start' | 'flex-end' | 'center' | 'stretch' | 'baseline'
    alignSelf?: 'auto' | 'flex-start' | 'flex-end' | 'center' | 'stretch' | 'baseline'
    alignContent?: 'flex-start' | 'flex-end' | 'center' | 'stretch' | 'space-between' | 'space-around'
    justifyContent?:
      | 'flex-start'
      | 'flex-end'
      | 'center'
      | 'space-between'
      | 'space-around'
      | 'space-evenly'
    gap?: number
    rowGap?: number
    columnGap?: number
    position?: 'absolute' | 'relative' | 'static'
    top?: number
    right?: number
    bottom?: number
    left?: number
    zIndex?: number
    width?: number | string
    height?: number | string
    minWidth?: number | string
    minHeight?: number | string
    maxWidth?: number | string
    maxHeight?: number | string
    // 间距
    padding?: number
    paddingTop?: number
    paddingRight?: number
    paddingBottom?: number
    paddingLeft?: number
    paddingHorizontal?: number
    paddingVertical?: number
    margin?: number
    marginTop?: number
    marginRight?: number
    marginBottom?: number
    marginLeft?: number
    marginHorizontal?: number
    marginVertical?: number
    // 边框与外观
    borderWidth?: number
    borderTopWidth?: number
    borderBottomWidth?: number
    borderLeftWidth?: number
    borderRightWidth?: number
    borderRadius?: number
    borderTopLeftRadius?: number
    borderTopRightRadius?: number
    borderBottomLeftRadius?: number
    borderBottomRightRadius?: number
    borderColor?: string
    borderTopColor?: string
    borderBottomColor?: string
    backgroundColor?: string
    opacity?: number
    overflow?: 'visible' | 'hidden' | 'scroll'
    // 文本（真 RN 里只在 TextStyle 上，见边界 2）
    color?: string
    fontSize?: number
    lineHeight?: number
    fontWeight?: 'normal' | 'bold' | '100' | '200' | '300' | '400' | '500' | '600' | '700' | '800' | '900'
    letterSpacing?: number
    textAlign?: 'auto' | 'left' | 'right' | 'center' | 'justify'
    textAlignVertical?: 'auto' | 'top' | 'bottom' | 'center'
    textTransform?: 'none' | 'capitalize' | 'uppercase' | 'lowercase'
    fontStyle?: 'normal' | 'italic'
    fontFamily?: string
    textDecorationLine?: 'none' | 'underline' | 'line-through' | 'underline line-through'
  }

  export interface ViewStyle extends Style {}
  export interface TextStyle extends Style {}
  export interface ImageStyle extends Style {}

  export type StyleProp<T> = T | readonly (T | null | undefined | false)[] | null | undefined | false

  export type AccessibilityRole =
    | 'none'
    | 'button'
    | 'link'
    | 'header'
    | 'text'
    | 'image'
    | 'list'
    | 'alert'
    | 'summary'
    | 'progressbar'

  export interface AccessibilityState {
    disabled?: boolean
    selected?: boolean
    busy?: boolean
    expanded?: boolean
  }

  export interface AccessibilityProps {
    accessible?: boolean
    accessibilityRole?: AccessibilityRole
    accessibilityLabel?: string
    accessibilityHint?: string
    accessibilityState?: AccessibilityState
    accessibilityLiveRegion?: 'none' | 'polite' | 'assertive'
    importantForAccessibility?: 'auto' | 'yes' | 'no' | 'no-hide-descendants'
  }

  export interface LayoutRectangle {
    x: number
    y: number
    width: number
    height: number
  }

  export interface LayoutChangeEvent {
    nativeEvent: { layout: LayoutRectangle }
  }

  export interface ScrollEvent {
    nativeEvent: {
      contentOffset: { x: number; y: number }
      contentSize: { width: number; height: number }
      layoutMeasurement: { width: number; height: number }
    }
  }

  export interface KeyPressEvent {
    nativeEvent: { key: string; shiftKey?: boolean }
  }

  export interface ViewProps extends AccessibilityProps {
    style?: StyleProp<Style>
    children?: ReactNode
    testID?: string
    pointerEvents?: 'auto' | 'none' | 'box-none' | 'box-only'
    onLayout?: (event: LayoutChangeEvent) => void
  }

  export const View: ComponentType<ViewProps>

  export interface TextProps extends AccessibilityProps {
    style?: StyleProp<Style>
    children?: ReactNode
    testID?: string
    numberOfLines?: number
    selectable?: boolean
    onPress?: () => void
  }

  export const Text: ComponentType<TextProps>

  export interface TextInputProps extends AccessibilityProps {
    value?: string
    defaultValue?: string
    onChangeText?: (text: string) => void
    onKeyPress?: (event: KeyPressEvent) => void
    onSubmitEditing?: () => void
    onFocus?: () => void
    onBlur?: () => void
    multiline?: boolean
    editable?: boolean
    scrollEnabled?: boolean
    placeholder?: string
    placeholderTextColor?: string
    maxLength?: number
    autoFocus?: boolean
    blurOnSubmit?: boolean
    selectTextOnFocus?: boolean
    returnKeyType?: 'done' | 'go' | 'next' | 'search' | 'send' | 'default'
    keyboardType?: 'default' | 'email-address' | 'numeric' | 'url'
    style?: StyleProp<Style>
    testID?: string
  }

  export const TextInput: ComponentType<TextInputProps>

  export interface PressableStateCallbackType {
    pressed: boolean
  }

  export interface PressableProps extends AccessibilityProps {
    style?: StyleProp<Style> | ((state: PressableStateCallbackType) => StyleProp<Style>)
    children?: ReactNode | ((state: PressableStateCallbackType) => ReactNode)
    onPress?: () => void
    onLongPress?: () => void
    disabled?: boolean
    hitSlop?: number
    testID?: string
  }

  export const Pressable: ComponentType<PressableProps>

  export interface ScrollViewProps extends AccessibilityProps {
    style?: StyleProp<Style>
    contentContainerStyle?: StyleProp<Style>
    children?: ReactNode
    testID?: string
    onScroll?: (event: ScrollEvent) => void
    scrollEventThrottle?: number
    keyboardShouldPersistTaps?: 'always' | 'never' | 'handled'
    showsVerticalScrollIndicator?: boolean
    onLayout?: (event: LayoutChangeEvent) => void
    ref?: Ref<ScrollViewHandle>
  }

  export const ScrollView: ComponentType<ScrollViewProps>

  export interface ScrollViewHandle {
    scrollTo(y: number, x?: number, animated?: boolean): void
    scrollToEnd(options?: { animated?: boolean }): void
  }

  export interface FlatListHandle extends ScrollViewHandle {
    scrollToIndex(params: { index: number; animated?: boolean; viewOffset?: number }): void
    scrollToOffset(params: { offset: number; animated?: boolean }): void
  }

  export interface ListRenderItemInfo<ItemT> {
    item: ItemT
    index: number
  }

  export interface FlatListProps<ItemT> extends AccessibilityProps {
    data: readonly ItemT[]
    /** 稳定 ID 契约：必须由业务主键生成，禁止用下标（见 chat/MessageList.tsx 注释） */
    keyExtractor: (item: ItemT, index: number) => string
    renderItem: (info: ListRenderItemInfo<ItemT>) => ReactElement | null
    extraData?: unknown
    initialNumToRender?: number
    maxToRenderPerBatch?: number
    windowSize?: number
    removeClippedSubviews?: boolean
    ListEmptyComponent?: ReactElement | ComponentType<Record<string, never>> | null
    ListHeaderComponent?: ReactElement | null
    ListFooterComponent?: ReactElement | null
    contentContainerStyle?: StyleProp<Style>
    style?: StyleProp<Style>
    onScroll?: (event: ScrollEvent) => void
    onContentSizeChange?: (width: number, height: number) => void
    onLayout?: (event: LayoutChangeEvent) => void
    onEndReached?: () => void
    onEndReachedThreshold?: number
    scrollEventThrottle?: number
    keyboardShouldPersistTaps?: 'always' | 'never' | 'handled'
    keyboardDismissMode?: 'none' | 'on-drag' | 'interactive'
    maintainVisibleContentPosition?: { minIndexForVisible: number; autoscrollToTopThreshold?: number }
    testID?: string
    ref?: Ref<FlatListHandle>
  }

  export const FlatList: <ItemT>(props: FlatListProps<ItemT>) => ReactElement | null

  export interface ModalProps {
    visible: boolean
    transparent?: boolean
    animationType?: 'none' | 'slide' | 'fade'
    onRequestClose?: () => void
    statusBarTranslucent?: boolean
    children?: ReactNode
    testID?: string
  }

  export const Modal: ComponentType<ModalProps>

  export interface ActivityIndicatorProps {
    size?: 'small' | 'large' | number
    color?: string
    style?: StyleProp<Style>
    testID?: string
  }

  export const ActivityIndicator: ComponentType<ActivityIndicatorProps>

  export interface KeyboardAvoidingViewProps extends ViewProps {
    behavior?: 'height' | 'position' | 'padding'
    keyboardVerticalOffset?: number
    enabled?: boolean
  }

  export const KeyboardAvoidingView: ComponentType<KeyboardAvoidingViewProps>

  export const StyleSheet: {
    create<T extends Record<string, Style>>(styles: T): T
    flatten(style: StyleProp<Style>): Style
    hairlineWidth: number
    absoluteFillObject: Style
  }

  export const Platform: {
    OS: 'ios' | 'android' | 'web' | 'windows' | 'macos'
    select<T>(specifics: { ios?: T; android?: T; web?: T; default?: T }): T | undefined
  }

  export function useColorScheme(): ColorSchemeName | null
}
