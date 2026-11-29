/**
 * 轻提示（Toast）。**纯展示**：没有定时器、没有自动消失。
 *
 * 为什么不做自动消失：定时器写在组件里就没法测，也没法在"用户正在读错误原因"时取消 ——
 * 消失时机属于屏幕状态机（ViewModel 给出 `toast: {message, tone, id} | null`，由它决定何时清空，
 * 时长取 tokens.motion.toastVisibleMs）。组件只渲染，出现/消失由 `toast` 是否为 null 决定。
 *
 * 无障碍：容器 `accessibilityLiveRegion='polite'`，tone='danger' 时用 assertive ——
 * 错误必须被读屏念出来，不能只是"变红了一下"。
 *
 * 视觉逐属性对齐旧 Web 版真源 `src/components/base/Toast.module.css`（77 行）：
 *   · 定位 `:1-10`：`position: fixed; top: calc(40px + env(safe-area-inset-top)); right: 0; left: 0;
 *     z-index: 2000; width: fit-content; max-width: min(calc(100vw - 28px), 480px); margin: 0 auto`
 *   · 盒模型 `:11-13`：`padding: 12px 18px; border-radius: 12px;
 *     border: 1px solid var(--dsw-alias-border-inverted)`
 *   · 文字 `:14-19`：`font-size: 14px; line-height: 22px; text-align: center;
 *     word-break: break-word; white-space: pre-wrap; color: var(--dsw-static-neutral-100)`
 *   · 底色 `:20`：`background-color: var(--dsw-alias-toast-bg)` —— **所有语气共用同一条深灰**，
 *     `.error`（`:29-32`）只加了 `display: flex; text-align: left`，红的只有 `.icon` 的 `color`。
 *   · 阴影 `:21-23`：`0 0 4px 2px rgba(0,0,0,.04), 0 4px 16px 0 rgba(0,0,0,.1)`（RN 单层，见 gaps）
 *   · 入场 `:24` + `:72-77`：`animation: enter 0.2s var(--ds-ease-in-out)`，
 *     keyframes `from { opacity: 0; transform: translateY(-8px) }`
 */
import { useEffect, useRef } from 'react'
import { Animated, Easing, Platform, Pressable, StatusBar, StyleSheet, Text, useWindowDimensions, View } from 'react-native'

import { IconToastError16 } from '../icons/index.js'
import { TEST_IDS } from '../testIDs.js'
import { useTokens } from '../theme/useTokens.js'

export type ToastTone = 'info' | 'success' | 'danger'

export interface ToastProps {
  readonly message: string
  readonly tone?: ToastTone
  readonly actionLabel?: string
  readonly onAction?: () => void
  readonly testID?: string
  /**
   * 顶部安全区高度（旧版 `top: calc(40px + env(safe-area-inset-top))`，`Toast.module.css:3`）。
   * RN 侧本包没有 `react-native-safe-area-context` 的依赖/类型映射，取不到 `env()`；
   * 不传时 Android 用 `StatusBar.currentHeight` 兜底、iOS 为 0 —— 刘海屏请由调用方传入
   * `useSafeAreaInsets().top`（见 gaps）。
   */
  readonly topInset?: number
}

/** `Toast.module.css:3` `top: calc(40px + env(safe-area-inset-top))` 的固定 40px 部分 */
const TOAST_TOP = 40
/** `Toast.module.css:6` `z-index: 2000` */
const TOAST_Z_INDEX = 2000
/** `Toast.module.css:9` `max-width: min(calc(100vw - 28px), 480px)` */
const TOAST_VIEWPORT_GUTTER = 28
const TOAST_MAX_WIDTH = 480
/** `Toast.module.css:39` `.icon { margin-right: 7px }` */
const ICON_MARGIN_RIGHT = 7
/** `Toast.module.css:41` `.icon { margin-top: 3px }` —— 与首行文字居中：(22 - 16) / 2 */
const ICON_MARGIN_TOP = 3
/** `Toast.module.css:58` `.action { margin-left: 8px }` */
const ACTION_MARGIN_LEFT = 8

