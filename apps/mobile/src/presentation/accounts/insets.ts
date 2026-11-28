/**
 * 安全区内边距的最小契约（W14-02）。
 *
 * 为什么不直接 `useSafeAreaInsets()`：账号这五个页面只需要「上下两条边」，
 * 而 `react-native-safe-area-context` 的 hook 在 Provider 缺失时会抛错（这五个路由
 * 可以在根布局之外的测试环境里被单独挂载）。所以屏幕组件只收一个纯对象：
 * 谁挂载谁决定 —— 真机上由路由层传 `useSafeAreaInsets()` 的结果，缺省用 `ZERO_INSETS`。
 *
 * `ZERO_INSETS` 是**缺省值，不是估算值**：宁可让标题贴边（仍是可用的），
 * 也不要编一个「大概 44」的常量把刘海屏和安卓状态栏都猜错一遍。
 */
export interface ScreenInsets {
  readonly top: number
  readonly bottom: number
}

export const ZERO_INSETS: ScreenInsets = Object.freeze({ top: 0, bottom: 0 })
