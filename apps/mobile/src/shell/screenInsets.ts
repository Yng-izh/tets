/**
 * 全站唯一的 safe-area 入口（缺陷：新版 App 全站没让开 Android 状态栏 / 导航条）。
 *
 * **根因不是缺 `SafeAreaProvider`**：expo-router 的 `ExpoRoot` 已经在最外层包了一层
 * （`expo-router/build/ExpoRoot.js:124` 的 `AppWrapper` → `SafeAreaProvider`），而且 native 侧
 * 传的 `initialMetrics` 是 `undefined`（`ExpoRoot.js:93`：只有 `web` / `test` 才是全 0 的常量），
 * 真值由原生 `SafeAreaProvider` 量出来后经 `onInsetsChange` 灌进 context
 * （`react-native-safe-area-context/src/SafeAreaContext.tsx:143-153`：insets 为 null 时**整棵子树不渲染**，
 * 所以「界面能出来」这件事本身就证明 `useSafeAreaInsets()` 在真机上拿得到非 0 的值）。
 *
 * 真正断掉的是**把值传到 UI 的那一段接线**：路由页把 `ZERO_INSETS` 字面量喂给屏幕，
 * 屏幕再把 `insets.top` / `insets.bottom` 加到 padding 上 —— 于是系统栏那 24dp 从来没进过布局。
 *
 * 所以本文件只做一件事：把 hook 的 `{top,right,bottom,left}` 收敛成屏幕真正需要的两条边，
 * 并且**只在这一处**调 `useSafeAreaInsets()`，路由页一律
 *   `const insets = useScreenInsets()` → `insets={insets}` / `paddingTop: insets.top`。
 * 谁要在别处再写一个 `paddingTop: 24` 的字面量，就是把同一个坑挖第二遍：
 * 刘海屏、手势导航（底部 16dp）、三键导航（底部 24dp）、横屏左右耳都得各写一遍。
 */
import { useMemo } from 'react'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

/**
 * 屏幕只需要上下两条边。
 * 形状与 `src/presentation/accounts/insets.ts` 的 `ScreenInsets` 一致（结构类型，直接可传）。
 */
export type ScreenInsets = { readonly top: number; readonly bottom: number }

export const useScreenInsets = (): ScreenInsets => {
  const insets = useSafeAreaInsets()
  return useMemo(() => ({ top: insets.top, bottom: insets.bottom }), [insets.top, insets.bottom])
}