export function Toast(props: ToastProps) {
  const tokens = useTokens()
  const tone = props.tone ?? 'info'
  const isDanger = tone === 'danger'
  const { width: windowWidth } = useWindowDimensions()
  const showAction = props.actionLabel !== undefined && props.onAction !== undefined
  const topInset =
    props.topInset ?? (Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 0)

  // 入场：0 = 起点（透明 + 上移 8px），1 = 静止态。message 变化时重播（新的提示又是"刚出现的一次"）。
  const enter = useRef(new Animated.Value(0)).current
  const easeStandard = tokens.motion.easeStandardBezier
  const enterMs = tokens.motion.transitionMs
  useEffect(() => {
    enter.setValue(0)
    const animation = Animated.timing(enter, {
      toValue: 1,
      // `Toast.module.css:24` `animation: enter 0.2s`（= theme.css:24 --ds-transition-duration 0.2s）
      duration: enterMs,
      // `var(--ds-ease-in-out)` = cubic-bezier(0.4, 0, 0.2, 1)（theme.css:17）
      easing: Easing.bezier(easeStandard[0], easeStandard[1], easeStandard[2], easeStandard[3]),
      useNativeDriver: true,
    })
    animation.start()
    return () => animation.stop()
  }, [enter, enterMs, easeStandard, props.message])

  return (
    // 定位层 `Toast.module.css:1-10`：fixed / left 0 / right 0 / margin 0 auto（水平居中）。
    // RN 用绝对定位铺满宽 + alignItems center 取代 `margin: 0 auto`。
    // `pointer-events`：旧版整条 `.toast` 是 `none`（`:25`），只有链接/动作可点（`:49` / `:65`）→
    // RN 用 `box-none`（自身不拦、子节点可点）。
    <View style={[styles.anchor, { top: TOAST_TOP + topInset, zIndex: TOAST_Z_INDEX }]} pointerEvents="box-none">
      <Animated.View
        testID={props.testID ?? TEST_IDS.common.toast}
        accessibilityLiveRegion={isDanger ? 'assertive' : 'polite'}
        pointerEvents="box-none"
        style={[
          styles.toast,
          {
            // `Toast.module.css:9` `max-width: min(calc(100vw - 28px), 480px)`
            maxWidth: Math.min(windowWidth - TOAST_VIEWPORT_GUTTER, TOAST_MAX_WIDTH),
            // `padding: 12px 18px`（`:11`）
            paddingVertical: tokens.space.md,
            paddingHorizontal: tokens.space.snug,
            // `border-radius: 12px`（`:12`）
            borderRadius: tokens.radius.panel,
            // `border: 1px solid var(--dsw-alias-border-inverted)`（`:13`）
            borderWidth: 1,
            borderColor: tokens.color.borderInverted,
            // `background-color: var(--dsw-alias-toast-bg)`（`:20`）—— 三种语气同一个底
            backgroundColor: tokens.color.toastBg,
            // `box-shadow`（`:21-23`）第二层 `0 4px 16px rgba(0,0,0,.1)` 为主，RN 单层近似；
            // 阴影色取 token（tokens.shadow.popover.shadowColor = #000000），不写字面 hex。
            shadowColor: tokens.shadow.popover.shadowColor,
            shadowOffset: { width: 0, height: 4 },
            shadowOpacity: 0.1,
            // blur 16 → RN shadowRadius 8（RN 的 radius ≈ CSS blur / 2）
            shadowRadius: 8,
            elevation: 6,
            opacity: enter,
            // keyframes `from { transform: translateY(-8px) }`（`:74-76`）
            transform: [{ translateY: enter.interpolate({ inputRange: [0, 1], outputRange: [-8, 0] }) }],
          },
        ]}
      >
        {/* 对应 `Toast.module.css:34-43` `.icon`：16×16 / flex-shrink 0 / margin-right 7px /
            margin-top 3px / `color: var(--dsw-alias-state-error-primary)`。
            图标本体是 icons 集的 IconToastError16（旧版 `icons.tsx:567`）。 */}
        {isDanger ? (
          <View style={styles.icon}>
            <IconToastError16 size={16} color={tokens.color.danger} />
          </View>
        ) : null}
        {/* 对应 `.toast` 的文字属性（`:14-19`）：14px / 22px / 居中对齐 / color neutral-100；
            `.error`（`:29-32`）额外把 `text-align` 改成 left。
            用 RN Text 而不是 AppText：旧版字色是 `--dsw-static-neutral-100`（#f5f5f5），
            AppText 的 `tone='onAccent'` 是 bluish-00（#ffffff），差一档。 */}
        <Text
          style={[
            styles.message,
            { color: tokens.color.toastText, textAlign: isDanger ? 'left' : 'center' },
          ]}
          selectable
        >
          {props.message}
        </Text>
        {showAction ? (
          // 对应 `Toast.module.css:56-70` `.action`：margin-left 8px / padding 0 / border 0 /
          // font: inherit（14px/22px）/ `color: var(--dsw-static-blue-400)` / 无底色 / 可点。
          // 旧版角色是 `<button>`（`Toast.tsx:22`），这里用 Pressable + Text 表达同一个"应用内动作"。
          <Pressable
            testID={TEST_IDS.common.toastAction}
            accessibilityRole="button"
            style={{ marginLeft: ACTION_MARGIN_LEFT }}
            onPress={props.onAction ?? (() => undefined)}
          >
            <Text style={[styles.action, { color: tokens.palette.blue400 }]}>{props.actionLabel ?? ''}</Text>
          </Pressable>
        ) : null}
      </Animated.View>
    </View>
  )
}

const styles = StyleSheet.create({
  // `Toast.module.css:1-6`：position fixed / right 0 / left 0 / z-index 2000（top 与 zIndex 是方案值）
  anchor: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  // `Toast.module.css:7-8` `box-sizing: border-box; width: fit-content`（RN 默认 border-box，
  // 宽度由内容撑开 —— 外层 alignItems center 已给到 shrink-to-fit）。
  // `:29-32` `.error { display: flex }`：整条改成横向排列；旧版**没有** align-items，
  // 所以图标是靠 `margin-top: 3px` 与首行对齐，这里同样不设 alignItems。
  toast: {
    flexDirection: 'row',
  },
  // `Toast.module.css:34-38` `.icon`：display flex / flex-shrink 0 / width 16 / height 16
  icon: {
    width: 16,
    height: 16,
    flexShrink: 0,
    marginRight: ICON_MARGIN_RIGHT,
    marginTop: ICON_MARGIN_TOP,
  },
  // `.toast` 的文字属性（`:14-15`）：font-size 14px / line-height 22px；`word-break: break-word`
  // 在 RN 里是默认的折行行为；`white-space: pre-wrap` 无法表达（见 gaps）。
  message: {
    fontSize: 14,
    lineHeight: 22,
    flexShrink: 1,
  },
  // `.action`（`:56-62`）：`font: inherit` → 14px/22px
  action: {
    fontSize: 14,
    lineHeight: 22,
  },
})
